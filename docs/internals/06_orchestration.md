# Orchestration mechanics

This doc owns the engineering invariants of `orchestration-v2`: how decisions stay pure, how SQLite
connections avoid deadlocks, and how delegation, quota routing, and drains behave. The
high-level flow (commands, events, projections, outbox) is in
[01_architecture.md](./01_architecture.md#durable-intent-and-side-effects), and terms are in
[00_glossary.md](./00_glossary.md). Delegation trust rules live in [SECURITY.md](../../SECURITY.md).

## Decisions and commits

- **Decisions do no I/O.** [`Orchestrator.ts`](../../apps/server/src/orchestration-v2/Orchestrator.ts)
  serializes commands and decides events from projection reads only. Provider calls, Git, and file
  work become outbox effects that [`EffectWorker.ts`](../../apps/server/src/orchestration-v2/EffectWorker.ts)
  runs after [`EventSink.ts`](../../apps/server/src/orchestration-v2/EventSink.ts) commits events,
  projections, receipts, and outbox rows in one transaction.
- **Decisions read only what they need.** A command loads the projection records it decides on, not
  whole thread histories, so large parents stay cheap to command. Enforced by
  [`Orchestrator.control-reads.test.ts`](../../apps/server/src/orchestration-v2/Orchestrator.control-reads.test.ts)
  (for example "starts, finishes and follows up a task without reading the parent's history").
- **Stored payloads outlive releases.** Replays must decode events written by earlier builds
  ([`Orchestrator.migration.test.ts`](../../apps/server/src/orchestration-v2/Orchestrator.migration.test.ts)).

## SQLite readers and the writer

- **`readOnly` wraps a whole transaction.** [`nodeSqliteClient.ts`](../../apps/server/src/lib/nodeSqliteClient.ts)
  routes a `NodeSqliteClient.readOnly(...)` transaction to a reader worker. Inside an existing write
  transaction it stays on the writer, and a write on a reader fails as read-only. A reader that cannot
  start disables the pool, and reads fall back to the writer until a background retry succeeds.
  Behavior is pinned by [`nodeSqliteClient.test.ts`](../../apps/server/src/lib/nodeSqliteClient.test.ts).
- **No AB-BA waits.** Code holding the writer must not wait for a lane, lock, or `Deferred` that
  another fiber may hold while it waits for the writer. `makeRunOutcomeRecorder` in
  [`RunMetrics.ts`](../../apps/server/src/orchestration-v2/RunMetrics.ts) is the reference shape:
  `prepare` reads lineage inside the write transaction and `record` does no I/O under the publish
  lane. Enforced by [`RunMetrics.test.ts`](../../apps/server/src/orchestration-v2/RunMetrics.test.ts)
  ("reads lineage inside the transaction, so a concurrent writer cannot deadlock it").

## Delegation, waves, and wake groups

- **Admission comes from the target driver.** [`DelegatedAdmission.ts`](../../apps/server/src/orchestration-v2/DelegatedAdmission.ts)
  uses the adapter's `maxConcurrentDelegatedSessions` or a default of 12. `read_only` workspace
  access applies only when the driver declares `defaultReadOnlyForResearchDelegates`, and
  `delegatedRunBinding` re-decides both for every run so a provider switch cannot carry a binding the
  new driver cannot enforce. Outbox claim rules are in
  [01_architecture.md](./01_architecture.md#durable-intent-and-side-effects).
- **Waves are bounded and replay-safe.** A wave admits up to `MAX_WAVE_SEATS` (100, in
  [`settings.ts`](../../packages/contracts/src/settings.ts)) seats. Seat command IDs are derived from
  the wave ID and seat index (`waveSeatCommandId` in
  [`WaveCoordinator.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.ts)), so a replayed
  launch deduplicates ([`WaveCoordinator.test.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.test.ts)).
- **Wake groups share the seat cap.** [`WakeGroups.ts`](../../apps/server/src/orchestration-v2/WakeGroups.ts)
  caps members at `MAX_WAVE_SEATS` and refuses admission to a closed group. A group moves from `open`
  to `settled_notice_owed` and then `settled_delivered` or `disposed`, so its settled notice is owed
  exactly once.
- **`fork_latest_stable` pins history once.** The `contextMode` literal
  ([`orchestratorMcp.ts`](../../packages/contracts/src/orchestratorMcp.ts)) makes the orchestrator
  pin completed history before the requesting run at dispatch. A wave pins once and reuses that pin
  for delayed seats ("pins filtered context once for delayed seats" in
  [`WaveCoordinator.test.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.test.ts)).
  Revalidation rules: [Delegated history](../../SECURITY.md#delegated-history).

## Quota routing

[`QuotaRoutingService.ts`](../../apps/server/src/orchestration-v2/QuotaRoutingService.ts) picks
failover candidates in two layers: the global `quotaFailoverChain`, then (only for implicit launches
with no chain configured) the legacy `fallbackModelSelection`. Older `settings.json` files may still
hold `quotaFailoverChains` or `quotaAccountPools`; they decode without error and are ignored.

- Candidates must affirmatively support the source run's effective policy (runtime mode, interaction
  mode, workspace). Native agent-mode picks and runtime modes above the ceiling never route.
- Aliases of the source and of buckets already visited are skipped, so one exhausted quota bucket is
  never retried under another instance name.
- `quotaFailoverMode: "manual"` stops automatic routing through configured chains (the legacy launch
  fallback still applies), and switches observe the 30 second `QUOTA_SWITCH_COOLDOWN_MS`.

Enforced by [`QuotaRoutingService.test.ts`](../../apps/server/src/orchestration-v2/QuotaRoutingService.test.ts).

## Retired turn checkpoints

- **Nothing waits on a checkpoint.** Turn checkpoints and rewind were removed. Migration 015
  ([`015_RetireTurnCheckpoints.ts`](../../apps/server/src/persistence/Migrations/015_RetireTurnCheckpoints.ts))
  settles every capture and operation recorded before the upgrade, cancels their outbox effects, and
  schedules a queue recheck for each thread they held back
  ([`Migrations.test.ts`](../../apps/server/src/persistence/Migrations.test.ts)).
- **A rewind past the provider call resets the native session.** A rewind stopped once the
  provider may have truncated its conversation leaves turns shown as kept that the native session
  lost. Migration 015 clears that provider thread's `nativeThreadRef`, and turn start treats a
  cleared ref with delivered turns as a failed resume: a fresh native session gets the recovered
  transcript ([`ProviderTurnStartService.ts`](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts)).
- **Their history still decodes.** `run.checkpoint.updated` and
  `thread.checkpoint-operation.updated` events in the retained log decode and replay as no-ops.
  Any `checkpoint.apply` or `checkpoint.cleanup` effect left behind fails at claim because this
  build no longer decodes it.

## Retired wave synthesis and merge-back

- **A legacy synthesis seat never holds the parent.** Waves admitted with a synthesis seat keep it
  as their last member (migrations `004` and `007` are unchanged). It never launches: once the
  primary seats settle or the wave stops, it settles as `cancelled`, and a launch queued before the
  upgrade settles it the same way, so the wave settles and wakes the parent
  ([`WaveCoordinator.test.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.test.ts)).
  `wave.synthesis.updated` events still decode and replay.
- **A pending merge-back is superseded, never applied.** A `merge_back` context transfer recorded
  before the upgrade no longer blocks idle compaction, queued messages, or `/clear`; the target's
  next message marks it `superseded` without building a handoff
  ([`ThreadFork.execution.test.ts`](../../apps/server/src/orchestration-v2/ThreadFork.execution.test.ts)).

## Drains and idle compaction

- **Drains hold, never kill.** [`DrainService.ts`](../../apps/server/src/orchestration-v2/DrainService.ts)
  keeps one `server_drain_state` row. At the deadline it reports live provider work and keeps holding
  until the operator cancels. The final drain check is serialized with queued starts, delegated
  starts still awaiting admission do not hold a drain open, and drain-held runs are reconciled after
  restart ([`DrainService.test.ts`](../../apps/server/src/orchestration-v2/DrainService.test.ts)).
  Restart handoff is covered in [07_server-updates.md](./07_server-updates.md).
- **Idle compaction is best effort.** [`IdleCompactionService.ts`](../../apps/server/src/orchestration-v2/IdleCompactionService.ts)
  (beta) sends a visible `/compact` turn shortly before a Claude session's prompt cache expires. Its
  timers live in memory, so a restart skips pending compactions. [`IdleCompaction.ts`](../../apps/server/src/orchestration-v2/IdleCompaction.ts)
  skips small contexts, other providers, switched threads, and side chats, and never compacts a
  compaction ([`IdleCompaction.test.ts`](../../apps/server/src/orchestration-v2/IdleCompaction.test.ts)).

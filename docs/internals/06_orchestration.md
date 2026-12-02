# Orchestration mechanics

This doc owns the engineering invariants of `orchestration-v2`: how decisions stay pure, how SQLite
connections avoid deadlocks, and how delegation, quota routing, checkpoints, and drains behave. The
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

- **`readOnly` wraps a whole transaction.** [`nodeSqliteClient.ts`](../../packages/shared/src/nodeSqliteClient.ts)
  routes a `NodeSqliteClient.readOnly(...)` transaction to a reader worker. Inside an existing write
  transaction it stays on the writer, and a write on a reader fails as read-only. A reader that cannot
  start disables the pool, and reads fall back to the writer until a background retry succeeds.
  Behavior is pinned by [`nodeSqliteClient.test.ts`](../../packages/shared/src/nodeSqliteClient.test.ts).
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
  [`settings.ts`](../../packages/contracts/src/settings.ts)) primary seats plus an optional
  synthesis seat, each with at most `MAX_WAVE_SEAT_ALTERNATES` (15) alternates. Seat command IDs are
  derived from the wave ID and seat index (`waveSeatCommandId` in
  [`WaveCoordinator.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.ts)), so a replayed
  launch deduplicates. Synthesis briefs must fit their budget or fall back to paging
  ([`WaveCoordinator.test.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.test.ts)).
- **Wake groups share the seat cap.** [`WakeGroups.ts`](../../apps/server/src/orchestration-v2/WakeGroups.ts)
  caps members at `MAX_WAVE_SEATS` and refuses admission to a closed group. A group moves from `open`
  to `settled_notice_owed` and then `settled_delivered` or `disposed`, so its settled notice is owed
  exactly once.
- **`fork_latest_stable` pins history once.** The `contextMode` literal
  ([`orchestratorMcp.ts`](../../packages/contracts/src/orchestratorMcp.ts)) makes the orchestrator
  pin completed history before the requesting run at dispatch. A wave pins once and reuses that pin
  for delayed and synthesis seats ("pins filtered context once for delayed and synthesis seats" in
  [`OrchestratorMcpToolkit.integration.test.ts`](../../apps/server/src/mcp/OrchestratorMcpToolkit.integration.test.ts)).
  Revalidation rules: [Delegated history](../../SECURITY.md#delegated-history).

## Quota routing

[`QuotaRoutingService.ts`](../../apps/server/src/orchestration-v2/QuotaRoutingService.ts) picks
failover candidates in three layers: the source instance's own `quotaFailoverChains` entry, then the
global `quotaFailoverChain`, then (only for implicit launches with neither configured) the legacy
`fallbackModelSelection`. Chain entries may name an account pool from `quotaAccountPools`.

- Candidates must affirmatively support the source run's effective policy (runtime mode, interaction
  mode, workspace). Native agent-mode picks and runtime modes above the ceiling never route.
- Aliases of the source and of buckets already visited are skipped, so one exhausted quota bucket is
  never retried under another instance name.
- `quotaFailoverMode: "manual"` stops automatic routing through configured chains (the legacy launch
  fallback still applies), and switches observe the 30 second `QUOTA_SWITCH_COOLDOWN_MS`.

Enforced by [`QuotaRoutingService.test.ts`](../../apps/server/src/orchestration-v2/QuotaRoutingService.test.ts).

## Checkpoints and rewind barriers

- **Turn checkpoints are a per-run state machine.** [`TurnCheckpointService.ts`](../../apps/server/src/orchestration-v2/TurnCheckpointService.ts)
  captures before and after each run (up to 256 repositories) and, when finalization gives up,
  cleans partial captures and publishes `finalization_failed` rather than leaving a half-captured
  checkpoint usable.
- **Rewind, fork, and restore share one fence.** [`CheckpointOperations.ts`](../../apps/server/src/orchestration-v2/CheckpointOperations.ts)
  journals each operation durably. Installing the fence fails while a provider start or workspace
  preparation effect is running, while another operation fences an overlapping checkout, or while
  the worktree is fenced for cleanup. The schema allows one blocking operation per thread
  ([`GoldenSchema.test.ts`](../../apps/server/src/persistence/GoldenSchema.test.ts)).
- **Rewind is exact or refused.** If the provider cannot rewind the exact conversation boundary, the
  operation fails and points to a fork instead. Interrupted operations resume from their journal or
  stop at `repair_required` ([`OrchestratorReplayRecovery.integration.test.ts`](../../apps/server/src/orchestration-v2/testkit/OrchestratorReplayRecovery.integration.test.ts)).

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

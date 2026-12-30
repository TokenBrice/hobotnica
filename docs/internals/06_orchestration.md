# Orchestration mechanics

This doc owns the engineering invariants of `orchestration-v2`: how decisions stay pure, how SQLite
connections avoid deadlocks, and how delegation, quota routing, and drains behave. The
high-level flow (commands, events, projections, outbox) is in
[01_architecture.md](./01_architecture.md#durable-intent-and-side-effects), and terms are in
[00_glossary.md](./00_glossary.md). Delegation trust rules live in [SECURITY.md](../../SECURITY.md).

## Decisions and commits

- **Decisions do no I/O.** [`Orchestrator.ts`](../../apps/server/src/orchestration-v2/Orchestrator.ts)
  serializes commands and decides events from projection reads, plus read-only in-memory probes of
  live provider sessions (such as whether one still has background work). Provider calls, Git, and file
  work become outbox effects run by [`EffectWorker.ts`](../../apps/server/src/orchestration-v2/EffectWorker.ts)
  after [`EventSink.ts`](../../apps/server/src/orchestration-v2/EventSink.ts) commits events,
  projections, receipts, and outbox rows in one transaction.
- **Decisions read only what they need.** A command loads only the projection records it decides on,
  not full thread histories, so large parents stay cheap to command
  (`Orchestrator.control-reads.test.ts`).
- **Stored payloads outlive releases.** Replays must decode events written by earlier builds,
  including legacy `historyOrigin: "v1_import"` metadata (`ProjectionStore.records-reads.test.ts`).

- **Projection readers split by purpose.** Under
  [`projection/`](../../apps/server/src/orchestration-v2/projection), `canonicalRecords` loads
  thread records, `controlReads` serves decisions, `recoveryReads` serves startup and sweeps, and
  the window, timeline, and shell readers serve clients. `ProjectionWriter` is the only writer.

## SQLite readers and the writer

- **`readOnly` transaction routing.** Reader-pool routing and fallback mechanics are owned by
  [09_persistence-migrations.md](./09_persistence-migrations.md#reader-connections).
- **No AB-BA waits.** Code holding the writer must not wait for a lane, lock, or `Deferred` that
  another fiber may hold while waiting for the writer. `makeRunOutcomeRecorder` in
  [`RunMetrics.ts`](../../apps/server/src/orchestration-v2/RunMetrics.ts) is the reference shape:
  `prepare` reads lineage inside the write transaction and `record` does no I/O under the publish
  lane (`RunMetrics.test.ts`).

## Delegation, waves, and wake groups

- **Admission comes from the target driver.** [`DelegatedAdmission.ts`](../../apps/server/src/orchestration-v2/DelegatedAdmission.ts)
  uses the adapter's `maxConcurrentDelegatedSessions` (default 12). `read_only` workspace access
  applies only when the driver declares `defaultReadOnlyForResearchDelegates`, and
  `delegatedRunBinding` re-decides both per run so a provider switch cannot carry an unenforceable
  binding. Free slots go to the delegating parent with the fewest starts in flight or queued, so a
  large wave cannot starve another parent (`EffectOutbox.test.ts`). Outbox claim rules live in
  [01_architecture.md](./01_architecture.md#durable-intent-and-side-effects).
- **Waves are bounded and replay-safe.** A wave admits up to `MAX_WAVE_SEATS` (100, in
  [`settings.ts`](../../packages/contracts/src/settings.ts)) seats. Seat command IDs derive from
  wave ID and seat index (`waveSeatCommandId` in
  [`WaveCoordinator.ts`](../../apps/server/src/orchestration-v2/WaveCoordinator.ts)) so replayed
  launches deduplicate (`WaveCoordinator.settlement-recovery.test.ts`).
- **Wake groups share the seat cap.** The delegation decision
  ([`orchestrator/delegatedTasks.ts`](../../apps/server/src/orchestration-v2/orchestrator/delegatedTasks.ts))
  runs under the parent lock and refuses a closed group or one already at `MAX_WAVE_SEATS` members;
  [`WakeGroups.ts`](../../apps/server/src/orchestration-v2/WakeGroups.ts) stores the state. A group moves from `open`
  to `settled_notice_owed` and then `settled_delivered` or `disposed`, owing its settled notice
  once; the only transition back is an accepted notice dropped unread, re-owed under the same ID.
- **`fork_latest_stable` pins history once.** `contextMode`
  ([`orchestratorMcp.ts`](../../packages/contracts/src/orchestratorMcp.ts)) pins completed history
  before the requesting run at dispatch; a wave pins once and reuses that pin for delayed seats
  (`WaveCoordinator.rosters-status.test.ts`). Revalidation rules: [Delegated history](../../SECURITY.md#delegated-history).

## Delegated task lifecycle

The shared decoder recognizes active, timeout-stopping, paused, cancelling, and settled rows. The
server reducer decides transitions under the parent dispatch lock, with a lossless codec keeping
historical payloads readable without migration. Resumed and cancelling tasks preserve prior pause
history separately from an active pause. Once completion delivery exists, transitions keep it
explicit so SQLite carry-forward matches replay. Acknowledgement and disposal may precede
settlement; claim and delivery require a settled task, and a cancelled delivery run may immediately
reserve a successor. MCP delegations default to one automatic continuation (0 disables; stored tasks
and wave seats keep their budget).

- **Cancellation and completion outrank timeouts.** Explicit cancellation supersedes an in-flight
  timeout even after the child run ends; a natural result projected before a timeout claim wins. A
  committed timeout claim holds settlement until its marker resolves, and a completed child never
  becomes a timeout pause. Parent Stop takes precedence when the cohort is stopped and either an
  outbox delegated Stop or a Stop receipt covers the claimed child run; the claim tracks that run
  until settlement, keeping disposed delivery and stopped-task restart eligibility
  (`DelegatedTaskLifecycle.interleavings.test.ts`, `delegatedTaskReducer.test.ts`).
- **Wave stop fences and crash-gap claims.** A stopping or settled wave blocks new pauses and
  resumes. A timeout claim survives a crash before its Stop marker writes; Stop on a paused task
  records the pause source as the cancelled run when no cancellation marker exists
  (`DelegatedCompletionDelivery.wakeGroups.test.ts`).
- **Owner-scoped restart gates and refunds.** Restart gates follow task ownership so later direct
  user work recovers independently. An undelivered continuation refunds one manual continuation
  within the cap unless a child interrupt request suppresses it (`Orchestrator.control-reads.test.ts`,
  `delegatedTaskReducer.test.ts`).
- **Provisional MCP gating.** MCP holds provisional results while pause or descendant work settles
  and does not end a wait on a pause with a pending automatic resume; Cockpit gives durable state
  precedence over stale telemetry (`DelegatedTaskLifecycle.interleavings.test.ts`).
- **Timeout resume budgets and auto-resume wakes.** Explicit resume from a timeout pause grants one
  fresh budget; manual child Resume runs outside that timer. Pause wakes match the pause occurrence.
  A failed auto-resume clears its pending flag only after confirming non-commit (never retried on
  mode change or restart) and is refused once Stop reached the paused run. No pause wake is kept
  while auto-resume is pending; one cancelled for that reason re-offers once under a new ID
  (`WaveCoordinator.pause-resume.test.ts`, `ProjectionStore.records-reads.test.ts`).
- **Owed wake planning and claim cleanup.** Settlement with an owed wake plans delivery even when
  the same event reserves it. Entering a timeout pause or explicit cancellation clears both the
  timeout marker and SQL claim (`delegatedTaskReducer.test.ts`).
- **Lost completions settle on read.** If the run reaction never lands, `task_status` and
  `hobotnica_thread_wait` run `recoverDelegatedTask` under the parent lock on an unsettled task over
  a finished child so it settles and plans its wake before restart
  (`OrchestratorMcpService.lostCompletion.test.ts`).
- **An accepted wake is owed until read.** Acceptance clears a steered wake's delivery, leaving its
  pending notification item to track unread state. When the host run ends (live or across restart),
  `reopenUnreadDelegatedSteers` moves what the wake carried to a new delivery and marks the item
  interrupted in the same commit, skipping acknowledged results, Stop-reached runs, and closed
  cohorts, and running before child settlement. A wake accepted only after host end stays open and
  re-sends; until unread results are read, the thread's own result does not settle for its parent
  (`DelegatedCompletionDelivery.restart.test.ts`, `SteeringCompletion.wakes-delivery.integration.test.ts`).
- **Unreadable threads keep their effects.** Startup recovery skips threads whose rows this build
  cannot decode; their process-bound effects keep status and claims so a later build has the
  unclaimed steer evidence needed to settle the run (`ProjectionRecovery.test.ts`).

## Quota routing

[`QuotaRoutingService.ts`](../../apps/server/src/orchestration-v2/QuotaRoutingService.ts) picks
failover candidates in two layers: the global `quotaFailoverChain`, then (only for implicit launches
with no chain) legacy `fallbackModelSelection`. Older `settings.json` fields (`quotaFailoverChains`,
`quotaAccountPools`) decode without error and are ignored (`QuotaRoutingService.test.ts`).

- Candidates must affirmatively support the source run's effective policy (runtime mode, interaction
  mode, workspace); native agent-mode picks and modes above the ceiling never route.
- Aliases of the source and visited buckets are skipped so an exhausted bucket is never retried.
- `quotaFailoverMode: "manual"` disables configured-chain auto-routing (legacy fallback still
  applies); switches observe the 30 s `QUOTA_SWITCH_COOLDOWN_MS`.
- `orchestrator_capabilities` also blocks models from failed runs' root usage-limit errors whose
  reset is still ahead, derived at read time and never stored (`ProjectionStore.recovery-forks.test.ts`).

## Retired turn checkpoints

- **Nothing waits on a checkpoint.** Turn checkpoints and rewind were removed. Migration 015
  ([`015_RetireTurnCheckpoints.ts`](../../apps/server/src/persistence/Migrations/015_RetireTurnCheckpoints.ts))
  settles prior captures/operations, cancels their outbox effects, and schedules a queue recheck
  (`Migrations.test.ts`).
- **Checkpoint scopes are still live.** `checkpointScopes`, read through `getCheckpointContext`,
  remain the authority for each run's `cwd`.
- **A rewind past the provider call resets the native session.** Migration 015 clears
  `nativeThreadRef` when a rewind may have truncated provider history; turn start treats a cleared
  ref with delivered turns as a failed resume and recovers the transcript into a fresh native
  session ([`loadNativeThread.ts`](../../apps/server/src/orchestration-v2/turnStart/loadNativeThread.ts)).
- **Their history still decodes.** `run.checkpoint.updated` and
  `thread.checkpoint-operation.updated` replay as no-ops (`Orchestrator.migration.test.ts`); any
  leftover `checkpoint.apply` or `checkpoint.cleanup` effect fails at claim.

## Retired wave synthesis and merge-back

- **A legacy synthesis seat never holds the parent.** Waves with a synthesis seat keep it last
  (migrations `004`/`007` unchanged) and never launch it; once primary seats settle or the wave
  stops, it settles as `cancelled` so the wave wakes the parent (`WaveCoordinator.settlement-recovery.test.ts`).
  `wave.synthesis.updated` events still decode and replay.
- **A pending merge-back is superseded, never applied.** Legacy `merge_back` transfers no longer
  block idle compaction, queued messages, or `/clear`; the target's next message marks them
  `superseded` without building a handoff (`ThreadFork.execution.test.ts`).

## Drains and idle compaction

- **Drains hold, never kill.** [`DrainService.ts`](../../apps/server/src/orchestration-v2/DrainService.ts)
  keeps one `server_drain_state` row, reports live provider work at deadline, and holds until
  cancelled. Final drain checks serialize with queued starts, unadmitted delegated starts do not
  hold a drain, and drain-held runs reconcile after restart (`DrainService.test.ts`; restart handoff
  in [07_server-updates.md](./07_server-updates.md)).
- **Idle compaction is best effort.** [`IdleCompactionService.ts`](../../apps/server/src/orchestration-v2/IdleCompactionService.ts)
  (beta) sends a visible `/compact` turn shortly before a Claude session's prompt cache expires;
  in-memory timers skip pending compactions across restart.
  [`IdleCompaction.ts`](../../apps/server/src/orchestration-v2/IdleCompaction.ts) skips small
  contexts, other providers, switched threads, side chats, and compactions (`IdleCompaction.test.ts`).

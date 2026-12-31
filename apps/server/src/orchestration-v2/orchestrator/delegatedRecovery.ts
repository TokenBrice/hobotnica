import { isDelegatedTaskLifecyclePaused } from "@hobotnica/shared/delegatedTaskLifecycle";
import {
  decodeDelegatedTaskRow,
  lifecycleHasActiveWork,
  encodeDelegatedTaskLifecycle,
  transitionDelegatedTask,
} from "./delegatedTaskReducer.ts";
import * as TaskTimeouts from "../TaskTimeouts.ts";
import * as Cause from "effect/Cause";
import {
  CommandId,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as KeyedLock from "../../lib/KeyedLock.ts";
import {
  backgroundWorkHoldsCompletion,
  withoutPullRequestWatchTasks,
} from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../RestartBackgroundNote.ts";
import { DispatchModeLimit } from "../DispatchModeLimit.ts";
import { delegatedTaskProgress } from "@hobotnica/provider-core/server/subagentProjection";
import { OrchestratorProjectionError } from "./errors.ts";
import {
  DEFERRED_STEER_COMMAND_PREFIX,
  commandThreadId,
  delegatedTaskTerminalStatus,
  isLiveRun,
} from "./helpers.ts";
import type { OrchestratorServices, ReceiptDispatch } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { CompletionDelivery } from "./completionDelivery.ts";
import type { QueuedRuns } from "./queuedRuns.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { RunControl } from "./runControl.ts";
import type { ThreadCommands } from "./threadCommands.ts";
import type { DelegatedTasks } from "./delegatedTasks.ts";
import type { OrchestratorV2Shape } from "../Orchestrator.ts";

type DelegatedRecoveryDeps = OrchestratorServices &
  ReceiptDispatch &
  OrchestratorCore &
  CompletionDelivery &
  QueuedRuns &
  RunControl &
  MessageDispatch &
  ThreadCommands &
  DelegatedTasks;

const REACTION_RETRY_MIN_MS = 250;
const REACTION_RETRY_MAX_MS = 30_000;

const timeoutClaimRetry = Schedule.exponential("200 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

// Startup recovery settles whatever is still missed after this window.
const parentTaskSyncRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

/**
 * Parent task sync, the run-update reactions that drive it, startup recovery, cancellation and
 * timeout claims. Construction forks the event reactions, so it runs once inside the layer.
 */
// Construction runs inside the orchestrator layer's span; the operations below name their own.
export const makeDelegatedRecovery = Effect.fnUntraced(function* (ctx: DelegatedRecoveryDeps) {
  const {
    appOwnedSubagentParentThreadId,
    cancelStaleTaskWakes,
    childAwaitsRestartContinuation,
    dispatchWithReceipt,
    dispatchWithReceiptEffect,
    effectOutbox,
    eventSink,
    finalizeAppOwnedSubagent,
    finalizeDelegatedCompletionDelivery,
    hasOutstandingDelegationBarrier,
    makeSystemEvent,
    mapDispatchError,
    offerChildTaskDeliveries,
    offerDelegatedCompletionDelivery,
    offerPausedTaskWake,
    parentStopIsStoppingChild,
    planWakeGroupSettlement,
    progressAfterTurn,
    projectionStore,
    readCommandProjection,
    releaseUnattendedHolds,
    reopenUnreadDelegatedSteers,
    requeueUnreadSteers,
    retryContinuationStart,
    scope,
    startNextQueuedRun,
    taskTimeouts,
    threadDispatch,
    unreadResultRunIds,
    wakeGroups,
    withSubagentParentLock,
    writeSystemEvents,
  } = ctx;

  const parentTaskSyncRetries = yield* FiberSet.make();
  const syncDelegatedParentTask = Effect.fn("Orchestrator.syncDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
  ) {
    const parentThreadId = yield* appOwnedSubagentParentThreadId(childThreadId);
    if (parentThreadId === undefined) return;
    const finalize = finalizeAppOwnedSubagent(
      childThreadId,
      options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
    );
    yield* threadDispatch.withLock(
      parentThreadId,
      // A failed attempt may have committed the result before offering its wake.
      options.retry
        ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
        : finalize,
    );
  });
  // Only these reactions tell a parent about its child before a restart; a dropped one leaves its task running.
  const updateDelegatedParentTask = Effect.fn("Orchestrator.updateDelegatedParentTask")(function* (
    childThreadId: ThreadId,
    syncRunId?: RunId,
  ) {
    const context = {
      threadId: childThreadId,
      ...(syncRunId === undefined ? {} : { runId: syncRunId }),
    };
    yield* syncDelegatedParentTask(childThreadId, { syncRunId, retry: false }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Retrying a delegated task update for its parent", {
          ...context,
          cause,
        }).pipe(
          Effect.andThen(
            syncDelegatedParentTask(childThreadId, { syncRunId, retry: true }).pipe(
              Effect.retry({ schedule: parentTaskSyncRetry }),
              Effect.delay("1 second"),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to update a delegated task for its parent", {
                  ...context,
                  cause,
                }),
              ),
              FiberSet.run(parentTaskSyncRetries),
            ),
          ),
        ),
      ),
    );
  });
  const handleRunUpdate = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (stored: OrchestrationV2StoredEvent) {
      if (stored.event.type !== "run.updated") return;
      const threadId = stored.event.threadId;
      const run = stored.event.payload;
      // Take parent and child locks sequentially, never nested: delegation holds the parent
      // while writing child events, so nesting parent inside child would invert the order.
      // The keyed semaphores are neither reentrant nor deadlock-aware.
      if (delegatedTaskTerminalStatus(run.status) !== null) {
        // Before the parent hears of the failure: a pending continuation keeps the task open.
        if (run.status === "failed" && run.restartContinuationOfRunId !== undefined) {
          yield* threadDispatch.withLock(threadId, retryContinuationStart(threadId, run.id)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to schedule a restart continuation retry", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        }
        yield* threadDispatch
          .withLock(threadId, finalizeDelegatedCompletionDelivery(threadId, run.id))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to settle a delegated completion delivery", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        const hasUnsettledSteer = yield* effectOutbox.hasUnsettledSteer(threadId).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to check unsettled steers for V2 run update", {
              threadId,
              runId: run.id,
              cause,
            }),
          ),
          Effect.orElseSucceed(() => false),
        );
        if (!hasUnsettledSteer) {
          // Requeuing an unread steer can start a follow-up, which writes the parent.
          yield* withSubagentParentLock(
            threadId,
            threadDispatch.withLock(
              threadId,
              (run.status === "completed"
                ? releaseUnattendedHolds(threadId, run.id).pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("Failed to release unattended queued runs", {
                        threadId,
                        runId: run.id,
                        cause,
                      }),
                    ),
                  )
                : Effect.void
              ).pipe(
                Effect.andThen(
                  requeueUnreadSteers(threadId, [run.id]).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                    ),
                  ),
                ),
                Effect.andThen(
                  Effect.gen(function* () {
                    const { subagents } = yield* projectionStore.getThreadRecords(
                      threadId,
                      ["subagents"],
                      {
                        subagentRunIds: [run.id],
                        omitSettledSubagents: true,
                      },
                    );
                    for (const task of subagents) {
                      if (task.runId === run.id && decodeDelegatedTaskRow(task)._tag === "Paused") {
                        yield* offerPausedTaskWake(task);
                      }
                    }
                  }).pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning(
                        "Failed to offer a paused task wake after the parent run ended",
                        {
                          threadId,
                          runId: run.id,
                          cause,
                        },
                      ),
                    ),
                  ),
                ),
                Effect.andThen(
                  startNextQueuedRun(threadId, {
                    endedRunId: run.id,
                    ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                  }),
                ),
                Effect.andThen(
                  Effect.gen(function* () {
                    const { runs: queuedRuns } = yield* projectionStore.getThreadRecords(
                      threadId,
                      ["runs"],
                      { runStatuses: ["queued"] },
                    );
                    const parked = queuedRuns.filter(
                      (queued) => queued.steerWhenReadyRunId === run.id,
                    );
                    if (parked.length === 0) return;
                    const now = yield* DateTime.now;
                    yield* writeSystemEvents(
                      parked.map((queued) => {
                        const { steerWhenReadyRunId: _, ...unparked } = queued;
                        return {
                          type: "run.updated" as const,
                          threadId,
                          runId: queued.id,
                          ...(queued.rootNodeId === null ? {} : { nodeId: queued.rootNodeId }),
                          providerInstanceId: queued.providerInstanceId,
                          occurredAt: now,
                          payload: unparked,
                        };
                      }),
                    );
                  }),
                ),
              ),
            ),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to unpark steers after a V2 run ended", {
                threadId,
                cause,
              }),
            ),
          );
        } else {
          // The steer's settlement sends its unread result again and then settles this child.
          return;
        }
      }
      yield* updateDelegatedParentTask(threadId, run.id);
    },
    (effect, stored) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to react to V2 run update", {
            threadId: stored.event.threadId,
            sequence: stored.sequence,
            cause,
          }),
        ),
      ),
  );

  // One thread's reactions run in event order; a reaction waiting on one thread's lock must
  // not hold up another thread's.
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

  // Projections already contain historical terminals; replaying them delays startup queue promotion with database size.
  const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
  /**
   * Runs one reaction until the layer closes. Nothing else promotes queues or settles children
   * before a restart, so a failed stream resumes after the last event it handed over.
   */
  const superviseReaction = (
    eventType: OrchestrationV2DomainEvent["type"],
    react: (stored: OrchestrationV2StoredEvent) => Effect.Effect<void>,
  ) => {
    let afterSequence = terminalEventsAfterSequence;
    let stalledFailures = 0;
    return Effect.suspend(() => {
      const from = afterSequence;
      return eventSink.stream({ afterSequence, eventType }).pipe(
        Stream.runForEach((stored) =>
          react(stored).pipe(
            Effect.andThen(
              Effect.sync(() => {
                afterSequence = stored.sequence;
              }),
            ),
          ),
        ),
        Effect.as(false),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          Effect.fnUntraced(function* (cause) {
            stalledFailures = afterSequence > from ? 0 : stalledFailures + 1;
            yield* Effect.logWarning("Orchestrator reaction stream failed; resubscribing", {
              eventType,
              afterSequence,
              stalledFailures,
              cause,
            });
            yield* Effect.sleep(
              Math.min(REACTION_RETRY_MIN_MS * 2 ** stalledFailures, REACTION_RETRY_MAX_MS),
            );
            return true;
          }),
        ),
      );
    }).pipe(Effect.repeat({ while: (failed) => failed }), Effect.asVoid);
  };

  yield* superviseReaction("run.updated", (stored) =>
    stored.event.type === "run.updated" &&
    (!String(stored.commandId).startsWith("command:runtime-reconcile:") ||
      (stored.event.payload.delegatedTaskId !== undefined &&
        stored.event.payload.status === "queued" &&
        stored.event.payload.queueHeld === true)) &&
    ((stored.event.payload.delegatedTaskId !== undefined &&
      (stored.event.payload.status === "queued" ||
        stored.event.payload.status === "starting" ||
        stored.event.payload.status === "waiting")) ||
      stored.event.payload.status === "completed" ||
      stored.event.payload.status === "interrupted" ||
      stored.event.payload.status === "failed" ||
      stored.event.payload.status === "cancelled" ||
      stored.event.payload.status === "rolled_back")
      ? threadReactions.run(stored.event.threadId, handleRunUpdate(stored))
      : Effect.void,
  ).pipe(Effect.forkScoped);

  const deliverDeferredSteers = Effect.fn("Orchestrator.deliverDeferredSteers")(
    function* (stored: OrchestrationV2StoredEvent) {
      if (stored.event.type !== "provider-turn.updated") return;
      const threadId = stored.event.threadId;
      const turn = stored.event.payload;
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued", "running"],
      });
      const run = projection.runs.find(
        (candidate) =>
          candidate.activeAttemptId === turn.runAttemptId && candidate.status === "running",
      );
      if (run === undefined) return;
      const pending = projection.runs
        .filter((queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id)
        .toSorted(
          (left, right) =>
            (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
        );
      for (const queued of pending) {
        yield* dispatchWithReceiptEffect({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(
            `${DEFERRED_STEER_COMMAND_PREFIX}${queued.id}:${run.id}:${turn.runAttemptId}`,
          ),
          threadId,
          queuedRunId: queued.id,
          targetRunId: run.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to deliver a deferred steer", {
              threadId,
              runId: queued.id,
              cause,
            }),
          ),
        );
      }
    },
    (effect, stored) => threadDispatch.withLock(stored.event.threadId, effect),
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to deliver deferred steering", { cause }),
    ),
    (effect, stored) => threadReactions.run(stored.event.threadId, effect),
  );
  yield* superviseReaction("provider-turn.updated", (stored) =>
    stored.event.type === "provider-turn.updated" && stored.event.payload.status === "running"
      ? deliverDeferredSteers(stored)
      : Effect.void,
  ).pipe(Effect.forkScoped);

  // A child whose run ends while its background tasks or its own subagents still run has no
  // result yet. When that work settles there is no run update to finalize it, so these events
  // do it. A roster counts when a task seen holding leaves it, since that may be one follow-up's.
  // So does the first roster of a provider thread older than this process, which may have held.
  const holdingTaskIdsByProviderThread = new Map<
    string,
    { readonly threadId: ThreadId; readonly taskIds: ReadonlySet<string> }
  >();
  const reactionsStartedAt = yield* DateTime.now;
  const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
    const { event } = stored;
    if (event.type === "wave.settled") return true;
    if (event.type === "thread.deleted") {
      for (const [providerThreadId, { threadId }] of holdingTaskIdsByProviderThread)
        if (threadId === event.threadId) holdingTaskIdsByProviderThread.delete(providerThreadId);
      return false;
    }
    if (event.type === "subagent.updated")
      return !lifecycleHasActiveWork(decodeDelegatedTaskRow(event.payload));
    if (event.type !== "provider-thread.updated") return false;
    const holding = new Set(
      (event.payload.pendingBackgroundTasks ?? [])
        .filter((task) => backgroundWorkHoldsCompletion([task]))
        .map((task) => task.taskId),
    );
    const { id, createdAt } = event.payload;
    const previous = holdingTaskIdsByProviderThread.get(id);
    const predatesReactions = DateTime.isLessThan(createdAt, reactionsStartedAt);
    // An older thread keeps an empty entry, which records that its first roster was seen.
    if (holding.size > 0 || predatesReactions)
      holdingTaskIdsByProviderThread.set(id, { threadId: event.threadId, taskIds: holding });
    else holdingTaskIdsByProviderThread.delete(id);
    return previous === undefined
      ? predatesReactions
      : [...previous.taskIds].some((taskId) => !holding.has(taskId));
  };
  yield* Effect.forEach(
    ["provider-thread.updated", "subagent.updated", "wave.settled", "thread.deleted"] as const,
    (eventType) =>
      superviseReaction(eventType, (stored) =>
        settlesChildWork(stored)
          ? threadReactions.run(
              stored.event.threadId,
              updateDelegatedParentTask(stored.event.threadId),
            )
          : Effect.void,
      ).pipe(Effect.forkScoped),
    { discard: true },
  );

  const recoverDelegatedTasks = Effect.gen(function* () {
    // A result this thread's agent never read keeps the thread working, so it is owed again before
    // the thread's own result can settle for its parent. Unread steers are requeued last, below.
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch.withLock(threadId, reopenUnreadDelegatedSteers(threadId)).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to reopen an unread delegated result during recovery", {
                  threadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread delegated results during recovery", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            Effect.gen(function* () {
              const thread = yield* projectionStore.getThreadShell(threadId);
              const parentThreadId = thread?.lineage.parentThreadId;
              if (parentThreadId === undefined || parentThreadId === null) return;
              yield* threadDispatch.withLock(parentThreadId, finalizeAppOwnedSubagent(threadId));
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to recover terminal app-owned subagent", {
                  childThreadId: threadId,
                  cause,
                }),
              ),
            ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
          cause,
        }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("queued-pause-wakes").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch
              .withLock(
                threadId,
                readCommandProjection(threadId).pipe(Effect.flatMap(cancelStaleTaskWakes)),
              )
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Failed to reconcile queued pause wakes during recovery", {
                    threadId,
                    cause,
                  }),
                ),
              ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to inspect queued pause wakes during recovery", { cause }),
      ),
    );
    yield* wakeGroups.outstanding().pipe(
      Effect.flatMap((groups) =>
        Effect.forEach(
          groups,
          (group) =>
            threadDispatch
              .withLock(
                group.parent_thread_id,
                Effect.gen(function* () {
                  const run = yield* projectionStore.getRun(
                    group.parent_thread_id,
                    group.parent_run_id,
                  );
                  if (run === undefined) return false;
                  const events = yield* planWakeGroupSettlement(
                    group.parent_thread_id,
                    run,
                    group.wake_group,
                    yield* DateTime.now,
                  );
                  if (events.length > 0)
                    yield* writeSystemEvents(events, [], { updateDelegatedCompletionOnly: true });
                  return events.some(
                    (event) =>
                      event.type === "wake-group.updated" && event.payload.state === "disposed",
                  );
                }),
              )
              .pipe(
                Effect.flatMap((closed) =>
                  closed ? updateDelegatedParentTask(group.parent_thread_id) : Effect.void,
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to reconcile a wake group during recovery", {
                    parentThreadId: group.parent_thread_id,
                    parentRunId: group.parent_run_id,
                    wakeGroup: group.wake_group,
                    cause,
                  }),
                ),
              ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect wake groups during recovery", { cause }),
      ),
    );
    yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
      Effect.tap((threadIds) =>
        Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
      ),
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            threadDispatch
              .withLock(
                threadId,
                Effect.gen(function* () {
                  const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                  // Only the current delivery's run can settle its cohort; revisiting historical delivery runs repeatedly reloads the thread.
                  const openDeliveryMessageIds = new Set(
                    projection.runs.flatMap((run) =>
                      run.delegatedCompletion?.delivery == null
                        ? []
                        : [run.delegatedCompletion.delivery.messageId],
                    ),
                  );
                  const terminalDeliveryRunIds = projection.runs
                    .filter(
                      (run) =>
                        delegatedTaskTerminalStatus(run.status) !== null &&
                        openDeliveryMessageIds.has(run.userMessageId),
                    )
                    .map((run) => run.id);
                  for (const runId of terminalDeliveryRunIds) {
                    yield* finalizeDelegatedCompletionDelivery(threadId, runId);
                  }
                  const refreshed =
                    terminalDeliveryRunIds.length === 0
                      ? projection
                      : yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                  for (const run of refreshed.runs) {
                    if (
                      run.delegatedCompletion?.delivery !== null &&
                      run.delegatedCompletion !== undefined
                    ) {
                      yield* offerDelegatedCompletionDelivery(threadId, run.id);
                    }
                  }
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to recover delegated completion delivery", {
                    threadId,
                    cause,
                  }),
                ),
              ),
          { concurrency: 8, discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
          cause,
        }),
      ),
    );
    // Recovery leaves a steer the provider had not read pending, and no run update follows it.
    yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
      Effect.flatMap((threadIds) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            withSubagentParentLock(
              threadId,
              threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to requeue an unread steer during recovery", {
                  threadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
      ),
    );
  });

  const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
    function* (
      childThreadId: ThreadId,
      taskId?: NodeId,
      onPendingContinuation?: (run: OrchestrationV2Run) => void,
    ) {
      if (yield* hasOutstandingDelegationBarrier(childThreadId)) return true;
      const records = yield* projectionStore.getThreadRecords(
        childThreadId,
        [
          "runs",
          "messages",
          "subagents",
          "providerThreads",
          "providerTurns",
          "attempts",
          "turnItems",
        ],
        {
          messageRoles: ["user"],
          turnItemTypes: ["notification"],
          turnItemStatuses: ["pending"],
        },
      );
      const child = {
        ...records,
        providerThreads: withoutPullRequestWatchTasks(records.providerThreads),
        unreadResultRunIds: yield* unreadResultRunIds(childThreadId, records),
      };
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        return yield* childAwaitsRestartContinuation(runs, run, undefined, onPendingContinuation);
      }
      const progress = delegatedTaskProgress(child);
      if (
        progress.resultRun === undefined &&
        child.runs.every(
          (run) => run.status === "rolled_back" || delegatedTaskTerminalStatus(run.status) !== null,
        )
      )
        return false;
      if (progress.state !== "result_available" || progress.resultRun === undefined) return true;
      return yield* childAwaitsRestartContinuation(
        child.runs,
        progress.resultRun,
        undefined,
        onPendingContinuation,
      );
    },
    (effect, childThreadId, _taskId?, _onPendingContinuation?) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      ),
  );

  const recoverDelegatedTask = Effect.fn("Orchestrator.recoverDelegatedTask")(
    function* (
      threadId: ThreadId,
      options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
    ) {
      const completedRunId = options?.completedRunId;
      if (completedRunId !== undefined) {
        const settleCompletedRun = threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            const message = yield* projectionStore.getRunMessage(threadId, completedRunId);
            if (message?.delegatedCompletion !== undefined) {
              // A prior attempt may have committed the next generation before offering its wake.
              yield* offerDelegatedCompletionDelivery(
                threadId,
                message.delegatedCompletion.parentRunId,
              );
              yield* finalizeDelegatedCompletionDelivery(threadId, completedRunId);
            }
            if (!(yield* effectOutbox.hasUnsettledSteer(threadId))) {
              const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                runIds: [completedRunId],
              });
              const completedRun = runs.find((run) => run.id === completedRunId);
              if (
                completedRun !== undefined &&
                delegatedTaskTerminalStatus(completedRun.status) !== null
              ) {
                if (completedRun.status === "completed") {
                  yield* releaseUnattendedHolds(threadId, completedRunId);
                }
                yield* requeueUnreadSteers(threadId, [completedRunId]).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                  ),
                );
                yield* startNextQueuedRun(threadId, {
                  endedRunId: completedRunId,
                  ...(completedRun.status === "failed" ? { failedRunId: completedRunId } : {}),
                });
              }
            }
          }),
        );
        yield* withSubagentParentLock(threadId, settleCompletedRun);
      }
      const sourceRunId = options?.sourceRunId;
      const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
      if (parentThreadId === undefined) return;
      if (
        sourceRunId === undefined &&
        !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
      )
        return;
      yield* threadDispatch.withLock(
        parentThreadId,
        offerChildTaskDeliveries(parentThreadId, threadId).pipe(
          Effect.andThen(
            finalizeAppOwnedSubagent(
              threadId,
              sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
            ),
          ),
        ),
      );
    },
    (effect, threadId, _options) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const cancelDelegatedTaskUnderParentLock = Effect.fn(
    "Orchestrator.cancelDelegatedTaskUnderParentLock",
  )(function* <E, R>(
    input: {
      readonly parentThreadId: ThreadId;
      readonly taskId: NodeId;
      readonly command: Extract<OrchestrationV2ServerCommand, { type: "thread.stop" }>;
      readonly stopDescendants: (
        dispatch: OrchestratorV2Shape["dispatch"],
      ) => Effect.Effect<void, E, R>;
    },
    timeout?: TaskTimeouts.TaskTimeoutAttempt,
  ) {
    const { command } = input;
    const { subagents } = yield* projectionStore
      .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
      .pipe(mapDispatchError(command));
    const task = subagents.find(
      (candidate) =>
        candidate.id === input.taskId &&
        candidate.origin === "app_owned" &&
        candidate.childThreadId === command.threadId &&
        lifecycleHasActiveWork(decodeDelegatedTaskRow(candidate)),
    );
    const lifecycle = task === undefined ? undefined : decodeDelegatedTaskRow(task);
    if (timeout !== undefined && (lifecycle === undefined || lifecycle._tag === "Cancelling")) {
      yield* taskTimeouts.disarm(timeout, yield* DateTime.now).pipe(mapDispatchError(command));
      return;
    }
    const child = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs", "messages", "subagents", "providerThreads"], {
        messageRoles: ["user"],
      })
      .pipe(mapDispatchError(command));
    const followUpRun = child.runs
      .filter((run) => run.delegatedTaskId === input.taskId)
      .toSorted((a, b) => b.ordinal - a.ordinal)[0];
    const hasInFlightTimeout =
      task !== undefined &&
      (lifecycle?._tag === "StoppingForTimeout" ||
        (task.executionTimeoutMs !== undefined &&
          (yield* taskTimeouts.isClaimed(task.id).pipe(mapDispatchError(command)))));
    const unsettled =
      timeout !== undefined ||
      (lifecycle !== undefined && isDelegatedTaskLifecyclePaused(lifecycle)) ||
      hasInFlightTimeout ||
      (followUpRun === undefined
        ? child.thread.forkedFrom?.type === "node" &&
          child.thread.forkedFrom.nodeId === input.taskId &&
          progressAfterTurn(child).state !== "result_available"
        : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
          delegatedTaskAwaitsWork(delegatedTaskRuns(child, input.taskId), child));
    const parentStoppedTimeout = yield* threadDispatch.withLock(
      command.threadId,
      Effect.gen(function* () {
        // Hold intake closed until descendants stop and this thread's Stop commits.
        yield* input.stopDescendants((command) =>
          commandThreadId(command) === input.command.threadId
            ? dispatchWithReceiptEffect(command)
            : dispatchWithReceipt(command),
        );
        const child = yield* projectionStore
          .getThreadRecords(
            command.threadId,
            ["runs", "messages", "subagents", "providerThreads"],
            { messageRoles: ["user"] },
          )
          .pipe(mapDispatchError(command));
        const followUpRun = child.runs
          .filter((run) => run.delegatedTaskId === input.taskId)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const monitorRunIds = new Set(
          child.messages
            .filter((message) => message.notification?.source.kind === "monitor")
            .map((message) => message.runId),
        );
        const activeRun = child.runs
          .filter((run) => isLiveRun(run) && !monitorRunIds.has(run.id))
          .toSorted((a, b) => b.ordinal - a.ordinal)[0];
        const cancelledRunId =
          timeout?.child_run_id ??
          (followUpRun ?? activeRun ?? progressAfterTurn(child).resultRun)?.id;
        const now = yield* DateTime.now;
        const stopTarget = child.runs.findLast(isLiveRun);
        if (timeout !== undefined) {
          const claimedRun = child.runs.find((run) => run.id === timeout.child_run_id);
          const liveAttemptId =
            claimedRun !== undefined && isLiveRun(claimedRun)
              ? claimedRun.activeAttemptId
              : timeout.attempt_id;
          // The budget is spent, and the attempt that took over started while the claim blocked it
          // from arming a deadline of its own.
          if (liveAttemptId !== null && liveAttemptId !== timeout.attempt_id) {
            yield* taskTimeouts
              .transferClaim(timeout, liveAttemptId, now)
              .pipe(mapDispatchError(command));
            return;
          }
          if (claimedRun === undefined || liveAttemptId === null) {
            yield* taskTimeouts.disarm(timeout, now).pipe(mapDispatchError(command));
            return;
          }
        }
        if (
          timeout !== undefined &&
          task !== undefined &&
          (yield* parentStopIsStoppingChild(task, timeout.child_run_id, timeout).pipe(
            mapDispatchError(command),
          ))
        ) {
          if (
            stopTarget?.id === timeout.child_run_id &&
            stopTarget.activeAttemptId === timeout.attempt_id
          ) {
            // Keep the receipt key while recording why this Stop reached the child.
            yield* dispatchWithReceiptEffect({
              ...command,
              reason: TaskTimeouts.PARENT_STOP_TIMEOUT_INTERRUPT_REASON,
            });
          }
          return timeout;
        }
        const decision =
          lifecycle !== undefined && unsettled && cancelledRunId !== undefined
            ? transitionDelegatedTask(
                lifecycle,
                timeout === undefined
                  ? { _tag: "ExplicitCancel", stopRunId: cancelledRunId }
                  : { _tag: "TimeoutMarkerCommitted", runId: cancelledRunId },
                { timeoutClaimed: timeout !== undefined },
              )
            : undefined;
        const cancelledTask =
          task !== undefined && decision?._tag === "Next"
            ? encodeDelegatedTaskLifecycle(decision.next, { ...task, updatedAt: now })
            : undefined;
        if (
          timeout !== undefined &&
          (stopTarget?.id !== timeout.child_run_id ||
            stopTarget.activeAttemptId !== timeout.attempt_id)
        ) {
          if (cancelledTask === undefined && lifecycle?._tag !== "StoppingForTimeout") {
            yield* taskTimeouts.disarm(timeout, now).pipe(mapDispatchError(command));
          } else if (
            cancelledTask !== undefined &&
            task?.cancellationReason !== "execution_timeout"
          ) {
            yield* Effect.gen(function* () {
              const marker = yield* makeSystemEvent({
                type: "subagent.updated",
                threadId: cancelledTask.threadId,
                nodeId: cancelledTask.id,
                occurredAt: now,
                payload: cancelledTask,
              });
              yield* eventSink.write({ commandId: command.commandId, events: [marker] });
            }).pipe(mapDispatchError(command));
          }
          return;
        }
        // The marker, Stop receipt and interrupt outbox commit together under both locks.
        yield* dispatchWithReceiptEffect(command, [], cancelledTask);
      }),
    );
    yield* finalizeAppOwnedSubagent(
      command.threadId,
      parentStoppedTimeout === undefined ? undefined : { parentStoppedTimeout },
    ).pipe(mapDispatchError(command));
    // The terminal task projection clears the claim even if the provider settles later.
    yield* readCommandProjection(input.parentThreadId).pipe(
      Effect.flatMap(cancelStaleTaskWakes),
      mapDispatchError(command),
    );
  });

  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = (input) =>
    threadDispatch.withLock(input.parentThreadId, cancelDelegatedTaskUnderParentLock(input));

  const finishTimeoutClaim: (task: TaskTimeouts.TaskTimeoutAttempt) => Effect.Effect<void> =
    Effect.fn("Orchestrator.finishTimeoutClaim")(function* (task) {
      const { parent_thread_id: parentThreadId, child_thread_id: threadId, task_id: taskId } = task;
      const cancel = threadDispatch.withLock(
        parentThreadId,
        Effect.gen(function* () {
          const parent = yield* projectionStore.getThreadShell(parentThreadId);
          if (parent === null || parent.deletedAt !== null) {
            yield* taskTimeouts.disarm(task, yield* DateTime.now);
            return;
          }
          if (!(yield* taskTimeouts.isClaimed(taskId, task))) return;
          const command = {
            type: "thread.stop" as const,
            commandId: TaskTimeouts.timeoutStopCommandId(task),
            threadId,
            cancelQueuedTaskIds: [taskId],
            reason: TaskTimeouts.EXECUTION_TIMEOUT_INTERRUPT_REASON,
          };
          yield* cancelDelegatedTaskUnderParentLock(
            {
              parentThreadId,
              taskId,
              command,
              stopDescendants: () => Effect.void,
            },
            task,
          ).pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: parent.runtimeMode,
              interactionMode: parent.interactionMode,
            }),
            Effect.catchTags({
              OrchestratorThreadAboveModeLimitError: Effect.fn("Orchestrator.refuseTimeoutClaim")(
                function* (error) {
                  yield* taskTimeouts.disarm(task, yield* DateTime.now);
                  yield* Effect.logWarning(
                    "Delegated task timeout refused above the parent mode limit",
                    { taskId, error },
                  );
                  yield* finalizeAppOwnedSubagent(threadId);
                },
              ),
            }),
          );
        }),
      );
      const finishTransferredClaim = Effect.suspend(() => taskTimeouts.getClaim(taskId)).pipe(
        Effect.flatMap((claim) =>
          claim === undefined || claim.attempt_id === task.attempt_id
            ? Effect.void
            : finishTimeoutClaim(claim),
        ),
      );
      const logFailure = (cause: unknown) =>
        Effect.logError("Failed to finish a delegated task timeout claim", { taskId, cause });
      yield* cancel.pipe(
        Effect.andThen(finishTransferredClaim),
        Effect.catch((initialError) =>
          Effect.logWarning(
            "Retrying delegated task timeout claim finish after transient failure",
            {
              taskId,
              cause: initialError,
            },
          ).pipe(
            Effect.andThen(Effect.sleep("100 millis")),
            Effect.andThen(
              cancel.pipe(
                Effect.andThen(finishTransferredClaim),
                Effect.retry({
                  schedule: timeoutClaimRetry,
                  while: () =>
                    taskTimeouts.isClaimed(taskId, task).pipe(Effect.orElseSucceed(() => true)),
                }),
              ),
            ),
            Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), logFailure),
            Effect.interruptible,
            Effect.forkIn(scope),
            Effect.asVoid,
          ),
        ),
        Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), logFailure),
      );
    });

  const startTaskTimeouts = yield* Effect.cached(
    Effect.gen(function* () {
      const recoverClaims = taskTimeouts.claimed.pipe(
        Effect.flatMap((tasks) => Effect.forEach(tasks, finishTimeoutClaim, { discard: true })),
      );
      // A claim leaves no deadline for the timers to find, so only this scan can finish it.
      yield* recoverClaims.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Retrying delegated task timeout claim recovery", { cause }).pipe(
            Effect.andThen(
              recoverClaims.pipe(
                Effect.retry(timeoutClaimRetry),
                Effect.delay("100 millis"),
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logError("Failed to recover delegated task timeout claims", { cause }),
                ),
                Effect.forkIn(scope),
              ),
            ),
            Effect.asVoid,
          ),
        ),
      );
      yield* Effect.scoped(
        TaskTimeouts.runTimers(taskTimeouts, taskTimeouts.changed, finishTimeoutClaim),
      ).pipe(Effect.forkIn(scope));
    }),
  );

  return {
    recoverDelegatedTasks,
    startTaskTimeouts,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
  };
});

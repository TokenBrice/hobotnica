import * as Cause from "effect/Cause";
import { latestRootProviderFailure } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  CommandId,
  type NodeId,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { delegatedStructuredResult, delegatedVerdict } from "../runOutput.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { isActiveRun } from "../CommandPolicy.ts";
import {
  cancelledBeforeStart,
  delegatedTaskAwaitsWork,
  isUndeliveredCapContinuationFailure,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../RestartBackgroundNote.ts";
import { RUN_TOOL_ITEM_TYPES } from "../RunLedger.ts";
import { unrecordedContinuationModes } from "../DispatchModeLimit.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@hobotnica/provider-core/server/subagentProjection";
import { OrchestratorProjectionError, OrchestratorV2Error } from "./errors.ts";
import {
  decodeDelegatedTaskRow,
  encodeDelegatedTaskLifecycle,
  MAX_DELEGATED_TASK_CONTINUATIONS,
  transitionDelegatedTask,
} from "./delegatedTaskReducer.ts";
import {
  DELEGATED_CHILD_RUN_WINDOW,
  type DelegatedChildControls,
  contextSourcePointForRun,
  delegatedTaskTerminalStatus,
  encodePausedTaskWake,
  hasLiveRun,
  providerThreadForRun,
  providerTurnForRun,
  ranSince,
  reportRunsRead,
} from "./helpers.ts";
import type { OrchestratorServices, ReceiptDispatch } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { CompletionDelivery } from "./completionDelivery.ts";
import type { QueuedRuns } from "./queuedRuns.ts";
import type { RunControl } from "./runControl.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { DelegatedTaskDispatch } from "./delegatedTaskDispatch.ts";

type DelegatedTaskFinalizationDeps = OrchestratorServices &
  ReceiptDispatch &
  OrchestratorCore &
  CompletionDelivery &
  QueuedRuns &
  RunControl &
  MessageDispatch;

const AUTO_CONTINUATION_PROMPT =
  "You reached the request limit for one turn. Finish the remaining work with as few tool calls as you can, then reply with your final report. If you cannot finish, report what is done and what remains.";

const autoResumeCommandId = (taskId: NodeId, sourceRunId: RunId) =>
  CommandId.make(`command:system:delegated-task-resume:${taskId}:${sourceRunId}`);

/**
 * The one owner of settling, pausing, delivering and releasing a delegated task. Callers hold the
 * parent thread's dispatch lock across all four phases.
 */
export const makeDelegatedTaskFinalization = (
  ctx: DelegatedTaskFinalizationDeps,
  resolveResumablePauseSession: DelegatedTaskDispatch["resolveResumablePauseSession"],
) => {
  const {
    childAwaitsRestartContinuation,
    commandReceipts,
    delegatedCompletionPlanEvents,
    dispatchWithReceiptEffect,
    effectOutbox,
    eventSink,
    hasOutstandingDelegationBarrier,
    idAllocator,
    offerDelegatedCompletionDelivery,
    pauseWakeId,
    pauseWakeReplacementId,
    pauseWakeIsCurrent,
    planDelegatedCompletionDelivery,
    planWakeGroupSettlement,
    projectionStore,
    readDelegatedCompletionPlanRecords,
    resumeDelegatedTaskUnderParentLock,
    settleWaveMember,
    taskTimeouts,
    threadDispatch,
    unreadResultRunIds,
    writeSystemEvents,
  } = ctx;

  // A finished delegate otherwise keeps its provider process until the idle timeout. Callers hold
  // the parent lock; the child lock orders this after any follow-up that started a run meanwhile.
  const releaseFinishedDelegateSessions = Effect.fn("Orchestrator.releaseFinishedDelegateSessions")(
    function* (childThreadId: ThreadId, resultRunId: RunId, taskId: NodeId) {
      yield* threadDispatch.withLock(
        childThreadId,
        Effect.gen(function* () {
          const { controls: child, progress } = yield* readDelegatedChildControls(childThreadId, [
            taskId,
          ]);
          // Unawaited background tasks still allow a result but die with the process; the idle
          // timer keeps their process pinned.
          if (
            progress.state !== "result_available" ||
            hasLiveRun(child) ||
            child.providerThreads.some((thread) => (thread.pendingBackgroundTasks ?? []).length > 0)
          )
            return;
          const { providerSessions } = yield* projectionStore.getThreadRecords(childThreadId, [
            "providerSessions",
          ]);
          for (const session of providerSessions) {
            // Shared processes unload their threads themselves; only a per-thread process lingers.
            if (
              session.status === "stopped" ||
              session.status === "error" ||
              session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
            )
              continue;
            yield* dispatchWithReceiptEffect({
              type: "provider-session.detach",
              commandId: CommandId.make(
                `command:system:delegated-task-release:${resultRunId}:${session.id}`,
              ),
              threadId: childThreadId,
              providerSessionId: session.id,
              reason: "Delegated task finished.",
            });
          }
        }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to release a finished delegate's provider session", { cause }),
    ),
  );

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads", "turnItems"],
      {
        messageRoles: ["user"],
        delegatedTaskMessagesOnly: true,
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending"],
      },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (childThreadId: ThreadId, taskIds: ReadonlyArray<NodeId>) {
      // Progress tells a held wake from a held message the user wrote by the run's message.
      const withHeldMessages = Effect.fn("Orchestrator.readHeldRunMessages")(function* <
        A extends Omit<DelegatedChildControls, "runsFloor">,
      >(read: A) {
        const heldRunIds = read.runs.flatMap((run) =>
          run.status === "queued" && run.queueHeld === true ? [run.id] : [],
        );
        if (heldRunIds.length === 0) return read;
        const { messages } = yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: heldRunIds,
        });
        return { ...read, messages: [...read.messages, ...messages] };
      });
      const withUnreadResults = Effect.fnUntraced(function* <
        A extends Parameters<typeof unreadResultRunIds>[1],
      >(read: A) {
        return { ...read, unreadResultRunIds: yield* unreadResultRunIds(childThreadId, read) };
      });
      const controls: DelegatedChildControls = yield* withHeldMessages(
        yield* projectionStore.getDelegatedChildControls(childThreadId, {
          taskIds,
          windowSize: DELEGATED_CHILD_RUN_WINDOW,
        }),
      ).pipe(Effect.flatMap(withUnreadResults));
      const progress = delegatedTaskProgress(controls);
      // The latest result may have ended before the runs read above; then read them all.
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        const all = yield* withHeldMessages(
          yield* readAllDelegatedChildControls(childThreadId),
        ).pipe(Effect.flatMap(withUnreadResults));
        return { controls: all, progress: delegatedTaskProgress(all) };
      }
      return { controls, progress };
    },
  );

  const tryAutoResume = Effect.fn("Orchestrator.tryAutoResume")(function* (
    task: OrchestrationV2Subagent,
  ) {
    const lifecycle = decodeDelegatedTaskRow(task);
    if (lifecycle._tag !== "Paused" || !lifecycle.budget.autoResumePending) return false;
    const { pause } = lifecycle;
    return yield* resumeDelegatedTaskUnderParentLock({
      type: "thread.delegatedTask.resume",
      commandId: autoResumeCommandId(task.id, pause.sourceRunId),
      threadId: task.threadId,
      taskId: task.id,
      expectedSourceRunId: pause.sourceRunId,
      prompt: AUTO_CONTINUATION_PROMPT,
      automatic: true,
    }).pipe(
      Effect.as(true),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Automatic delegated continuation left the task paused", {
            taskId: task.id,
            cause,
          }).pipe(Effect.as(false)),
      ),
    );
  });

  /**
   * Callers hold the parent thread's dispatch lock. A failure is persisted only when the resume
   * provably did not commit and the same occurrence is still pending; any doubt leaves it pending,
   * so the next finalize or restart recovery retries and a committed resume replays from its receipt.
   */
  const recordAutoResumeFailure = Effect.fn("Orchestrator.recordAutoResumeFailure")(function* (
    task: OrchestrationV2Subagent,
  ) {
    const lifecycle = decodeDelegatedTaskRow(task);
    if (lifecycle._tag !== "Paused") return undefined;
    const { threadId } = task;
    const occurrence = lifecycle.pause.occurrenceRunId ?? lifecycle.pause.sourceRunId;
    const recorded = yield* Effect.gen(function* () {
      // Automatic refusals write no receipt, so any receipt means the resume committed.
      const receipt = yield* commandReceipts.getByCommandId(
        autoResumeCommandId(task.id, lifecycle.pause.sourceRunId),
      );
      if (Option.isSome(receipt)) return undefined;
      const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
        subagentIds: [task.id],
      });
      const fresh = subagents.find((row) => row.id === task.id && row.origin === "app_owned");
      const current = fresh === undefined ? undefined : decodeDelegatedTaskRow(fresh);
      if (
        fresh === undefined ||
        current?._tag !== "Paused" ||
        current.budget.autoResumePending !== true ||
        (current.pause.occurrenceRunId ?? current.pause.sourceRunId) !== occurrence
      )
        return undefined;
      const failed = transitionDelegatedTask(current, { _tag: "AutoResumeFailed" });
      if (failed._tag !== "Next") return undefined;
      const now = yield* DateTime.now;
      const row = encodeDelegatedTaskLifecycle(failed.next, { ...fresh, updatedAt: now });
      yield* writeSystemEvents([
        {
          type: "subagent.updated",
          threadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          occurredAt: now,
          payload: row,
        },
      ]);
      return row;
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Could not confirm an automatic delegated continuation failed", {
            taskId: task.id,
            cause,
          }).pipe(Effect.as(undefined)),
      ),
    );
    return recorded;
  });

  const offerPausedTaskWake = Effect.fn("Orchestrator.offerPausedTaskWake")(function* (
    task: OrchestrationV2Subagent,
  ): Effect.fn.Return<void, OrchestratorV2Error> {
    const lifecycle = decodeDelegatedTaskRow(task);
    const { childThreadId } = task;
    if (lifecycle._tag !== "Paused" || childThreadId === null) return;
    const { pause } = lifecycle;
    const threadId = task.threadId;
    const parent = yield* projectionStore
      .getThreadRecords(threadId, ["runs"], {
        runIds: task.runId === null ? [] : [task.runId],
      })
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    if (
      parent.thread.archivedAt !== null ||
      parent.thread.deletedAt !== null ||
      ((task.completionWake ?? "settled_only") === "settled_only" && hasLiveRun(parent)) ||
      !(yield* pauseWakeIsCurrent(task).pipe(
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      ))
    )
      return;
    const {
      sourceRunId,
      reason,
      partialSummary,
      partialSummaryTruncated,
      partialSummarySourceRunId,
      canContinueInSession,
      remainingContinuations,
    } = pause;
    const payload = yield* encodePausedTaskWake({
      taskId: task.id,
      childThreadId,
      sourceRunId,
      reason,
      partialSummary,
      ...(partialSummaryTruncated === undefined ? {} : { partialSummaryTruncated }),
      ...(partialSummarySourceRunId === undefined ? {} : { partialSummarySourceRunId }),
      canContinueInSession,
      remainingContinuations,
    }).pipe(Effect.orDie);
    const excerptNote = partialSummaryTruncated
      ? ` The summary is truncated. Use hobotnica_thread_read on childThreadId for the full output from run ${partialSummarySourceRunId ?? sourceRunId}.`
      : "";
    const occurrence = pause.occurrenceRunId ?? sourceRunId;
    const primary = pauseWakeId(task.id, occurrence);
    const projectionError = (cause: unknown) =>
      new OrchestratorProjectionError({ threadId, cause });
    // A primary cancelled before it started (stale while the resume was pending, or by a person)
    // replays its own receipt, so one re-offer goes out under a replacement id.
    let messageId = primary;
    const { messages } = yield* projectionStore
      .getThreadRecords(threadId, ["messages"], { messageIds: [primary] })
      .pipe(Effect.mapError(projectionError));
    const queued = messages.find((message) => message.id === primary);
    if (queued !== undefined && queued.runId !== null) {
      const { runs } = yield* projectionStore
        .getThreadRecords(threadId, ["runs"], { runIds: [queued.runId] })
        .pipe(Effect.mapError(projectionError));
      if (runs.some((run) => run.id === queued.runId && cancelledBeforeStart(run)))
        messageId = pauseWakeReplacementId(task.id, occurrence);
    }
    yield* dispatchWithReceiptEffect({
      type: "message.dispatch",
      commandId: CommandId.make(`command:system:${messageId}`),
      threadId,
      messageId,
      text: `A delegated task paused. ${payload}${excerptNote} Use task_resume with taskId and expectedSourceRunId if it can continue and work remains, or task_cancel if it should stop.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId },
        outcome: "updated",
        summary: "Delegated task paused",
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const handlePausedTask = Effect.fn("Orchestrator.handlePausedTask")(function* (
    task: OrchestrationV2Subagent,
    paused?: ReturnType<typeof transitionDelegatedTask>,
  ) {
    const decision =
      paused ?? transitionDelegatedTask(decodeDelegatedTaskRow(task), { _tag: "PauseReady" });
    if (decision._tag !== "Next") return;
    if (decision.intents.some((intent) => intent._tag === "TryAutoResume")) {
      if (yield* tryAutoResume(task)) return;
      const failed = yield* recordAutoResumeFailure(task);
      if (failed !== undefined) yield* offerPausedTaskWake(failed);
      return;
    }
    if (decision.intents.some((intent) => intent._tag === "OfferPauseWake"))
      yield* offerPausedTaskWake(task);
  });

  /** A task whose child run is still going mirrors that run's status onto the parent's rows. */
  const syncAppOwnedSubagentTask = Effect.fn("Orchestrator.syncAppOwnedSubagentTask")(function* (
    parentThreadId: ThreadId,
    task: OrchestrationV2Subagent,
    childRun: OrchestrationV2Run,
  ) {
    const status: "idle" | "pending" | "waiting" | "running" =
      childRun.status === "queued"
        ? childRun.queueHeld === true
          ? "idle"
          : "pending"
        : childRun.status === "waiting"
          ? "waiting"
          : "running";
    if (task.result !== null) return;
    const synced = transitionDelegatedTask(decodeDelegatedTaskRow(task), {
      _tag: "SyncChild",
      status,
    });
    if (synced._tag !== "Next") return;
    const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["nodes", "turnItems"], {
      nodeIds: [task.id],
      turnItemNodeIds: [task.id],
      turnItemTypes: ["subagent"],
    });
    const now = yield* DateTime.now;
    const scope = {
      threadId: parent.thread.id,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
    };
    const node = parent.nodes.find((row) => row.id === task.id);
    const item = parent.turnItems.find(
      (row) => row.type === "subagent" && row.subagentId === task.id,
    );
    yield* writeSystemEvents([
      {
        ...scope,
        type: "subagent.updated",
        payload: encodeDelegatedTaskLifecycle(synced.next, {
          ...task,
          completedAt: null,
          updatedAt: now,
        }),
      },
      ...(node === undefined
        ? []
        : [
            {
              ...scope,
              type: "node.updated" as const,
              payload: { ...node, status, completedAt: null },
            },
          ]),
      ...(item === undefined
        ? []
        : [
            {
              ...scope,
              type: "turn-item.updated" as const,
              payload: { ...item, status, completedAt: null, updatedAt: now },
            },
          ]),
    ]);
  });

  /**
   * Settle phase: picks the run the task ends on and decides its settlement. Returns undefined when
   * the task is not ready to settle, was paused, or already sent its result.
   */
  const settleAppOwnedSubagentTask = Effect.fn("Orchestrator.settleAppOwnedSubagentTask")(
    function* (
      childControls: DelegatedChildControls,
      options: {
        readonly settledContinuationOf?: RunId;
        readonly syncRunId?: RunId;
        readonly task: OrchestrationV2Subagent;
        readonly resultRun?: OrchestrationV2Run;
        readonly parentStoppingChild?: boolean;
      },
    ) {
      const childThreadId = childControls.thread.id;
      const forkedFrom = childControls.thread.forkedFrom;
      if (
        childControls.thread.lineage.relationshipToParent !== "subagent" ||
        childControls.thread.lineage.parentThreadId === null ||
        forkedFrom?.type !== "node"
      ) {
        return;
      }
      const taskRuns = delegatedTaskRuns(childControls, options.task.id);
      const initialLifecycle = decodeDelegatedTaskRow(options.task);
      const timedOut = initialLifecycle._tag === "StoppingForTimeout";
      const cancelled =
        "cancelledRunId" in initialLifecycle && initialLifecycle.cancelledRunId !== null;
      const initialPause =
        initialLifecycle._tag === "Paused"
          ? initialLifecycle.pause
          : "lastPause" in initialLifecycle
            ? initialLifecycle.lastPause
            : null;
      const settlingTimeout = timedOut || options.parentStoppingChild === true;
      let childRun = settlingTimeout
        ? options.resultRun
        : taskRuns.length === 0
          ? options.task.id === forkedFrom.nodeId
            ? options.resultRun
            : undefined
          : delegatedTaskResultRun(taskRuns);
      const isWaveSeat = options.task.completionWake === "wave_barrier";
      const usesBarrier = isWaveSeat || options.task.completionWake === "group_barrier";
      const rolledBackPause =
        usesBarrier &&
        childControls.runs.some(
          (run) => run.id === initialPause?.sourceRunId && run.status === "rolled_back",
        );
      if (initialLifecycle._tag === "Paused" && !rolledBackPause) {
        yield* handlePausedTask(options.task);
        return;
      }
      if (childRun === undefined) return;
      if (!settlingTimeout && childRun.status === "rolled_back" && usesBarrier) {
        childRun =
          delegatedTaskResultRun(taskRuns.filter((run) => run.status !== "rolled_back")) ??
          childRun;
      }
      const rolledBackBarrierMember = childRun.status === "rolled_back" && usesBarrier;
      let outcome = rolledBackBarrierMember ? ("interrupted" as const) : runOutcome(childRun);
      const childStatus = delegatedTaskTerminalStatus(outcome);
      if (childStatus === null) {
        if (childRun.delegatedTaskId === undefined || childRun.id !== options.syncRunId) return;
        yield* syncAppOwnedSubagentTask(
          childControls.thread.lineage.parentThreadId,
          options.task,
          childRun,
        );
        return;
      }
      // A follow-up ends with the work it awaits, as the original task does. A cancelled task
      // does not wait for the background work its cancel is stopping.
      if (
        !settlingTimeout &&
        delegatedTaskAwaitsWork(
          taskRuns,
          cancelled ? { subagents: childControls.subagents, providerThreads: [] } : childControls,
        )
      )
        return;
      if (
        !settlingTimeout &&
        (yield* childAwaitsRestartContinuation(
          taskRuns.length === 0 ? childControls.runs : taskRuns,
          childRun,
          options?.settledContinuationOf,
        ))
      ) {
        return;
      }

      if (!cancelled && !settlingTimeout && (yield* hasOutstandingDelegationBarrier(childThreadId)))
        return;

      // A run queued behind the report can end the task without saying anything.
      const reportFrom = { ...childRun, status: outcome };
      let reportRuns = delegatedTaskReportRuns(childControls, reportFrom);
      if (!reportRunsRead(childControls, reportFrom, reportRuns)) {
        reportRuns = delegatedTaskReportRuns(
          yield* readAllDelegatedChildControls(childThreadId),
          reportFrom,
        );
      }
      const resultRunIds = [childRun.id, ...reportRuns.map((run) => run.id)];
      const childResult = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems", "providerTurns", "attempts"],
        {
          messageRoles: ["assistant"],
          messageRunIds: resultRunIds,
          turnItemRunIds: resultRunIds,
          turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES, "run_interrupt_request"],
          providerTurnAttemptIds: [childRun, ...reportRuns].flatMap(
            (run) => run.activeAttemptId ?? [],
          ),
          attemptIds: childRun.activeAttemptId === null ? [] : [childRun.activeAttemptId],
        },
      );
      // A steered run's attempt can point at a provider turn that another attempt started.
      const attemptTurnId = childResult.attempts[0]?.providerTurnId;
      const steeredTurns =
        attemptTurnId == null ||
        childResult.providerTurns.some((turn) => turn.runAttemptId === childRun.activeAttemptId)
          ? []
          : (yield* projectionStore.getThreadRecords(childThreadId, ["providerTurns"], {
              providerTurnIds: [attemptTurnId],
            })).providerTurns;
      const childProjection = {
        ...childControls,
        runs: reportRuns,
        messages: childResult.messages,
        turnItems: childResult.turnItems,
        providerTurns: [...childResult.providerTurns, ...steeredTurns],
        attempts: childResult.attempts,
      };
      const parentThreadId = childControls.thread.lineage.parentThreadId;
      // The task's node and turn item share its id.
      const parentTask = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["subagents", "nodes", "turnItems"],
        {
          subagentIds: [options.task.id],
          nodeIds: [options.task.id],
          turnItemNodeIds: [options.task.id],
          turnItemTypes: ["subagent"],
        },
      );
      const task = parentTask.subagents.find(
        (candidate) =>
          candidate.id === options.task.id &&
          candidate.origin === "app_owned" &&
          candidate.childThreadId === childThreadId,
      );
      if (task === undefined || task.structuredResult !== undefined) return;
      const lifecycle = decodeDelegatedTaskRow(task);
      const timeoutClaimed =
        task.executionTimeoutMs !== undefined &&
        lifecycle._tag === "Active" &&
        (yield* taskTimeouts.isClaimed(task.id));
      const settlement = transitionDelegatedTask(
        lifecycle,
        {
          _tag: "ChildSettled",
          runId: childRun.id,
          outcome: childStatus,
          rolledBackBarrier: rolledBackBarrierMember,
        },
        {
          timeoutClaimed,
          parentStoppingChild: options.parentStoppingChild === true,
          pauseSourceRolledBack: rolledBackPause,
          childInterrupted: childResult.turnItems.some(
            (item) =>
              item.runId === childRun.id &&
              item.type === "run_interrupt_request" &&
              item.providerTurnId !== null,
          ),
        },
      );
      if (settlement._tag !== "Next" || settlement.next._tag !== "Settled") return;
      const terminalStatus = settlement.next.outcome;
      if (terminalStatus === "rolled_back") return;
      if (terminalStatus !== childStatus) outcome = terminalStatus;
      // Every result the child sent is among its own transfers, far fewer than the parent's.
      const childTransfers = yield* projectionStore.getThreadRecords(childThreadId, [
        "contextTransfers",
      ]);
      const existingResultTransfer = childTransfers.contextTransfers.find(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === childThreadId &&
          transfer.targetThreadId === parentThreadId &&
          (transfer.sourcePoint.runId === childRun.id ||
            (options.task.id === forkedFrom.nodeId && transfer.sourcePoint.runId === undefined)),
      );
      if (existingResultTransfer !== undefined) {
        return;
      }

      return {
        childControls,
        childThreadId,
        parentThreadId,
        taskRuns,
        timedOut,
        settlingTimeout,
        childRun,
        outcome,
        childStatus,
        rolledBackBarrierMember,
        childResult,
        childProjection,
        parentTask,
        task,
        lifecycle,
        timeoutClaimed,
        settlement,
        terminalStatus,
      };
    },
  );
  type SettledAppOwnedTask = NonNullable<
    Effect.Success<ReturnType<typeof settleAppOwnedSubagentTask>>
  >;

  /** A follow-up reopens a stopped cohort, so an older Stop on that run no longer speaks for it. */
  const parentCohortStopped = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    parentRunId: RunId | null,
  ) {
    if (parentRunId === null) return false;
    const cohort = (yield* projectionStore.getRun(parentThreadId, parentRunId))
      ?.delegatedCompletion;
    if (cohort !== undefined && cohort.disposition !== "open") return true;
    return (
      cohort?.reopenedAfterStop !== true &&
      (yield* projectionStore.hasRunInterruptRequest(parentThreadId, parentRunId))
    );
  });

  /**
   * A turn-limit or timeout stop pauses the task instead of delivering it. Returns true when the
   * task paused, or the pause was refused, so nothing is delivered.
   */
  const pauseAppOwnedSubagentTask = Effect.fn("Orchestrator.pauseAppOwnedSubagentTask")(function* (
    settled: SettledAppOwnedTask,
    now: DateTime.Utc,
  ) {
    const {
      childControls,
      childThreadId,
      parentThreadId,
      timedOut,
      settlingTimeout,
      childRun,
      outcome,
      childStatus,
      rolledBackBarrierMember,
      childResult,
      childProjection,
      task,
      lifecycle,
      timeoutClaimed,
    } = settled;
    const failure = latestRootProviderFailure(childRun, childResult.turnItems);
    const capped = failure?.class === "turn_limit_reached";
    const interruptedByStop = childResult.turnItems.some(
      (item) => item.runId === childRun.id && item.type === "run_interrupt_request",
    );
    const startupFailed =
      !interruptedByStop &&
      isUndeliveredCapContinuationFailure(
        { ...childRun, status: outcome },
        task,
        childResult.providerTurns,
      );
    const owningWaveStopping =
      task.waveId === undefined || eventSink.waves === undefined
        ? false
        : yield* eventSink.waves.find(parentThreadId, { waveId: task.waveId }).pipe(
            Effect.map((wave) => wave?.status === "stopping" || wave?.status === "settled"),
            Effect.orElseSucceed(() => false),
          );
    const previous =
      lifecycle._tag === "Paused"
        ? lifecycle.pause
        : "lastPause" in lifecycle
          ? lifecycle.lastPause
          : null;
    const remainingContinuations =
      previous?.remainingContinuations ?? MAX_DELEGATED_TASK_CONTINUATIONS;
    const hasOtherActiveChildRun = childControls.runs.some(
      (run) => run.id !== childRun.id && isActiveRun(run),
    );
    const timeoutSessionId =
      timedOut &&
      !owningWaveStopping &&
      !rolledBackBarrierMember &&
      lifecycle._tag === "StoppingForTimeout" &&
      lifecycle.delivery._tag !== "Disposed" &&
      remainingContinuations > 0 &&
      !hasOtherActiveChildRun
        ? yield* resolveResumablePauseSession({
            childThreadId,
            reason: "execution_timeout",
            source: childRun,
            providerThreads: childControls.providerThreads,
          })
        : null;
    const timeoutPause = timeoutSessionId !== null;
    const wouldPauseAtCap =
      !settlingTimeout &&
      !owningWaveStopping &&
      !rolledBackBarrierMember &&
      lifecycle._tag === "Active" &&
      (capped || startupFailed);
    // Stop disposes this task's delivery before it reaches the child. A pause here would wait on a
    // wake that nothing offers, so the child's own outcome settles the task instead.
    const parentStopped =
      wouldPauseAtCap &&
      (lifecycle.delivery._tag === "Disposed" ||
        (yield* parentCohortStopped(parentThreadId, task.runId)));
    const sessionId = timeoutPause
      ? timeoutSessionId
      : (providerTurnForRun(childProjection, childRun)?.nativeThreadRef?.nativeId ??
        providerThreadForRun(childControls, childRun)?.nativeThreadRef?.nativeId ??
        null);
    if (timeoutPause || (wouldPauseAtCap && !parentStopped)) {
      const evidence = failure?.turnLimit;
      const output =
        childResult.messages
          .filter((message) => message.runId === childRun.id)
          .map((message) => message.text.trim())
          .filter(Boolean)
          .join("\n") ||
        childResult.turnItems
          .flatMap((item) =>
            item.runId === childRun.id && item.type === "assistant_message" && item.text.trim()
              ? [item.text.trim()]
              : [],
          )
          .join("\n");
      const outputDigest = yield* Effect.promise(async () => {
        const digest = await globalThis.crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(output),
        );
        return new Uint8Array(digest).toHex();
      });
      const toolWork =
        !timeoutPause && capped && task.cappedOutputDigest !== undefined
          ? yield* projectionStore.getThreadRecords(childThreadId, ["turnItems"], {
              turnItemRunIds: [childRun.id],
              turnItemTypes: RUN_TOOL_ITEM_TYPES,
            })
          : undefined;
      const madeProgress =
        task.cappedOutputDigest === undefined ||
        (output !== "" && task.cappedOutputDigest !== outputDigest) ||
        toolWork?.turnItems.some(
          (item) =>
            item.status === "completed" && item.startedAt !== null && item.completedAt !== null,
        ) === true;
      const refund = startupFailed && previous !== null && !capped && !timeoutPause;
      const pause = {
        sourceRunId: childRun.id,
        reason: timeoutPause ? ("execution_timeout" as const) : ("turn_limit" as const),
        partialSummary: (output === "" ? previous?.partialSummary : output.slice(-8_000)) ?? null,
        ...(output === "" && previous?.partialSummary != null
          ? {
              ...(previous.partialSummaryTruncated === undefined
                ? {}
                : { partialSummaryTruncated: previous.partialSummaryTruncated }),
              partialSummarySourceRunId: previous.partialSummarySourceRunId ?? previous.sourceRunId,
            }
          : { partialSummaryTruncated: output.length > 8_000 }),
        requiredNativeSessionId: sessionId,
        canContinueInSession:
          sessionId !== null && (timeoutPause || evidence?.canContinueInSession === true),
        remainingContinuations,
        startedModes:
          childResult.attempts[0]?.startedModes ??
          childRun.turnLimitContinuationModes ??
          unrecordedContinuationModes,
        ...(!timeoutPause && evidence?.turnCount !== undefined
          ? { turnCount: evidence.turnCount }
          : {}),
        ...(!timeoutPause && evidence?.turnLimit !== undefined
          ? { turnLimit: evidence.turnLimit }
          : {}),
      };
      const decision = transitionDelegatedTask(
        lifecycle,
        refund
          ? { _tag: "ChildPaused", cause: "undelivered", occurrenceRunId: childRun.id }
          : { _tag: "ChildPaused", cause: pause.reason, pause },
        {
          waveClosed: owningWaveStopping,
          timeoutClaimed,
          childActive: hasOtherActiveChildRun,
          childInterrupted: interruptedByStop,
          sourceOutcome: childStatus,
          rolledBackBarrier: rolledBackBarrierMember,
          madeProgress,
        },
      );
      if (decision._tag !== "Next") return true;
      const paused = encodeDelegatedTaskLifecycle(decision.next, {
        ...task,
        ...(!timeoutPause && capped ? { cappedOutputDigest: outputDigest } : {}),
        updatedAt: now,
      });
      yield* writeSystemEvents([
        {
          type: "delegated_task.paused",
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          occurredAt: now,
          payload: paused,
        },
      ]);
      yield* handlePausedTask(paused, decision);
      return true;
    }
    return false;
  });

  /**
   * Deliver phase: records the task's result on the parent with its completion, wave and wake
   * group plans. Returns undefined while the child's workspace is still being finalized.
   */
  const deliverAppOwnedSubagentResult = Effect.fn("Orchestrator.deliverAppOwnedSubagentResult")(
    function* (settled: SettledAppOwnedTask, now: DateTime.Utc) {
      const {
        childControls,
        childThreadId,
        parentThreadId,
        taskRuns,
        childRun,
        outcome,
        childProjection,
        parentTask,
        task,
        settlement,
        terminalStatus,
      } = settled;
      const { cappedOutputDigest: _digest, ...taskWithoutDigest } = task;
      let workspace = childRun.workspace;
      if (
        workspace === undefined &&
        (childRun.workspacePreparation?.type === "worktree" ||
          childControls.runs.some((run) => run.workspacePreparation?.type === "worktree"))
      ) {
        const finalizer = yield* effectOutbox.get(`effect:run.finalize:${childRun.id}`);
        if (
          Option.isSome(finalizer) &&
          (finalizer.value.status === "pending" || finalizer.value.status === "running")
        )
          return;
        workspace = (yield* projectionStore.getRun(childThreadId, childRun.id))?.workspace;
        if (workspace === undefined) {
          workspace = {
            status: "unavailable",
            reason: Option.isNone(finalizer)
              ? "No workspace finalizer was scheduled for this run."
              : "Workspace finalization ended without a recorded artifact.",
          };
          yield* writeSystemEvents([
            {
              type: "run.workspace-artifact.updated",
              threadId: childThreadId,
              runId: childRun.id,
              occurredAt: now,
              payload: { runId: childRun.id, workspace },
            },
          ]);
        }
      }
      const result = subagentResultForRun(childProjection, { ...childRun, status: outcome });
      const structuredResult = delegatedStructuredResult(task.id, taskRuns);
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords(
        parentThreadId,
        task,
      );
      const parentNode = parentTask.nodes.find((candidate) => candidate.id === task.id);
      const parentTurnItem = parentTask.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
      );
      const updatedTask = encodeDelegatedTaskLifecycle(settlement.next, {
        ...taskWithoutDigest,
        ...(workspace === undefined ? {} : { workspace }),
        structuredResult,
        providerThreadId: childRun.providerThreadId,
        result: result.text,
        completedAt: now,
        updatedAt: now,
      });
      const completionPlan = settlement.intents.some(
        (intent) => intent._tag === "PlanCompletionDelivery",
      )
        ? yield* planDelegatedCompletionDelivery({
            parentProjection,
            parentRun,
            task,
            updatedTask,
            now,
          })
        : { task: updatedTask, parentRun: undefined, message: undefined, offer: false };
      const resultTransferId = yield* idAllocator.allocate.contextTransfer({
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        type: "subagent_result",
      });
      const resultTransfer: OrchestrationV2ContextTransfer = {
        id: resultTransferId,
        type: "subagent_result",
        sourceThreadId: childThreadId,
        targetThreadId: parentThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(childProjection, childRun),
          ...(result.turnItemId === null ? {} : { turnItemId: result.turnItemId }),
        },
        basePoint: null,
        sourceProviderInstanceId: childRun.providerInstanceId,
        targetProviderInstanceId:
          parentRun?.providerInstanceId ?? parentProjection.thread.providerInstanceId,
        targetRunId: parentRun?.id ?? null,
        status: "consumed",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };

      const completionEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
        {
          type: "subagent.updated",
          threadId: parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: now,
          payload: completionPlan.task,
        },
        ...delegatedCompletionPlanEvents(
          parentThreadId,
          completionPlan,
          parentProjection.thread.providerInstanceId,
          now,
        ),
        ...(parentNode === undefined
          ? []
          : [
              {
                type: "node.updated" as const,
                threadId: parentThreadId,
                ...(parentNode.runId === null ? {} : { runId: parentNode.runId }),
                nodeId: parentNode.id,
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentNode,
                  status: terminalStatus,
                  providerThreadId: childRun.providerThreadId,
                  completedAt: now,
                },
              },
            ]),
        ...(parentTurnItem === undefined
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                threadId: parentThreadId,
                ...(parentTurnItem.runId === null ? {} : { runId: parentTurnItem.runId }),
                ...(parentTurnItem.nodeId === null ? {} : { nodeId: parentTurnItem.nodeId }),
                driver: task.driver,
                occurredAt: now,
                payload: {
                  ...parentTurnItem,
                  status: terminalStatus,
                  result: result.text,
                  ...delegatedVerdict(structuredResult),
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          type: "context-transfer.created",
          threadId: parentThreadId,
          ...(parentRun === undefined ? {} : { runId: parentRun.id }),
          providerInstanceId: childRun.providerInstanceId,
          occurredAt: now,
          payload: resultTransfer,
        },
      ];
      const wavePlan =
        task.waveId === undefined || task.seatIndex === undefined
          ? undefined
          : yield* settleWaveMember({
              threadId: parentThreadId,
              waveId: task.waveId,
              seatIndex: task.seatIndex,
              status: terminalStatus,
              now,
              parentRun,
              updatedTask,
            });
      const groupEvents =
        task.wakeGroup === undefined || parentRun === undefined
          ? []
          : yield* planWakeGroupSettlement(
              parentThreadId,
              parentRun,
              task.wakeGroup,
              now,
              updatedTask,
            );
      yield* writeSystemEvents(
        [...completionEvents, ...(wavePlan?.events ?? []), ...groupEvents],
        wavePlan?.effects ?? [],
        { updateDelegatedCompletionOnly: true },
      );
      return { completionPlan, groupEvents, parentRun, wavePlan };
    },
  );

  /** Release phase: offers the parent its wakes and frees the child's finished sessions. */
  const releaseAppOwnedSubagentTask = Effect.fn("Orchestrator.releaseAppOwnedSubagentTask")(
    function* (
      settled: SettledAppOwnedTask,
      delivered: NonNullable<Effect.Success<ReturnType<typeof deliverAppOwnedSubagentResult>>>,
    ) {
      const { childThreadId, parentThreadId, childRun, task } = settled;
      const { completionPlan, groupEvents, parentRun, wavePlan } = delivered;
      if ((wavePlan?.offer === true || groupEvents.length > 0) && parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, parentRun.id);
      }
      yield* releaseFinishedDelegateSessions(childThreadId, childRun.id, task.id);

      if (completionPlan.offer && completionPlan.parentRun !== undefined) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, completionPlan.parentRun.id);
      }
    },
  );

  /**
   * Callers must hold the parent thread's dispatch lock: wake-policy updates the same
   * subagent row with full-row payloads, so unserialized writers clobber policy or terminal status.
   */
  const finalizeAppOwnedSubagentTask = Effect.fn("Orchestrator.finalizeAppOwnedSubagentTask")(
    function* (
      childControls: DelegatedChildControls,
      options: Parameters<typeof settleAppOwnedSubagentTask>[1],
    ) {
      const settled = yield* settleAppOwnedSubagentTask(childControls, options);
      if (settled === undefined) return;
      const now = yield* DateTime.now;
      if (yield* pauseAppOwnedSubagentTask(settled, now)) return;
      const delivered = yield* deliverAppOwnedSubagentResult(settled, now);
      if (delivered === undefined) return;
      yield* releaseAppOwnedSubagentTask(settled, delivered);
    },
  );

  return {
    readDelegatedChildControls,
    offerPausedTaskWake,
    finalizeAppOwnedSubagentTask,
  };
};

import {
  CommandId,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { isActiveRun } from "../CommandPolicy.ts";
import { cohortWasStopped, runOutcome } from "../RestartBackgroundNote.ts";
import {
  PARENT_STOP_TIMEOUT_INTERRUPT_REASON,
  timeoutStopCommandId,
  type TaskTimeoutAttempt,
} from "../TaskTimeouts.ts";
import { delegatedTaskProgress } from "@hobotnica/provider-core/server/subagentProjection";
import { OrchestratorProjectionError, reject } from "./errors.ts";
import {
  decodeDelegatedTaskRow,
  lifecycleHasSettledResult,
  transitionDelegatedTask,
} from "./delegatedTaskReducer.ts";
import {
  delegatedChildStopCommandId,
  delegatedTaskTerminalStatus,
  hasLiveRun,
  providerTurnForRun,
} from "./helpers.ts";
import type { OrchestratorServices, ReceiptDispatch } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { CompletionDelivery } from "./completionDelivery.ts";
import type { QueuedRuns } from "./queuedRuns.ts";
import type { RunControl } from "./runControl.ts";
import type { MessageDispatch } from "./messageDispatch.ts";
import type { ThreadCommands } from "./threadCommands.ts";
import { makeDelegatedTaskDispatch } from "./delegatedTaskDispatch.ts";
import { makeDelegatedTaskFinalization } from "./delegatedTaskFinalization.ts";
import { makeRemoteDelegatedTasks } from "./remoteDelegatedTasks.ts";
import { makeWaveCommands } from "./waveCommands.ts";

type DelegatedTasksDeps = OrchestratorServices &
  ReceiptDispatch &
  OrchestratorCore &
  CompletionDelivery &
  QueuedRuns &
  RunControl &
  MessageDispatch &
  ThreadCommands;

/** Delegated tasks, waves, remote children and app-owned subagent finalization. */
export const makeDelegatedTasks = (ctx: DelegatedTasksDeps) => {
  const {
    childAwaitsRestartContinuation,
    commandReceipts,
    dispatchWithReceipt,
    effectOutbox,
    emit,
    eventSink,
    nextTurnItemOrdinal,
    planDelegatedCompletionDelivery,
    projectionStore,
    taskTimeouts,
    threadDispatch,
    settleDelegatedCompletionTasks,
    wakeGroupUpdate,
  } = ctx;
  const {
    dispatchDelegatedTaskRequest,
    dispatchDelegatedTaskResume,
    resolveResumablePauseSession,
  } = makeDelegatedTaskDispatch(ctx);
  const { dispatchWaveRequest, dispatchWaveSeat, cancelQueuedWaveSeats } = makeWaveCommands(
    ctx,
    dispatchDelegatedTaskRequest,
  );
  const { dispatchRemoteDelegatedTaskComplete, dispatchRemoteDelegatedTaskStop } =
    makeRemoteDelegatedTasks(ctx);
  const { readDelegatedChildControls, offerPausedTaskWake, finalizeAppOwnedSubagentTask } =
    makeDelegatedTaskFinalization(ctx, resolveResumablePauseSession);

  // Callers hold both the parent and child dispatch locks.
  const parentStopIsStoppingChild = Effect.fn("Orchestrator.parentStopIsStoppingChild")(function* (
    task: OrchestrationV2Subagent,
    childRunId: RunId,
    timeout: TaskTimeoutAttempt | undefined,
  ) {
    if (task.runId === null || task.childThreadId === null) return false;
    const childThreadId = task.childThreadId;
    const owner = yield* projectionStore.getRun(task.threadId, task.runId);
    if (owner === undefined || !cohortWasStopped(owner)) return false;
    const stopReachedChild = Effect.fn("Orchestrator.delegatedStopReachedChild")(function* (
      commandId: CommandId,
      reason?: string,
    ) {
      const receipt = yield* commandReceipts.getByCommandId(commandId);
      if (
        Option.isNone(receipt) ||
        receipt.value.status !== "accepted" ||
        receipt.value.threadId !== childThreadId ||
        receipt.value.commandType !== "thread.stop"
      )
        return false;
      const interrupt = yield* eventSink.readByCommandId({ commandId }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "turn-item.updated" &&
            event.threadId === childThreadId &&
            event.payload.type === "run_interrupt_request" &&
            event.payload.runId === childRunId &&
            (reason === undefined || event.payload.message === reason),
        ),
        Stream.runHead,
      );
      return Option.isSome(interrupt);
    });
    const stops = yield* effectOutbox.listDelegatedStopCommands(
      task.threadId,
      task.runId,
      task.waveId,
    );
    if (stops.some(({ unsettled }) => unsettled)) return true;
    // The timeout Stop may have carried out the parent's intent before its worker ran.
    if (
      timeout?.child_run_id === childRunId &&
      (yield* stopReachedChild(timeoutStopCommandId(timeout), PARENT_STOP_TIMEOUT_INTERRUPT_REASON))
    )
      return true;
    for (const { commandId } of stops) {
      if (yield* stopReachedChild(delegatedChildStopCommandId(commandId, childThreadId)))
        return true;
    }
    return false;
  });

  // After blocking waits time out, enable later completions to wake the parent.
  // Hold the parent dispatch lock shared with finalization to serialize full-row writes.
  const dispatchDelegatedTaskWakePolicy = Effect.fn(
    "orchestrationV2.dispatch.delegatedTaskWakePolicy",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.wake-policy" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["subagents", "runs", "messages", "providerTurns"],
        {
          omitSettledSubagents: { except: [command.taskId] },
        },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.parentThreadId,
              cause,
            }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* reject(
        command,
        "not_found",
        `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      );
    }
    if (task.completionWake === "group_barrier") return;
    if (task.completionWake === "wave_barrier") {
      return yield* reject(
        command,
        "invalid",
        `Delegated task ${command.taskId} uses the wave barrier.`,
      );
    }
    const lifecycle = decodeDelegatedTaskRow(task);
    const { observedPauseRunId: previousObservation, ...taskWithoutObservation } = task;
    const observation =
      command.observedPauseRunId === undefined
        ? undefined
        : transitionDelegatedTask(
            lifecycle,
            {
              _tag: "PauseObservation",
              occurrenceRunId: command.observedPauseRunId,
              release: command.releasePauseObservation === true,
            },
            { observedPauseRunId: previousObservation },
          );
    const observationUpdate =
      observation?._tag === "Next"
        ? observation.intents.find((intent) => intent._tag === "UpdatePauseObservation")
        : undefined;
    const observedPauseRunId =
      observationUpdate === undefined ? previousObservation : observationUpdate.observedPauseRunId;
    if (
      task.completionWake === command.completionWake &&
      previousObservation === observedPauseRunId
    )
      return;
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const updatedTask: OrchestrationV2Subagent = {
      ...taskWithoutObservation,
      completionWake: command.completionWake,
      ...(observedPauseRunId === undefined ? {} : { observedPauseRunId }),
      updatedAt: now,
    };
    // Finalization already offered for ended parent runs; another offer would duplicate the wake.
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const completionPlan =
      command.completionWake === "always" &&
      lifecycleHasSettledResult(lifecycle) &&
      parentRun !== undefined &&
      hasLiveRun({ runs: [parentRun] })
        ? yield* planDelegatedCompletionDelivery({
            parentProjection,
            parentRun,
            task: updatedTask,
            updatedTask,
            now,
          })
        : undefined;
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: completionPlan?.task ?? updatedTask,
    });
    if (completionPlan === undefined) {
      return;
    }
    if (completionPlan.parentRun !== undefined) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.parentThreadId,
        runId: completionPlan.parentRun.id,
        ...(completionPlan.parentRun.rootNodeId === null
          ? {}
          : { nodeId: completionPlan.parentRun.rootNodeId }),
        providerInstanceId: completionPlan.parentRun.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.parentRun,
      });
    }
    if (completionPlan.message !== undefined) {
      yield* emitEvent({
        type: "message.updated",
        threadId: command.parentThreadId,
        ...(completionPlan.message.runId === null ? {} : { runId: completionPlan.message.runId }),
        ...(completionPlan.message.nodeId === null
          ? {}
          : { nodeId: completionPlan.message.nodeId }),
        providerInstanceId:
          completionPlan.parentRun?.providerInstanceId ??
          parentProjection.thread.providerInstanceId,
        occurredAt: now,
        payload: completionPlan.message,
      });
    }
    return completionPlan.parentRun?.id;
  });

  const dispatchSecretRequestRecord = Effect.fn("orchestrationV2.dispatch.secretRequestRecord")(
    function* (
      command: Extract<OrchestrationV2InternalCommand, { readonly type: "secret_request.record" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* projectionStore
        .getRunCardRecords(command.threadId, command.runId, command.nodeId, "secret_request")
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const run = projection.runs.find((candidate) => candidate.id === command.runId);
      if (run === undefined) {
        return yield* reject(command, "not_found", `Run ${command.runId} was not found.`);
      }
      const existing = projection.turnItems.find((item) => item.id === command.turnItemId);
      if (existing !== undefined && existing.type !== "secret_request") {
        return yield* reject(command, "invalid", "The turn item is not a secret request.");
      }
      if (existing !== undefined && existing.runId !== command.runId) {
        return yield* reject(command, "invalid", "The secret request belongs to another run.");
      }
      if (existing !== undefined && existing.secretStatus !== "pending") return;
      const pending = command.secretStatus === "pending";
      if (command.secretStatus === "cancelled") {
        if (existing === undefined) return;
      } else if (
        run.rootNodeId !== command.nodeId ||
        (existing !== undefined && existing.nodeId !== command.nodeId)
      ) {
        return yield* reject(
          command,
          "invalid",
          `Node ${command.nodeId} is not the root of run ${command.runId} that owns the secret request.`,
        );
      } else if (
        !isActiveRun(run) ||
        projection.thread.archivedAt != null ||
        projection.thread.deletedAt != null ||
        projection.thread.settledOverride === "settled"
      ) {
        return yield* reject(
          command,
          "invalid",
          "The run that asked for the secret is no longer active.",
        );
      }
      const generation = existing?.answerGeneration;
      if (pending && command.answerGeneration === undefined && existing !== undefined) return;
      if (
        (pending &&
          command.answerGeneration !== undefined &&
          (existing?.fields === undefined || command.answerGeneration !== (generation ?? 0) + 1)) ||
        (command.secretStatus === "saved" &&
          (existing === undefined || command.answerGeneration !== generation))
      ) {
        return yield* reject(
          command,
          "conflict",
          "The secret answer generation is no longer current.",
        );
      }
      const answerGeneration = pending ? command.answerGeneration : generation;
      const nodeId = existing?.nodeId ?? command.nodeId;
      const { label, reason, url, placeholder, delivery, referenceDelivery, fields } =
        existing ?? command;
      const now = yield* DateTime.now;
      const turnItem: OrchestrationV2TurnItem = {
        id: command.turnItemId,
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        // An update keeps where the card was asked, even after a restart.
        ...(existing === undefined
          ? {
              providerThreadId: run.providerThreadId,
              providerTurnId: providerTurnForRun(projection, run)?.id ?? null,
            }
          : {
              providerThreadId: existing.providerThreadId,
              providerTurnId: existing.providerTurnId,
            }),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: existing?.ordinal ?? (yield* nextTurnItemOrdinal(projection)),
        status: pending ? "waiting" : command.secretStatus === "saved" ? "completed" : "cancelled",
        title: label,
        startedAt: existing?.startedAt ?? now,
        completedAt: pending ? null : now,
        updatedAt: now,
        type: "secret_request",
        label,
        reason,
        ...(url === undefined ? {} : { url }),
        ...(placeholder === undefined ? {} : { placeholder }),
        ...(delivery === undefined ? {} : { delivery }),
        ...(referenceDelivery === undefined ? {} : { referenceDelivery }),
        ...(fields === undefined ? {} : { fields }),
        secretStatus: command.secretStatus,
        ...(answerGeneration === undefined ? {} : { answerGeneration }),
      };
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: command.runId,
        nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: turnItem,
      });
    },
  );

  // A waiting run has ended its turn, so its task waits only on the work it left.
  const progressAfterTurn = (child: Parameters<typeof delegatedTaskProgress>[0]) =>
    delegatedTaskProgress({
      ...child,
      runs: child.runs.map((run) =>
        run.status === "waiting" ? { ...run, status: "completed" as const } : run,
      ),
    });

  const finalizeAppOwnedSubagent = Effect.fn("Orchestrator.finalizeAppOwnedSubagent")(function* (
    childThreadId: ThreadId,
    options?: {
      readonly settledContinuationOf?: RunId;
      readonly syncRunId?: RunId;
      readonly parentStoppedTimeout?: TaskTimeoutAttempt;
    },
  ) {
    const child = yield* projectionStore.getThreadRecords(childThreadId, ["contextTransfers"]);
    const parentThreadId = child.thread.lineage.parentThreadId;
    const forkedFrom = child.thread.forkedFrom;
    if (
      child.thread.lineage.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      forkedFrom?.type !== "node"
    )
      return;
    // Each task of this child names it, so the parent's other tasks stay unread.
    const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
      subagentChildThreadIds: [childThreadId],
    });
    const resultSent = child.contextTransfers.some(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === childThreadId &&
        transfer.targetThreadId === parentThreadId,
    );
    const openTasks = parent.subagents.flatMap((task) => {
      if (
        task.origin !== "app_owned" ||
        task.childThreadId !== childThreadId ||
        task.structuredResult !== undefined ||
        (task.result !== null && resultSent)
      )
        return [];
      const lifecycle = decodeDelegatedTaskRow(task);
      if (
        lifecycle._tag === "Settled" &&
        lifecycle.outcome === "cancelled" &&
        lifecycle.delivery._tag === "Disposed"
      )
        return [];
      return [{ task, lifecycle }];
    });
    const { controls: childControls, progress } = yield* readDelegatedChildControls(
      childThreadId,
      openTasks.map(({ task }) => task.id),
    );
    const cancelAwaitsWork = progress.state === "working" && !progress.onlyAwaitsUserRun;
    for (const { task, lifecycle } of openTasks) {
      const timeout =
        (lifecycle._tag === "Active" || lifecycle._tag === "StoppingForTimeout") &&
        lifecycle.delivery._tag === "Disposed" &&
        task.executionTimeoutMs !== undefined
          ? yield* taskTimeouts.getClaim(task.id)
          : undefined;
      const timeoutRunId =
        lifecycle._tag === "StoppingForTimeout" ? lifecycle.cancelledRunId : timeout?.child_run_id;
      const parentStoppingChild =
        timeoutRunId !== undefined &&
        lifecycle.delivery._tag === "Disposed" &&
        ((options?.parentStoppedTimeout?.task_id === task.id &&
          options.parentStoppedTimeout.child_run_id === timeoutRunId) ||
          (yield* threadDispatch.withLock(
            childThreadId,
            parentStopIsStoppingChild(task, timeoutRunId, timeout),
          )));
      if (
        timeoutRunId !== undefined &&
        (lifecycle._tag === "StoppingForTimeout" || parentStoppingChild)
      ) {
        const resultRun =
          childControls.runs.find((run) => run.id === timeoutRunId) ??
          (yield* projectionStore.getRun(childThreadId, timeoutRunId));
        if (
          resultRun !== undefined &&
          delegatedTaskTerminalStatus(runOutcome(resultRun)) !== null
        ) {
          yield* finalizeAppOwnedSubagentTask(childControls, {
            ...options,
            task,
            resultRun,
            parentStoppingChild,
          });
        }
        continue;
      }
      const rolledBack =
        task.id === forkedFrom.nodeId &&
        (task.completionWake === "wave_barrier" || task.completionWake === "group_barrier") &&
        progress.resultRun === undefined
          ? childControls.runs.find(
              (run) =>
                run.status === "rolled_back" &&
                (run.ordinal === 1 || run.delegatedTaskId === task.id),
            )
          : undefined;
      const taskProgress =
        rolledBack === undefined
          ? progress
          : delegatedTaskProgress({
              ...childControls,
              runs: childControls.runs.map((run) =>
                run.id === rolledBack.id ? { ...run, status: "interrupted" } : run,
              ),
            });
      // A cancelled task does not wait for the work its cancel is stopping.
      const cancelled = "cancelledRunId" in lifecycle && lifecycle.cancelledRunId !== null;
      if (
        task.id === forkedFrom.nodeId &&
        (cancelled
          ? taskProgress.state === "working" && !taskProgress.onlyAwaitsUserRun
          : lifecycle._tag !== "Paused" && taskProgress.state !== "result_available")
      )
        continue;
      const taskResultRun = rolledBack ?? progress.resultRun;
      yield* finalizeAppOwnedSubagentTask(childControls, {
        ...options,
        task,
        ...(taskResultRun === undefined ? {} : { resultRun: taskResultRun }),
      });
    }

    // Only the run a cancelled task settled from ends with it. The row read above has no
    // such run yet when this call settled the task, from the same result run.
    const { resultRun } = progress;
    const resultTaskId = resultRun?.delegatedTaskId ?? forkedFrom.nodeId;
    const resultTask = parent.subagents.find((task) => task.id === resultTaskId);
    const taskCancelled =
      resultTask?.cancelledRunId !== undefined && resultTask.cancelledRunId === resultRun?.id;
    if (
      resultRun === undefined ||
      (taskCancelled ? cancelAwaitsWork : progress.state !== "result_available")
    )
      return;
    const status = delegatedTaskTerminalStatus(runOutcome(resultRun));
    if (status !== "interrupted" && status !== "cancelled" && !taskCancelled) return;
    if (
      yield* childAwaitsRestartContinuation(
        childControls.runs,
        resultRun,
        options?.settledContinuationOf,
      )
    )
      return;
    // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
    const { runtimeRequests } = yield* projectionStore.getThreadRecords(childThreadId, [
      "runtimeRequests",
    ]);
    const pendingQuestions = runtimeRequests.filter(
      (request) =>
        request.status === "pending" &&
        request.kind === "user_input" &&
        request.responseCapability.type === "message",
    );
    if (pendingQuestions.length === 0) return;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"]);
    const resultRunIds = new Set<RunId>();
    let run: OrchestrationV2Run | undefined = resultRun;
    while (run !== undefined && !resultRunIds.has(run.id)) {
      resultRunIds.add(run.id);
      const previousRunId: RunId | undefined = run.restartContinuationOfRunId;
      run =
        previousRunId === undefined
          ? undefined
          : (childControls.runs.find((candidate) => candidate.id === previousRunId) ??
            (yield* projectionStore.getRun(childThreadId, previousRunId)));
    }
    for (const request of pendingQuestions) {
      if (
        nodes.some(
          (node) =>
            node.id === request.nodeId && node.runId !== null && resultRunIds.has(node.runId),
        )
      ) {
        yield* dispatchWithReceipt({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`command:system:delegated-task-question:${request.id}`),
          threadId: childThreadId,
          requestId: request.id,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to dismiss task question", {
              requestId: request.id,
              cause,
            }),
          ),
        );
      }
    }
  });

  const finalizeDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.finalizeDelegatedCompletionDelivery",
  )(function* (threadId: ThreadId, runId: RunId) {
    // Ordinary turns do not own a delegated delivery. Read just their input
    // before loading the cohort state needed to settle an actual delivery.
    const message = yield* projectionStore.getRunMessage(threadId, runId);
    if (message?.delegatedCompletion === undefined) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "subagents"],
      {
        runIds: [runId, message.delegatedCompletion.parentRunId],
        messageIds: [message.id],
        subagentRunIds: [message.delegatedCompletion.parentRunId],
      },
    );
    const deliveryRun = projection.runs.find((candidate) => candidate.id === runId);
    const deliveryMessage =
      deliveryRun === undefined
        ? undefined
        : projection.messages.find((candidate) => candidate.id === deliveryRun.userMessageId);
    const messageOwnership = deliveryMessage?.delegatedCompletion;
    if (deliveryRun === undefined || messageOwnership === undefined) {
      return;
    }
    const parentRun = projection.runs.find(
      (candidate) => candidate.id === messageOwnership.parentRunId,
    );
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined ||
      delivery.messageId !== deliveryRun.userMessageId ||
      delivery.generation !== messageOwnership.generation
    ) {
      return;
    }

    const now = yield* DateTime.now;
    const nextTaskStates = new Map<
      OrchestrationV2Subagent["id"],
      OrchestrationV2Subagent["completionDelivery"]
    >();
    for (const task of projection.subagents) {
      if (
        task.origin !== "app_owned" ||
        task.runId !== parentRun.id ||
        !delivery.taskIds.includes(task.id) ||
        task.completionDelivery?.state !== "claimed"
      ) {
        continue;
      }
      nextTaskStates.set(task.id, {
        state: deliveryRun.status === "cancelled" ? "pending" : "delivered",
        observedByRunId: null,
      });
    }
    const notice = delivery.waveNotice;
    yield* settleDelegatedCompletionTasks({
      projection,
      parentRun,
      cohort: { ...cohort, delivery: null },
      nextTaskStates,
      now,
      leadingEvents:
        notice?.wakeGroup === undefined
          ? []
          : [
              wakeGroupUpdate(
                threadId,
                parentRun.id,
                notice.wakeGroup,
                deliveryRun.status === "cancelled" ? "disposed" : "settled_delivered",
                now,
              ),
            ],
    });
  });

  return {
    dispatchDelegatedTaskRequest,
    dispatchDelegatedTaskResume,
    dispatchWaveRequest,
    dispatchWaveSeat,
    cancelQueuedWaveSeats,
    dispatchRemoteDelegatedTaskComplete,
    dispatchRemoteDelegatedTaskStop,
    dispatchDelegatedTaskWakePolicy,
    dispatchSecretRequestRecord,
    offerPausedTaskWake,
    parentStopIsStoppingChild,
    progressAfterTurn,
    finalizeAppOwnedSubagent,
    finalizeDelegatedCompletionDelivery,
  };
};

export type DelegatedTasks = ReturnType<typeof makeDelegatedTasks>;

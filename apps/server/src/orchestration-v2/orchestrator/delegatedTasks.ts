import { MAX_WAKE_GROUP_MEMBERS, wakeGroupAdmissionError } from "../WakeGroups.ts";
import { delegatedAdmissionLimit, resolvedWorkspaceAccess } from "../DelegatedAdmission.ts";
import * as Cause from "effect/Cause";
import { latestRootProviderFailure } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  CommandId,
  MessageId,
  type NodeId,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  isRuntimeModeAbove,
  resolveProjectProviderInstanceEnabled,
  RunId,
  ThreadId,
  MAX_WAVE_SEATS,
  MAX_WAVE_TOTAL_BRIEF_BYTES,
  waveBriefBytes,
} from "@hobotnica/contracts";
import { delegatedStructuredResult, delegatedVerdict } from "../runOutput.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { capSubagentForStorage, capTurnItemForStorage } from "../storageCaps.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import { pinDelegatedFork } from "../ContextHandoffService.ts";
import {
  cohortWasStopped,
  cancelledBeforeStart,
  delegatedTaskAwaitsWork,
  isUndeliveredCapContinuationFailure,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../RestartBackgroundNote.ts";
import {
  PARENT_STOP_TIMEOUT_INTERRUPT_REASON,
  timeoutStopCommandId,
  type TaskTimeoutAttempt,
} from "../TaskTimeouts.ts";
import * as WaveCoordinator from "../WaveCoordinator.ts";
import { RUN_TOOL_ITEM_TYPES } from "../RunLedger.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import {
  DispatchModeLimit,
  checkDelegatedStopModes,
  exceededDispatchModeLimit,
  unrecordedContinuationModes,
} from "../DispatchModeLimit.ts";
import {
  makeSubagentChildThread,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  subagentThreadTitle,
} from "@hobotnica/provider-core/server/subagentProjection";
import {
  OrchestratorProjectionError,
  OrchestratorDispatchError,
  OrchestratorProviderAdapterError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorV2Error,
  type DispatchRejectionReason,
  reject,
} from "./errors.ts";
import {
  decodeDelegatedTaskRow,
  lifecycleHasSettledResult,
  encodeDelegatedTaskLifecycle,
  MAX_DELEGATED_TASK_CONTINUATIONS,
  transitionDelegatedTask,
} from "./delegatedTaskReducer.ts";
import {
  DELEGATED_CHILD_RUN_WINDOW,
  type DelegatedChildControls,
  type OrchestratorDispatchCommand,
  contextSourcePointForRun,
  delegatedChildStopCommandId,
  delegatedTaskTerminalStatus,
  delegatedTasksStopEffect,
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
import type { ThreadCommands } from "./threadCommands.ts";

type DelegatedTasksDeps = OrchestratorServices &
  ReceiptDispatch &
  OrchestratorCore &
  CompletionDelivery &
  QueuedRuns &
  RunControl &
  MessageDispatch &
  ThreadCommands;

const WAVE_LAUNCH_EXHAUSTED = "Every launch attempt failed. The server log has the cause.";
const isDispatchError = Schema.is(OrchestratorDispatchError);
const isProviderAdapterError = Schema.is(OrchestratorProviderAdapterError);

/** Only text written for callers: an infrastructure cause can hold SQL, paths or credentials. */
const waveLaunchFailureReason = (error: unknown) => {
  if (isDispatchError(error) && error.reason !== undefined && typeof error.cause === "string")
    return error.cause;
  return isProviderAdapterError(error)
    ? `Provider ${error.providerInstanceId} is unavailable.`
    : WAVE_LAUNCH_EXHAUSTED;
};

const AUTO_CONTINUATION_PROMPT =
  "You reached the request limit for one turn. Finish the remaining work with as few tool calls as you can, then reply with your final report. If you cannot finish, report what is done and what remains.";

const autoResumeCommandId = (taskId: NodeId, sourceRunId: RunId) =>
  CommandId.make(`command:system:delegated-task-resume:${taskId}:${sourceRunId}`);

/** Delegated tasks, waves, remote children and app-owned subagent finalization. */
export const makeDelegatedTasks = (ctx: DelegatedTasksDeps) => {
  const {
    advanceDelegatedCompletionDelivery,
    backgroundSubagentOutlivesRun,
    childAwaitsRestartContinuation,
    commandReceipts,
    delegatedCompletionPlanEvents,
    dispatchMessage,
    dispatchWithReceipt,
    dispatchWithReceiptEffect,
    effectOutbox,
    emit,
    emitQueuedRunCancellation,
    eventSink,
    getProjectionWithPendingEvents,
    hasOutstandingDelegationBarrier,
    idAllocator,
    loadProjectionForCommand,
    mapDispatchError,
    nextTurnItemOrdinal,
    offerDelegatedCompletionDelivery,
    pauseWakeId,
    pauseWakeReplacementId,
    pauseWakeIsCurrent,
    planDelegatedCompletionDelivery,
    planWakeGroupSettlement,
    projectionStore,
    providerAdapters,
    providerSessions,
    readDelegatedCompletionPlanRecords,
    refuseAboveDispatchModeLimit,
    resumeDelegatedTaskUnderParentLock,
    serverSettings,
    settleWaveMember,
    stopReachedRun,
    subagentCount,
    taskTimeouts,
    threadDispatch,
    settleDelegatedCompletionTasks,
    unreadResultRunIds,
    wakeGroupUpdate,
    wakeGroups,
    writeSystemEvents,
  } = ctx;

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

  const dispatchDelegatedTaskRequest = Effect.fn("orchestrationV2.dispatch.delegatedTaskRequest")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
      wave?: {
        readonly waveId: string;
        readonly rosterName?: string;
        readonly seatIndex: number;
        readonly contextForkPin?: NonNullable<
          Extract<OrchestrationV2DomainEvent, { type: "wave.created" }>["payload"]["contextForkPin"]
        > | null;
      },
    ) {
      if (command.completionWake === "group_barrier" && command.wakeGroup === undefined) {
        return yield* reject(command, "invalid", "Group barrier requires a wake group.");
      }
      if (command.wakeGroup !== undefined) {
        const group = yield* wakeGroups
          .get(command.parentThreadId, command.parentRunId, command.wakeGroup)
          .pipe(mapDispatchError(command));
        if (
          group !== undefined &&
          (group.state !== "open" || group.member_count >= MAX_WAKE_GROUP_MEMBERS)
        ) {
          return yield* reject(command, "invalid", wakeGroupAdmissionError);
        }
      }

      const parentProjection = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, command.parentRunId, command.parentNodeId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const parentRun = parentProjection.runs.find(
        (candidate) => candidate.id === command.parentRunId,
      );
      if (
        parentRun === undefined ||
        parentProjection.thread.deletedAt !== null ||
        parentProjection.thread.archivedAt !== null ||
        (wave === undefined &&
          !(isActiveRun(parentRun) || (yield* backgroundSubagentOutlivesRun(parentRun))))
      ) {
        return yield* reject(
          command,
          "invalid",
          `Parent run ${command.parentRunId} is not active.`,
        );
      }
      if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
        return yield* reject(command, "invalid", `Parent run ${command.parentRunId} is stopping.`);
      }
      const parentNode = parentProjection.nodes.find(
        (candidate) => candidate.id === command.parentNodeId,
      );
      if (
        parentNode === undefined ||
        parentNode.runId !== parentRun.id ||
        parentRun.rootNodeId === null
      ) {
        return yield* reject(
          command,
          "invalid",
          `Parent node ${command.parentNodeId} is not part of active run ${parentRun.id}.`,
        );
      }

      const contextForkPin =
        wave !== undefined || command.forkLatestStable !== true
          ? wave?.contextForkPin
          : yield* pinDelegatedFork(
              projectionStore,
              command.parentThreadId,
              parentRun.ordinal,
            ).pipe(mapDispatchError(command));
      const contextForkSource =
        contextForkPin == null
          ? contextForkPin
          : { threadId: contextForkPin.threadId, runId: contextForkPin.runId };

      const targetAdapter = yield* providerAdapters.get(command.modelSelection.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProviderAdapterError({
              commandId: command.commandId,
              providerInstanceId: command.modelSelection.instanceId,
              cause,
            }),
        ),
      );

      const now = command.createdAt ?? (yield* DateTime.now);
      const taskNodeId = idAllocator.derive.delegatedTaskNode({
        commandId: command.commandId,
      });
      const childThreadId = idAllocator.derive.delegatedTaskThread({
        commandId: command.commandId,
      });
      const workspaceId =
        command.workspaceReservationDirectory === undefined
          ? undefined
          : new Uint8Array(
              yield* Effect.promise(() =>
                globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(childThreadId)),
              ),
            )
              .toHex()
              .slice(0, 16);
      const workspaceStrategy =
        command.workspaceStrategy?.type === "worktree" &&
        command.workspaceReservationDirectory !== undefined
          ? {
              ...command.workspaceStrategy,
              reservationPath: `${command.workspaceReservationDirectory}/child-${workspaceId}`,
              branch:
                command.workspaceStrategy.branch ??
                `hbt/child/${
                  (command.title ?? command.task)
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/gu, "-")
                    .slice(0, 32)
                    .replace(/^-|-$/gu, "") || "task"
                }-${workspaceId}`,
            }
          : command.workspaceStrategy;
      const childMessageId = idAllocator.derive.delegatedTaskMessage({
        commandId: command.commandId,
      });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const taskTitle = subagentThreadTitle({
        parentTitle: parentProjection.thread.title,
        prompt: command.task,
        ...(command.title === undefined ? {} : { title: command.title }),
        ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
      });
      const workspaceAccess = resolvedWorkspaceAccess(command.workspaceAccess, targetAdapter);
      const childThread: OrchestrationV2AppThread = {
        ...makeSubagentChildThread({
          parentThread: parentProjection.thread,
          childThreadId,
          parentNodeId: taskNodeId,
          activeProviderThreadId: null,
          providerInstanceId: command.modelSelection.instanceId,
          modelSelection: command.modelSelection,
          title: taskTitle,
          now,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
        }),
        ...(contextForkSource === undefined ? {} : { contextForkSource }),
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        ...(command.workspaceStrategy === undefined ? {} : { branch: null, worktreePath: null }),
        delegatedAdmissionLimit: delegatedAdmissionLimit(targetAdapter),
        ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
      };
      const task: OrchestrationV2Subagent = {
        ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        origin: "app_owned",
        createdBy: command.createdBy,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: command.task,
        title: command.title ?? null,
        model: command.modelSelection.model,
        modelSelection: command.modelSelection,
        ...(command.maxAutoContinuations === undefined || command.maxAutoContinuations === 0
          ? {}
          : { remainingAutoContinuations: command.maxAutoContinuations }),
        ...(command.executionTimeoutMs === undefined
          ? {}
          : { executionTimeoutMs: command.executionTimeoutMs }),
        ...(command.wakeGroup === undefined ? {} : { wakeGroup: command.wakeGroup }),
        ...(wave === undefined
          ? command.wakeGroup !== undefined
            ? { completionWake: "group_barrier" }
            : command.completionWake === undefined
              ? {}
              : { completionWake: command.completionWake }
          : { completionWake: "wave_barrier", ...wave }),
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const taskNode: OrchestrationV2ExecutionNode = {
        id: taskNodeId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        parentNodeId: command.parentNodeId,
        rootNodeId: parentRun.rootNodeId,
        kind: "subagent",
        status: "running",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const parentProviderTurn = providerTurnForRun(parentProjection, parentRun);
      const taskTurnItem: OrchestrationV2TurnItem = {
        id: taskTurnItemId,
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        providerThreadId: parentRun.providerThreadId,
        providerTurnId: parentProviderTurn?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parentProjection),
        status: "running",
        title: command.title ?? taskTitle,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskNodeId,
        origin: "app_owned",
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        childThreadId,
        prompt: command.task,
        result: null,
      };
      const emitEvent = emit(events, command);

      yield* emitEvent({
        type: "thread.created",
        threadId: childThreadId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        ...(contextForkPin == null ? {} : { forkSourceRunIds: contextForkPin.runIds }),
        payload: childThread,
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: taskNode,
      });
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: capSubagentForStorage(task),
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: targetAdapter.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: capTurnItemForStorage(taskTurnItem),
      });

      const childMessageCommand = {
        type: "message.dispatch",
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        commandId: command.commandId,
        threadId: childThreadId,
        senderThreadId: command.parentThreadId,
        messageId: childMessageId,
        text: command.task,
        ...(command.outputSchema === undefined ? {} : { outputSchema: command.outputSchema }),
        attachments: [],
        modelSelection: command.modelSelection,
        dispatchMode:
          workspaceStrategy === undefined
            ? { type: "start_immediately" }
            : { type: "defer_start", workspaceStrategy },
      } satisfies Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
      yield* dispatchMessage(
        childMessageCommand,
        events,
        effects,
        command.outputSchema === undefined ? undefined : taskNodeId,
      );

      const childProjection = yield* getProjectionWithPendingEvents(childThreadId, events);
      const childRun = childProjection.runs[0];
      if (childRun === undefined) {
        return yield* reject(
          command,
          "invalid",
          `Delegated child thread ${childThreadId} did not create a run.`,
        );
      }
      const spawnTransferId = yield* mapDispatchError(command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: command.parentThreadId,
          targetThreadId: childThreadId,
          type: "subagent_spawn",
        }),
      );
      const spawnTransfer: OrchestrationV2ContextTransfer = {
        id: spawnTransferId,
        type: "subagent_spawn",
        sourceThreadId: command.parentThreadId,
        targetThreadId: childThreadId,
        sourcePoint: {
          ...contextSourcePointForRun(parentProjection, parentRun),
          turnItemId: taskTurnItemId,
        },
        basePoint: null,
        sourceProviderInstanceId: parentRun.providerInstanceId,
        targetProviderInstanceId: command.modelSelection.instanceId,
        targetRunId: childRun.id,
        status: "consumed",
        resolution: null,
        createdBy: command.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      if (contextForkSource != null) {
        const { runs } = yield* projectionStore
          .getThreadRecords(command.parentThreadId, ["runs"], {
            runIds: [contextForkSource.runId],
          })
          .pipe(mapDispatchError(command));
        const transferId = yield* mapDispatchError(command)(
          idAllocator.allocate.contextTransfer({
            sourceThreadId: command.parentThreadId,
            targetThreadId: childThreadId,
            type: "fork",
          }),
        );
        yield* emitEvent({
          type: "context-transfer.created",
          threadId: childThreadId,
          runId: childRun.id,
          providerInstanceId: command.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...spawnTransfer,
            id: transferId,
            type: "fork",
            mode: "delegated_portable",
            sourcePoint: contextForkSource,
            sourceProviderInstanceId: runs[0]?.providerInstanceId ?? null,
            status: "pending",
            consumedAt: null,
          },
        });
      }
      if (wave !== undefined) {
        yield* emitEvent({
          type: "wave.member.launched",
          threadId: command.parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: {
            waveId: wave.waveId,
            seatIndex: wave.seatIndex,
            taskId: task.id,
            childThreadId,
          },
        });
      }
      if (childRun.status === "preparing" && childRun.workspacePreparation !== undefined) {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:prepare`,
            commandId: command.commandId,
            threadId: childThreadId,
            request: { type: "run.workspace.prepare" as const, runId: childRun.id },
          },
        ]);
      }
      yield* emitEvent({
        type: "context-transfer.created",
        threadId: childThreadId,
        runId: childRun.id,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: spawnTransfer,
      });
    },
  );

  const isResumablePauseSourceStatus = (
    reason: NonNullable<OrchestrationV2Subagent["pause"]>["reason"],
    status: OrchestrationV2Run["status"] | undefined,
  ) =>
    reason === "execution_timeout"
      ? status === "interrupted" || status === "cancelled"
      : status === "failed";

  const resolveResumablePauseSession = Effect.fn("Orchestrator.resolveResumablePauseSession")(
    function* (input: {
      readonly childThreadId: ThreadId;
      readonly reason: NonNullable<OrchestrationV2Subagent["pause"]>["reason"];
      readonly source: OrchestrationV2Run | undefined;
      readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
      readonly persistedSessions?: ReadonlyArray<OrchestrationV2ProviderSession>;
      readonly requiredNativeSessionId?: string | null;
    }) {
      const { source, reason } = input;
      if (source === undefined || !isResumablePauseSourceStatus(reason, source.status)) {
        return null;
      }
      const providerThread = input.providerThreads.find(
        (thread) => thread.id === source.providerThreadId,
      );
      const nativeId = providerThread?.nativeThreadRef?.nativeId ?? null;
      if (
        providerThread === undefined ||
        nativeId === null ||
        providerThread.status === "closed" ||
        providerThread.status === "archived" ||
        (input.requiredNativeSessionId !== undefined && nativeId !== input.requiredNativeSessionId)
      ) {
        return null;
      }
      if (providerThread.providerSessionId !== null) {
        const liveSession = yield* providerSessions
          .get(providerThread.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(liveSession) && liveSession.value.canResumeAfterRestart === false) {
          return null;
        }
        const sessions =
          input.persistedSessions ??
          (yield* projectionStore.getThreadRecords(input.childThreadId, ["providerSessions"]).pipe(
            Effect.map((records) => records.providerSessions),
            Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2ProviderSession>),
          ));
        const persistedSession = sessions.find(
          (session) => session.id === providerThread.providerSessionId,
        );
        if (persistedSession?.capabilities.sessions.canResumeSessionAfterRestart === false) {
          return null;
        }
      }
      return nativeId;
    },
  );

  const dispatchDelegatedTaskResume = Effect.fn("Orchestrator.dispatchDelegatedTaskResume")(
    function* (
      command: Extract<OrchestratorDispatchCommand, { type: "thread.delegatedTask.resume" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const refuse = (reason: DispatchRejectionReason, cause: string) =>
        reject(command, reason, cause);
      const parent = yield* projectionStore
        .getThreadRecords(command.threadId, ["subagents"], {
          subagentIds: [command.taskId],
        })
        .pipe(mapDispatchError(command));
      const row = parent.subagents.find((task) => task.id === command.taskId);
      const task = row?.origin === "app_owned" ? row : undefined;
      const lifecycle = task === undefined ? undefined : decodeDelegatedTaskRow(task);
      if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null)
        return yield* refuse(
          "invalid",
          "This thread no longer owns the requested paused task run.",
        );
      if (task === undefined)
        return yield* refuse("not_found", "This task is not a delegated task of this thread.");
      if (task.childThreadId == null || task.childThreadId === command.threadId)
        return yield* refuse("not_found", "This task has no child thread here to continue.");
      const { expectedSourceRunId } = command;
      if (lifecycle?._tag === "Settled") {
        // The durable outcome decides; a disposed delivery alone is not Stop evidence.
        const state = {
          cancelled: "was cancelled",
          rolled_back: "was rolled back",
          interrupted: lifecycle.cancelledRunId !== null ? "was stopped" : "was interrupted",
          completed: "completed",
          failed: "failed",
        }[lifecycle.outcome];
        return yield* refuse(
          "invalid",
          `This task ${state} and is not paused, so it cannot be resumed.`,
        );
      }
      if (lifecycle?._tag === "Active" || lifecycle?._tag === "StoppingForTimeout") {
        return yield* refuse(
          "busy",
          lifecycle.lastPause?.sourceRunId === expectedSourceRunId
            ? "This task already continued from that pause and is running. Check it with task_status."
            : "This task is running, not paused. Check it with task_status.",
        );
      }
      if (lifecycle?._tag === "Cancelling")
        return yield* refuse("busy", "This task is being cancelled.");
      if (lifecycle?._tag === "Paused") {
        if (lifecycle.pause.sourceRunId !== expectedSourceRunId) {
          return yield* refuse(
            "conflict",
            `This task is paused at run ${lifecycle.pause.sourceRunId}, not ${expectedSourceRunId}. Check it with task_status, then pass expectedSourceRunId ${lifecycle.pause.sourceRunId}.`,
          );
        }
      } else
        return yield* refuse(
          "invalid",
          "This thread no longer owns the requested paused task run.",
        );
      const { pause } = lifecycle;

      if (task.runId !== null && (yield* stopReachedRun(command, command.threadId, task.runId))) {
        return yield* refuse("invalid", "The parent has stopped this delegation.");
      }

      if (task.waveId !== undefined && eventSink.waves !== undefined) {
        const wave = yield* eventSink.waves
          .find(command.threadId, { waveId: task.waveId })
          .pipe(mapDispatchError(command));
        if (wave !== undefined && (wave.status === "stopping" || wave.status === "settled")) {
          return yield* refuse("invalid", "The owning wave is stopping or has already settled.");
        }
      }

      const child = yield* projectionStore
        .getThreadRecords(task.childThreadId, [
          "runs",
          "providerThreads",
          "providerSessions",
          "attempts",
        ])
        .pipe(mapDispatchError(command));
      if (
        child.thread.deletedAt !== null ||
        child.thread.lineage.parentThreadId !== command.threadId ||
        child.thread.lineage.relationshipToParent !== "subagent"
      )
        return yield* refuse("invalid", "This thread no longer owns the delegated child.");
      if (child.thread.worktreeCleanupState !== undefined)
        return yield* refuse("busy", "The delegated child workspace is fenced for cleanup.");
      // Automatic recovery must not undo a Stop that reached the capped run; the parent's own
      // task_resume stays its decision.
      if (
        command.automatic === true &&
        (yield* stopReachedRun(command, task.childThreadId, pause.sourceRunId))
      )
        return yield* refuse(
          "invalid",
          "Stop reached the paused run, so it does not continue automatically.",
        );

      const source = child.runs.find((run) => run.id === pause.sourceRunId);
      const startedModes =
        pause.startedModes ??
        child.attempts.find((attempt) => attempt.id === source?.activeAttemptId)?.startedModes ??
        unrecordedContinuationModes;
      const mode =
        exceededDispatchModeLimit(parent.thread, child.thread) ??
        exceededDispatchModeLimit(startedModes, child.thread);
      if (mode !== undefined) {
        return yield* new OrchestratorThreadAboveModeLimitError({
          commandId: command.commandId,
          threadId: child.thread.id,
          mode,
          runtimeMode: child.thread.runtimeMode,
          interactionMode: child.thread.interactionMode,
        });
      }
      yield* refuseAboveDispatchModeLimit(command, child.thread.id, child.thread);
      const resumed = transitionDelegatedTask(
        lifecycle,
        {
          _tag: "Resume",
          sourceRunId: command.expectedSourceRunId,
          automatic: command.automatic === true,
        },
        { childActive: child.runs.some(isActiveRun) },
      );
      if (resumed._tag !== "Next")
        return yield* refuse(
          "invalid",
          resumed._tag === "Rejected"
            ? resumed.reason
            : "This thread no longer owns the requested paused task run.",
        );
      const resumableNativeSessionId = yield* resolveResumablePauseSession({
        childThreadId: task.childThreadId,
        reason: pause.reason,
        source,
        providerThreads: child.providerThreads,
        persistedSessions: child.providerSessions,
        requiredNativeSessionId: pause.requiredNativeSessionId,
      });
      if (source === undefined || resumableNativeSessionId === null)
        return yield* refuse(
          "invalid",
          "The paused task's original native session is unavailable.",
        );

      const settings = yield* serverSettings.getSettings.pipe(mapDispatchError(command));
      if (
        !resolveProjectProviderInstanceEnabled(
          settings,
          child.thread.projectId,
          source.providerInstanceId,
        )
      )
        return yield* refuse("invalid", "The paused task's provider is disabled for this project.");

      yield* dispatchMessage(
        {
          type: "message.dispatch",
          commandId: command.commandId,
          threadId: child.thread.id,
          messageId: MessageId.make(`message:${command.commandId}`),
          text: command.prompt ?? "Continue the delegated task from where you stopped.",
          attachments: [],
          modelSelection: source.modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: command.automatic === true ? "system" : "agent",
          creationSource: "server",
          turnLimitContinuation: {
            taskId: task.id,
            sourceRunId: pause.sourceRunId,
            requiredNativeSessionId: resumableNativeSessionId,
            startedModes,
          },
        },
        events,
        effects,
      );
      const created = (yield* Ref.get(events)).find(({ type }) => type === "run.created");
      if (
        created?.type !== "run.created" ||
        created.payload.requiredNativeSessionId !== pause.requiredNativeSessionId
      )
        return yield* refuse(
          "invalid",
          "The delegated continuation could not schedule a run in its original session.",
        );

      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        occurredAt: now,
        // TaskTimeouts applies the fresh budget from the retained timeout pause in this event.
        payload: encodeDelegatedTaskLifecycle(resumed.next, { ...task, updatedAt: now }),
      });
    },
  );

  const dispatchWaveRequest = Effect.fn("Orchestrator.dispatchWaveRequest")(function* (
    command: Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const manifest = command.manifest;
    if (manifest === undefined) return;
    const parent = yield* projectionStore
      .getRunProviderRecords(command.parentThreadId, manifest.parentRunId, manifest.parentNodeId)
      .pipe(mapDispatchError(command));
    const run = parent.runs.find((candidate) => candidate.id === manifest.parentRunId);
    if (
      parent.thread.deletedAt !== null ||
      parent.thread.archivedAt !== null ||
      run?.rootNodeId !== manifest.parentNodeId ||
      !(isActiveRun(run) || (yield* backgroundSubagentOutlivesRun(run))) ||
      (yield* stopReachedRun(command, command.parentThreadId, run.id))
    ) {
      return yield* reject(
        command,
        "invalid",
        "A wave requires an active parent run that is not stopping.",
      );
    }
    if (
      manifest.seats.some(
        (seat) =>
          isRuntimeModeAbove(seat.runtimeMode, parent.thread.runtimeMode) ||
          (parent.thread.interactionMode === "plan" && seat.interactionMode !== "plan"),
      )
    ) {
      return yield* reject(
        command,
        "invalid",
        "A wave seat exceeds the parent thread's current mode.",
      );
    }
    // `wave.created` stores every resolved brief, so one oversized roster cannot bloat the log.
    if (
      manifest.seats.length > MAX_WAVE_SEATS ||
      waveBriefBytes(manifest.seats) > MAX_WAVE_TOTAL_BRIEF_BYTES
    ) {
      return yield* reject(
        command,
        "invalid",
        `A wave can hold at most ${MAX_WAVE_SEATS} seats whose briefs total at most ${MAX_WAVE_TOTAL_BRIEF_BYTES} UTF-8 bytes.`,
      );
    }
    const { forkLatestStable, ...resolvedManifest } = manifest;
    const contextForkPin =
      forkLatestStable === true
        ? yield* pinDelegatedFork(projectionStore, command.parentThreadId, run.ordinal).pipe(
            mapDispatchError(command),
          )
        : undefined;
    const plan = WaveCoordinator.admit(
      command,
      {
        ...resolvedManifest,
        ...(contextForkPin === undefined ? {} : { contextForkPin }),
      },
      yield* DateTime.now,
    );
    yield* emit(events, command)(plan.event);
    yield* Ref.update(effects, (existing) => [...existing, ...plan.effects]);
  });

  const dispatchWaveSeat = Effect.fn("Orchestrator.dispatchWaveSeat")(function* (
    command: Extract<OrchestrationV2ServerCommand, { type: "wave.member.launch" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const waves = eventSink.waves;
    if (waves === undefined) return;
    const wave = yield* mapDispatchError(command)(
      waves.find(command.parentThreadId, { waveId: command.waveId }),
    );
    if (wave?.status !== "running") return;
    const seat =
      command.launchFailed === true
        ? undefined
        : yield* mapDispatchError(command)(waves.seat(command.waveId, command.seatIndex));
    if (seat === undefined) {
      if (command.launchFailed !== true) return;
      const members = yield* mapDispatchError(command)(waves.members(command.waveId));
      if (members.find((member) => member.seat_index === command.seatIndex)?.status !== "scheduled")
        return;
    }
    const run = yield* mapDispatchError(command)(
      projectionStore.getRun(command.parentThreadId, wave.parent_run_id),
    );
    const stopping =
      run === undefined ||
      (run.delegatedCompletion !== undefined && run.delegatedCompletion.disposition !== "open") ||
      (yield* stopReachedRun(command, command.parentThreadId, run.id));
    // A synthesis seat scheduled before the upgrade settles instead of launching.
    const legacySynthesis = WaveCoordinator.isLegacySynthesisSeat(wave, command.seatIndex);
    const selection =
      stopping || seat === undefined || legacySynthesis
        ? undefined
        : yield* Effect.gen(function* () {
            const parent = yield* projectionStore
              .getThread(command.parentThreadId)
              .pipe(mapDispatchError(command));
            if (
              isRuntimeModeAbove(seat.target.runtimeMode, parent.runtimeMode) ||
              (parent.interactionMode === "plan" && seat.target.interactionMode !== "plan")
            )
              return { refusal: "A wave seat exceeds the parent thread's current mode." };
            const settings = yield* serverSettings.getSettings.pipe(mapDispatchError(command));
            const { modelSelection } = seat.target;
            if (
              !resolveProjectProviderInstanceEnabled(
                settings,
                parent.projectId,
                modelSelection.instanceId,
              )
            ) {
              return { refusal: "The provider for this project is disabled." };
            }
            return { modelSelection };
          });
    if (selection?.refusal !== undefined) {
      yield* Effect.logWarning("Wave seat refused at launch", {
        waveId: command.waveId,
        seatId: seat?.seatId,
        reason: selection.refusal,
      });
    }
    let failureReason = selection?.refusal;
    if (command.launchFailed === true) {
      const receipt = yield* mapDispatchError(command)(
        commandReceipts.getByCommandId(
          WaveCoordinator.waveSeatCommandId(command.waveId, command.seatIndex),
        ),
      );
      failureReason =
        (Option.isSome(receipt) && receipt.value.status === "rejected"
          ? receipt.value.error
          : null) ?? WAVE_LAUNCH_EXHAUSTED;
    }
    if (seat !== undefined && selection?.modelSelection !== undefined) {
      const seatEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const seatEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const { brief, label, contextForkPin, ...target } = seat.target;
      const result = yield* Effect.exit(
        dispatchDelegatedTaskRequest(
          {
            ...target,
            modelSelection: selection.modelSelection,
            type: "delegated_task.request",
            commandId: command.commandId,
            parentThreadId: command.parentThreadId,
            parentRunId: wave.parent_run_id,
            parentNodeId: wave.parent_node_id,
            createdBy: "agent",
            creationSource: "mcp",
            task: brief,
            ...(label === undefined ? {} : { title: label }),
          },
          seatEvents,
          seatEffects,
          {
            waveId: command.waveId,
            seatIndex: command.seatIndex,
            ...(contextForkPin === undefined ? {} : { contextForkPin }),
            ...(wave.roster_name === null ? {} : { rosterName: wave.roster_name }),
          },
        ),
      );
      if (Exit.isSuccess(result)) {
        const launched = yield* Ref.get(seatEvents);
        const launchEffects = yield* Ref.get(seatEffects);
        yield* Ref.update(events, (existing) => [...existing, ...launched]);
        yield* Ref.update(effects, (existing) => [...existing, ...launchEffects]);
        return;
      }
      if (command.finalAttempt !== true || Cause.hasInterruptsOnly(result.cause))
        return yield* Effect.failCause(result.cause);
      yield* Effect.logWarning("Wave seat could not launch", {
        waveId: command.waveId,
        seatId: seat.seatId,
        cause: result.cause,
      });
      failureReason = waveLaunchFailureReason(Cause.squash(result.cause));
    }
    const reason =
      failureReason === undefined || stopping || legacySynthesis
        ? null
        : WaveCoordinator.boundLaunchFailureReason(failureReason);
    const plan = yield* mapDispatchError(command)(
      settleWaveMember({
        threadId: command.parentThreadId,
        waveId: command.waveId,
        seatIndex: command.seatIndex,
        status: stopping || legacySynthesis ? "cancelled" : "failed",
        now: yield* DateTime.now,
        parentRun: run,
      }).pipe(
        Effect.provideService(
          WaveCoordinator.SettlingLaunchFailure,
          reason === null
            ? undefined
            : { waveId: command.waveId, seatIndex: command.seatIndex, reason },
        ),
      ),
    );
    if (plan === undefined) return;
    for (const event of plan.events)
      yield* emit(events, command)<OrchestrationV2DomainEvent>(event);
    yield* Ref.update(effects, (existing) => [...existing, ...plan.effects]);
  });

  const assertQueuedWaveSeatModes = Effect.fn("Orchestrator.assertQueuedWaveSeatModes")(function* (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    waveId: string,
  ) {
    const coordinator = eventSink.waves;
    if (coordinator === undefined) return;
    const members = yield* coordinator.unlaunchedTargets(waveId).pipe(mapDispatchError(command));
    for (const member of members) {
      const target = yield* WaveCoordinator.decodeSeatTarget(member.resolved_target_json).pipe(
        mapDispatchError(command),
      );
      yield* refuseAboveDispatchModeLimit(command, threadId, target);
    }
  });

  /** An interrupt that leaves children running stops no paused seat, so it must stay resumable. */
  const hasPausedWaveMember = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2Command, { type: "run.interrupt" }>,
    waveId: string,
    members: ReadonlyArray<{ readonly task_id: NodeId | null }>,
  ) {
    const { subagents } = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: members.flatMap((member) => (member.task_id === null ? [] : [member.task_id])),
    });
    return subagents.some(
      (task) => task.waveId === waveId && decodeDelegatedTaskRow(task)._tag === "Paused",
    );
  });

  const cancelQueuedWaveSeats = Effect.fn("Orchestrator.cancelQueuedWaveSeats")(function* (
    command: Extract<
      OrchestrationV2ServerCommand,
      { type: "thread.stop" | "run.interrupt" | "wave.stop" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const coordinator = eventSink.waves;
    if (coordinator === undefined) return;
    const target =
      command.type === "wave.stop"
        ? yield* coordinator
            .find(command.threadId, { waveId: command.waveId })
            .pipe(mapDispatchError(command))
        : undefined;
    const waves =
      command.type === "wave.stop"
        ? target === undefined
          ? []
          : [target]
        : yield* coordinator.active(command.threadId).pipe(mapDispatchError(command));
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    for (const wave of waves) {
      if (command.type === "run.interrupt" && wave.parent_run_id !== command.runId) continue;
      if (command.type === "wave.stop" && wave.status === "settled") {
        yield* discardWaveNotices(command, events, wave.parent_run_id, now);
        continue;
      }
      const members = yield* mapDispatchError(command)(coordinator.members(wave.wave_id));
      const limit = yield* DispatchModeLimit;
      if (limit !== undefined)
        yield* assertQueuedWaveSeatModes(command, command.threadId, wave.wave_id);
      if (command.type === "wave.stop") {
        if (limit !== undefined) {
          const { subagents } = yield* loadProjectionForCommand(command, ["subagents"]);
          const localChildren = (tasks: ReadonlyArray<OrchestrationV2Subagent>) => {
            if (tasks.some((task) => task.origin === "app_owned" && task.remoteChild !== undefined))
              return Effect.fail(
                reject(
                  command,
                  "invalid",
                  "Cannot verify stop authority over a delegated task in a linked environment.",
                ),
              );
            return Effect.succeed(
              tasks.flatMap((task) =>
                task.origin === "app_owned" && task.childThreadId !== null
                  ? [task.childThreadId]
                  : [],
              ),
            );
          };
          const children = yield* localChildren(
            subagents.filter((task) => task.waveId === wave.wave_id),
          );
          yield* checkDelegatedStopModes(
            children,
            (id) => projectionStore.getThreadShell(id).pipe(mapDispatchError(command)),
            (id) =>
              projectionStore.getThreadRecords(id, ["subagents"]).pipe(
                Effect.catchTags({
                  ProjectionStoreThreadNotFoundError: () => Effect.succeed({ subagents: [] }),
                }),
                mapDispatchError(command),
                Effect.flatMap(({ subagents }) => localChildren(subagents)),
              ),
            (id, modes) =>
              Effect.gen(function* () {
                yield* refuseAboveDispatchModeLimit(command, id, modes);
                const nested = yield* coordinator.active(id).pipe(mapDispatchError(command));
                for (const wave of nested) {
                  yield* assertQueuedWaveSeatModes(command, id, wave.wave_id);
                }
              }),
          );
        }
        yield* Ref.update(effects, (pending) => [
          ...pending,
          delegatedTasksStopEffect({
            ...command,
            ...(limit === undefined
              ? {}
              : {
                  modeLimit: {
                    runtimeMode: limit.runtimeMode,
                    interactionMode: limit.interactionMode,
                  },
                }),
          }),
        ]);
        if (wave.status === "stopping") continue;
        yield* emitEvent({
          type: "wave.stopping",
          threadId: command.threadId,
          runId: wave.parent_run_id,
          occurredAt: now,
          payload: { waveId: command.waveId },
        });
        yield* discardWaveNotices(command, events, wave.parent_run_id, now);
      }
      const queued = members.flatMap((member) =>
        member.status === "queued" || member.status === "scheduled"
          ? [{ seatIndex: member.seat_index, status: "cancelled" as const }]
          : [],
      );
      const plan = WaveCoordinator.settledMembers(
        wave,
        members,
        queued,
        now,
        [],
        command.commandId,
        true,
      );
      // Its launched seats end after this commit, so the wave must refuse their pauses until then.
      // The interrupt or stop itself disposes the cohort and the notices it still owed.
      if (
        command.type !== "wave.stop" &&
        wave.status === "running" &&
        !plan.events.some((event) => event.type === "wave.settled") &&
        !(
          command.type === "run.interrupt" &&
          command.holdQueue !== true &&
          (yield* hasPausedWaveMember(command, wave.wave_id, members))
        )
      ) {
        yield* emitEvent({
          type: "wave.stopping",
          threadId: command.threadId,
          runId: wave.parent_run_id,
          occurredAt: now,
          payload: { waveId: wave.wave_id },
        });
      }
      for (const event of plan.events) yield* emitEvent<OrchestrationV2DomainEvent>(event);
    }
  });

  const discardWaveNotices = Effect.fn("Orchestrator.discardWaveNotices")(function* (
    command: Extract<OrchestrationV2Command, { type: "wave.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    parentRunId: RunId,
    now: DateTime.Utc,
  ) {
    const parent = yield* projectionStore
      .getRun(command.threadId, parentRunId)
      .pipe(mapDispatchError(command));
    const cohort = parent?.delegatedCompletion;
    if (parent === undefined || cohort?.disposition !== "open") return;
    const belongs = (notice: { readonly id: string; readonly wakeGroup?: string }) =>
      notice.wakeGroup === undefined &&
      notice.id.slice(0, notice.id.lastIndexOf(":")) === command.waveId;
    const pending = cohort.pendingWaveNotices ?? [];
    const notices = pending.filter((notice) => !belongs(notice));
    const delivery = cohort.delivery;
    if (delivery?.waveNotice !== undefined && belongs(delivery.waveNotice)) {
      const projection = yield* loadProjectionForCommand(command, ["messages", "subagents"], {
        messageIds: [delivery.messageId],
        subagentRunIds: [parentRunId],
      });
      const deliveryRunId = projection.messages[0]?.runId;
      const deliveryRun =
        deliveryRunId == null
          ? undefined
          : yield* projectionStore
              .getRun(command.threadId, deliveryRunId)
              .pipe(mapDispatchError(command));
      if (deliveryRun?.status === "queued") {
        const records = yield* loadProjectionForCommand(command, ["nodes", "attempts"], {
          nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
        });
        yield* emitQueuedRunCancellation({
          command,
          events,
          projection: records,
          run: deliveryRun,
          now,
        });
      }
      yield* advanceDelegatedCompletionDelivery({
        command,
        events,
        projection,
        now,
        parentRun: parent,
        cohort: { ...cohort, pendingWaveNotices: notices },
      }).pipe(mapDispatchError(command));
    } else if (notices.length !== pending.length) {
      yield* emit(
        events,
        command,
      )({
        type: "run.updated",
        threadId: command.threadId,
        runId: parentRunId,
        occurredAt: now,
        payload: {
          ...parent,
          delegatedCompletion: { ...cohort, pendingWaveNotices: notices },
        },
      });
    }
  });

  /**
   * Completes a task that ran in a linked environment: the parent half of
   * `finalizeAppOwnedSubagent`, with the result its thread there ended with.
   * It runs under the parent's lock, so it never interleaves with a wake
   * policy change or a delivery on the same task.
   */
  const dispatchRemoteDelegatedTaskComplete = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskComplete",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    // Delivery planning reads only this task and the undelivered tasks of the queued delivery;
    // the task's own node and turn item are all it updates besides.
    const parentProjection = yield* projectionStore
      .getThreadRecords(
        command.parentThreadId,
        ["runs", "messages", "subagents", "providerTurns", "nodes", "turnItems"],
        {
          turnItemTypes: ["subagent"],
          messageRoles: ["user"],
          omitSettledSubagents: { except: [command.taskId] },
          nodeIds: [command.taskId],
          turnItemNodeIds: [command.taskId],
        },
      )
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = parentProjection.subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined,
    );
    if (task === undefined) {
      return yield* reject(
        command,
        "not_found",
        `Delegated task ${command.taskId} is not a remote task of thread ${command.parentThreadId}.`,
      );
    }
    if (
      command.stoppedThere === "stopped" &&
      (command.stopCount ?? 0) !== (task.remoteChild?.stopCount ?? 0)
    )
      return;
    const remoteChild =
      command.stoppedThere === undefined
        ? task.remoteChild
        : { ...task.remoteChild!, stoppedThere: true };
    // The first result stands; a repeated follower report records nothing, which
    // the dispatcher refuses. A stop there after the result is still recorded, but
    // a run that ended by itself does not settle a stop the task here still owes.
    if (task.result !== null) {
      // A Stop or cancel here that lost the race to the result still owes its stop.
      if (command.stoppedThere === undefined) {
        return yield* emitRemoteStopOwed(events, command, task, task.remoteChild!);
      }
      const owesStop =
        task.status === "cancelled" ||
        task.status === "interrupted" ||
        task.remoteChild?.stoppedThere === false;
      if (
        task.remoteChild?.stoppedThere === true ||
        (owesStop && command.stoppedThere !== "stopped")
      )
        return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...task, remoteChild, updatedAt: now },
      });
      return;
    }
    const now = yield* DateTime.now;
    const settled = transitionDelegatedTask(decodeDelegatedTaskRow(task), {
      _tag: "ChildSettled",
      outcome: command.status,
    });
    if (settled._tag !== "Next") return;
    const updatedTask = encodeDelegatedTaskLifecycle(settled.next, {
      ...task,
      remoteChild,
      result: command.result,
      ...(command.executedModel === undefined ? {} : { executedModel: command.executedModel }),
      completedAt: now,
      updatedAt: now,
    });
    const parentRun =
      task.runId === null
        ? undefined
        : parentProjection.runs.find((candidate) => candidate.id === task.runId);
    const plan = yield* planDelegatedCompletionDelivery({
      parentProjection,
      parentRun,
      task,
      updatedTask,
      now,
    }).pipe(mapDispatchError(command));
    const emitEvent = emit(events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: plan.task,
    });
    for (const event of delegatedCompletionPlanEvents(
      command.parentThreadId,
      plan,
      parentProjection.thread.providerInstanceId,
      now,
    )) {
      yield* emitEvent(event);
    }
    const node = parentProjection.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined) {
      yield* emitEvent({
        type: "node.updated",
        threadId: command.parentThreadId,
        ...(node.runId === null ? {} : { runId: node.runId }),
        nodeId: node.id,
        driver: task.driver,
        occurredAt: now,
        payload: { ...node, status: command.status, completedAt: now },
      });
    }
    const item = parentProjection.turnItems.find(
      (candidate) => candidate.type === "subagent" && candidate.subagentId === task.id,
    );
    if (item !== undefined) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.parentThreadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        driver: task.driver,
        occurredAt: now,
        payload: {
          ...item,
          status: command.status,
          result: command.result,
          completedAt: now,
          updatedAt: now,
        } as OrchestrationV2TurnItem,
      });
    }
  });

  /**
   * Owes a stop to the thread there of a remote task that already has its
   * result. Only `remoteChild.stoppedThere` changes, so the result and its
   * delivery stand; the follower sends the stop and clears it.
   */
  const dispatchRemoteDelegatedTaskStop = Effect.fn(
    "orchestrationV2.dispatch.remoteDelegatedTaskStop",
  )(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.stop" }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { subagents } = yield* projectionStore
      .getThreadRecords(command.parentThreadId, ["subagents"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
        ),
      );
    const task = subagents.find(
      (candidate) =>
        candidate.id === command.taskId &&
        candidate.origin === "app_owned" &&
        candidate.remoteChild !== undefined &&
        candidate.result !== null,
    );
    if (task?.remoteChild === undefined) {
      return yield* reject(
        command,
        "invalid",
        `Delegated task ${command.taskId} is not a finished remote task of thread ${command.parentThreadId}.`,
      );
    }
    yield* emitRemoteStopOwed(events, command, task, task.remoteChild);
  });

  const emitRemoteStopOwed = Effect.fn("orchestrationV2.dispatch.remoteStopOwed")(function* (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "delegated_task.remote.complete" | "delegated_task.remote.stop" }
    >,
    task: OrchestrationV2Subagent,
    remoteChild: OrchestrationV2RemoteTaskChild,
  ) {
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      occurredAt: now,
      payload: {
        ...task,
        remoteChild: {
          ...remoteChild,
          stoppedThere: false,
          stopCount: (remoteChild.stopCount ?? 0) + 1,
        },
        updatedAt: now,
      },
    });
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

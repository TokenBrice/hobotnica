import { decodeDelegatedTaskRow } from "./orchestrator/delegatedTaskReducer.ts";
import * as TaskTimeouts from "./TaskTimeouts.ts";
import { latestExecutedRun } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  CommandId,
  MessageId,
  type NodeId,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type ProjectId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ProjectStore from "./ProjectStore.ts";
import { CommandPolicyV2 } from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import { ContextHandoffServiceV2, DELEGATED_FORK_EMPTY } from "./ContextHandoffService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { withoutGuestAttribution } from "./guestAttribution.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { withCommandMetrics } from "../observability/Metrics.ts";
import type { OrchestrationEffectRequestV2, PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { ProjectionStoreV2, ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import type { ChiefOfStaffLookup } from "./projection/types.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { ThreadForkServiceV2 } from "./ThreadForkService.ts";
import { attachmentIsPendingUpload } from "./AttachmentClaims.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  DispatchRejectionReason,
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorV2Error,
  reject,
} from "./orchestrator/errors.ts";
import {
  type DelegationReceiptCommand,
  type OrchestratorDispatchCommand,
  type OrchestratorV2DispatchResult,
  type RuntimeResponseCommand,
  commandThreadId,
  delegatedTasksStopEffect,
  delegatedTaskTerminalStatus,
  resolveOwningDelegatedTask,
} from "./orchestrator/helpers.ts";
import { acquireOrchestratorServices, type ReceiptDispatch } from "./orchestrator/context.ts";
import { makeOrchestratorCore } from "./orchestrator/core.ts";
import { makeCompletionDelivery } from "./orchestrator/completionDelivery.ts";
import { makeQueuedRuns } from "./orchestrator/queuedRuns.ts";
import { makeRunControl, type RunControl } from "./orchestrator/runControl.ts";
import { makeMessageDispatch } from "./orchestrator/messageDispatch.ts";
import { makeThreadCommands } from "./orchestrator/threadCommands.ts";
import { isActiveChiefOfStaff } from "./orchestrator/threadLifecycleCommands.ts";
import type { ThreadQuotaCommands } from "./orchestrator/threadMutationTypes.ts";
import { makeOrchestratorReads, type OrchestratorReads } from "./orchestrator/reads.ts";
import { makeDelegatedTasks } from "./orchestrator/delegatedTasks.ts";
import { makeDelegatedRecovery } from "./orchestrator/delegatedRecovery.ts";
import { OrchestratorV2 } from "./orchestrator/service.ts";

export { OrchestratorV2 } from "./orchestrator/service.ts";

export {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorV2Error,
  isStoredEventStreamOverflow,
} from "./orchestrator/errors.ts";
export { type OrchestratorV2DispatchResult } from "./orchestrator/helpers.ts";
export { QUEUED_TURN_START_GRACE_MS } from "./orchestrator/threadLifecycleCommands.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);

type DispatchCommand = OrchestratorDispatchCommand & {
  readonly delegationFingerprint?: string;
  /** Wave stops only interrupt an active run if it still belongs to these parent tasks. */
  readonly onlyIfOwnedByTaskIds?: ReadonlyArray<NodeId>;
};
type ReceiptCommand = (OrchestrationV2ServerCommand | DelegationReceiptCommand) & {
  readonly delegationFingerprint?: string;
};

export const ATTACHMENT_SEND_MESSAGE_PREFIX = "message:mcp:attachments:";

const attachmentSendFingerprint = (command: ReceiptCommand) =>
  command.type === "message.dispatch" &&
  command.creationSource === "mcp" &&
  command.messageId.startsWith(ATTACHMENT_SEND_MESSAGE_PREFIX)
    ? command.messageId.slice(ATTACHMENT_SEND_MESSAGE_PREFIX.length)
    : undefined;

// Rejections have no message to look up after the pending upload is gone.
const decodeAttachmentRejection = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      cause: Schema.String,
      reason: Schema.optional(DispatchRejectionReason),
    }),
  ),
);

function receiptError(command: ReceiptCommand, error: OrchestratorV2Error) {
  if (
    attachmentSendFingerprint(command) !== undefined &&
    (error._tag === "OrchestratorCommandRejectedError" ||
      error._tag === "OrchestratorDispatchError") &&
    typeof error.cause === "string"
  ) {
    return JSON.stringify({
      cause: error.cause,
      reason: error._tag === "OrchestratorDispatchError" ? error.reason : undefined,
    });
  }
  if (
    error._tag === "OrchestratorDispatchError" &&
    error.reason !== undefined &&
    typeof error.cause === "string"
  )
    return error.cause;
  return error instanceof Error ? error.message : String(error);
}

// The receipt's type and fingerprint commit atomically, including on a race with another caller.
// Historical delegations have just the command type.
function receiptType(command: ReceiptCommand) {
  const fingerprint = attachmentSendFingerprint(command);
  if (fingerprint !== undefined) return `${command.type}:sha256:${fingerprint}`;
  return command.type === "delegated_task.request" && command.delegationFingerprint !== undefined
    ? `${command.type}:sha256:${command.delegationFingerprint}`
    : command.type;
}

const shellProjectionError = (cause: unknown) =>
  new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

export interface OrchestratorV2Shape extends OrchestratorReads, ThreadQuotaCommands {
  /** The active thread holding a Chief of Staff scope; the oldest wins a duplicate. */
  readonly findChiefOfStaffThreadId: (
    input: ChiefOfStaffLookup,
  ) => Effect.Effect<ThreadId | null, OrchestratorV2Error>;
  /** Each project's active Chief of Staff thread. */
  readonly listChiefOfStaffByProject: () => Effect.Effect<
    ReadonlyMap<ProjectId, ThreadId>,
    OrchestratorV2Error
  >;
  /** How many active threads a thread launched still have a queued or active run. */
  readonly countActiveLaunchedByThreadId: (
    launcherThreadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  /** The same count for several launchers. A launcher with none has no entry. */
  readonly countActiveLaunchedByThreadIds: (
    launcherThreadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyMap<ThreadId, number>, OrchestratorV2Error>;
  readonly getStoppingRestart: RunControl["getStoppingRestart"];
  readonly resumeQueuedRuns: Effect.Effect<number, OrchestratorV2Error>;
  readonly resumeQueuedRun: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly recoverDelegatedTasks: Effect.Effect<void>;
  readonly startTaskTimeouts: Effect.Effect<void>;
  readonly isTaskTimeoutClaimed: (
    taskId: NodeId,
  ) => ReturnType<ReturnType<typeof TaskTimeouts.make>["isClaimed"]>;
  readonly preflightQuestionAttachments: (
    command: RuntimeResponseCommand,
    options?: { readonly receiptOnly: true },
  ) => Effect.Effect<OrchestratorV2DispatchResult | undefined, OrchestratorV2Error>;
  readonly replayDelegatedTaskRequest: (
    parentThreadId: ThreadId,
    commandId: CommandId,
    delegationFingerprint?: string,
  ) => Effect.Effect<OrchestratorV2DispatchResult | undefined, OrchestratorV2Error>;
  readonly recoverDelegatedTask: (
    threadId: ThreadId,
    options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
  ) => Effect.Effect<void, OrchestratorProjectionError>;
  /** Commits cancellation with the child's Stop after descendants accept stopping. */
  readonly cancelDelegatedTask: <E, R>(input: {
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>;
    readonly stopDescendants: (
      dispatch: OrchestratorV2Shape["dispatch"],
    ) => Effect.Effect<void, E, R>;
  }) => Effect.Effect<void, E | OrchestratorV2Error, R>;
  readonly delegatedTaskResultPending: (
    childThreadId: ThreadId,
    taskId?: NodeId,
    /** Called with the cut run whose undecided restart continuation holds the result. */
    onPendingContinuation?: (run: OrchestrationV2Run) => void,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /**
   * Drops a wave or wake group notice whose provider is disabled, so its barrier closes. Only the
   * named delivery is dropped; the next owed notice is offered in its place.
   */
  readonly disposeDelegatedNotice: (input: {
    readonly threadId: ThreadId;
    readonly parentRunId: RunId;
    readonly generation: number;
    readonly messageId: MessageId;
  }) => Effect.Effect<void, OrchestratorProjectionError>;
  readonly restartContinuationPending: (
    run: OrchestrationV2Run,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** Declined continuations emit no thread event; this still wakes waiters. */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly hasOutstandingDelegationBarrier: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorV2Error>;
  readonly dispatch: (
    command: DispatchCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
}

const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const services = yield* acquireOrchestratorServices;
  const {
    commandReceipts,
    effectOutbox,
    eventSink,
    idAllocator,
    projectionStore,
    taskTimeouts,
    threadDispatch,
  } = services;
  // Defined below the modules; forwarding keeps the call-time lookup the single closure had.
  const receiptDispatch: ReceiptDispatch = {
    dispatchWithReceiptEffect: (...args) => dispatchWithReceiptEffect(...args),
  };
  const base = { ...services, ...receiptDispatch };
  const core = makeOrchestratorCore(base);
  const delivery = makeCompletionDelivery({ ...base, ...core });
  const queue = makeQueuedRuns({ ...base, ...core, ...delivery });
  const runControl = makeRunControl({ ...base, ...core, ...delivery, ...queue });
  const messages = makeMessageDispatch({ ...base, ...core, ...delivery, ...queue, ...runControl });
  const threads = makeThreadCommands({ ...base, ...core, ...runControl, ...messages });
  const delegation = makeDelegatedTasks({
    ...base,
    ...core,
    ...delivery,
    ...queue,
    ...runControl,
    ...messages,
    ...threads,
  });
  const {
    dispatchWithReceipt,
    emit,
    findThread,
    getProjectionWithPendingEvents,
    loadProjectionForCommand,
    makeSystemEvent,
    mapDispatchError,
    readCommandProjection,
    withSubagentParentLock,
  } = core;
  const {
    acceptDelegatedCompletionDelivery,
    awaitsRestartContinuation,
    dispatchDelegatedTaskCompletionDeliveryResolution,
    disposeDelegatedNotice,
    isUnobservedAcknowledgement,
    offerDelegatedCompletionDeliveries,
  } = delivery;
  const {
    cancelStaleTaskWakes,
    requeueUnreadSteers,
    resumeQueuedRun,
    resumeQueuedRuns,
    startNextQueuedRun,
    unscheduledContinuationRetryMs,
  } = queue;
  const {
    cancelIdleOrphans,
    dispatchBackgroundWorkSettle,
    dispatchInterruptUnresponsive,
    dispatchPreparedRunFail,
    dispatchPreparedRunProgress,
    dispatchPreparedRunRelease,
    dispatchPreparedRunRetry,
    dispatchQueuedRunCancel,
    dispatchRunInterrupt,
    dispatchSubagentStop,
    dispatchThreadStop,
    getStoppingRestart,
    refuseAboveDispatchModeLimit,
  } = runControl;
  const {
    dispatchMessage,
    dispatchQueuedMessagePromoteToSteer,
    dispatchQueuedRunEdit,
    dispatchQueuedRunReorder,
    dispatchRunOutputSubmit,
    hasOutstandingDelegationBarrier,
    refuseNativeSubagentMessage,
  } = messages;
  const {
    autoArmLimitRecovery,
    autoSwitchLimitRecovery,
    createThread,
    dispatchChiefOfStaffSet,
    dispatchProviderSessionDetach,
    dispatchPullRequestWatchSync,
    dispatchQueueStart,
    dispatchRuntimeRequestDeliveryFail,
    dispatchRuntimeRequestRespond,
    dispatchSecretRequestRecord,
    dispatchThreadAutoSettle,
    dispatchThreadFork,
    dispatchThreadMetadataUpdate,
    dispatchThreadMutation,
    dispatchThreadProjectAdoptFolder,
    dispatchThreadQuotaSwitch,
    dispatchThreadUserInputDismiss,
    dispatchThreadVisit,
    dispatchWorktreeCleanupRecord,
    getQuotaSwitchOffer,
    planThreadDelete,
    recordSubagentFollowup,
    switchQuotaAndContinue,
    validateQuestionAttachments,
  } = threads;
  const {
    cancelQueuedWaveSeats,
    dispatchDelegatedTaskRequest,
    dispatchDelegatedTaskResume,
    dispatchDelegatedTaskWakePolicy,
    dispatchRemoteDelegatedTaskComplete,
    dispatchRemoteDelegatedTaskStop,
    dispatchWaveRequest,
    dispatchWaveSeat,
    offerPausedTaskWake,
  } = delegation;
  const reads = makeOrchestratorReads(services);

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    const now = yield* DateTime.now;
    // The end of a run hands its accepted wakes on. A wake accepted only after that, and still
    // unread, stays the open delivery so it is sent again. Stop drops what its run left unread.
    const hostRunId = projection.messages.find((row) => row.id === command.messageId)?.runId;
    const hostEnded = projection.runs.some(
      (run) => run.id === hostRunId && delegatedTaskTerminalStatus(run.status) !== null,
    );
    const itemId = idAllocator.derive.userTurnItem({ messageId: command.messageId });
    const unreadAfterEnd =
      hostEnded &&
      projection.turnItems.some(
        (item) => item.id === itemId && item.runId === hostRunId && item.status === "pending",
      ) &&
      !projection.turnItems.some(
        (item) => item.runId === hostRunId && item.type === "run_interrupt_request",
      );
    const parentRunId = unreadAfterEnd
      ? undefined
      : yield* acceptDelegatedCompletionDelivery({
          command,
          events,
          projection,
          messageId: command.messageId,
          now,
        });
    if (parentRunId === undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
    return parentRunId;
  });

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: DispatchCommand,
    sideChatIds: ReadonlyArray<ThreadId>,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: {
        readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
        readonly reason: string;
      };
      readonly updateDelegatedCompletionOnlyRunId?: RunId;
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    let cancelUnsettledEffects:
      | {
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly reason: string;
        }
      | undefined;
    let updateDelegatedCompletionOnlyRunId: RunId | undefined;
    switch (command.type) {
      case "thread.worktree-cleanup.record":
        yield* dispatchWorktreeCleanupRecord(command, events);
        break;
      case "thread.create":
        cancelUnsettledEffects = yield* createThread(command, events, effects);
        break;
      case "thread.chief-of-staff.set":
        yield* dispatchChiefOfStaffSet(command, events);
        break;
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle":
        yield* dispatchThreadAutoSettle(command, events, effects);
        break;
      case "thread.delete":
        return yield* planThreadDelete(command, sideChatIds);
      case "thread.settle":
      case "thread.unsettle":
      case "thread.auto-settle.set":
      case "thread.active.reorder":
      case "thread.mark-unread":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.issue.link":
      case "thread.issue.unlink":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.metadata.update":
        cancelUnsettledEffects = yield* dispatchThreadMetadataUpdate(command, events, effects);
        break;
      case "thread.pull-request-watch.checks-reopen":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events);
        break;
      case "thread.quota.switch":
        yield* dispatchThreadQuotaSwitch(command, events, effects);
        break;
      case "message.dispatch": {
        yield* refuseNativeSubagentMessage(command);
        const dispatched = withoutGuestAttribution(command);
        cancelUnsettledEffects = yield* dispatchMessage(dispatched, events, effects);
        yield* recordSubagentFollowup(dispatched, events).pipe(mapDispatchError(command));
        break;
      }
      case "notification.delivery.accept":
        updateDelegatedCompletionOnlyRunId = yield* dispatchNotificationAccepted(command, events);
        break;
      case "prepared-run.release":
        yield* dispatchPreparedRunRelease(command, events, effects);
        break;
      case "prepared-run.progress":
        yield* dispatchPreparedRunProgress(command, events);
        break;
      case "prepared-run.fail":
        yield* dispatchPreparedRunFail(command, events);
        break;
      case "prepared-run.retry":
        yield* dispatchPreparedRunRetry(command, events, effects);
        break;
      case "runtime-request.respond":
        yield* dispatchRuntimeRequestRespond(command, events, effects);
        break;
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        yield* cancelQueuedWaveSeats(command, events, effects);
        if (command.holdQueue === true) {
          // Stop must still commit when a child can't be read, so a failed repair's
          // partial events are dropped.
          const repairEvents = yield* Ref.make(yield* Ref.get(events));
          const repaired = yield* Effect.exit(
            loadProjectionForCommand(command, ["subagents", "turnItems"], {
              turnItemTypes: ["subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
            }).pipe(
              Effect.flatMap((projection) =>
                cancelIdleOrphans({ command, events: repairEvents, projection }),
              ),
            ),
          );
          if (Exit.isSuccess(repaired)) yield* Ref.set(events, yield* Ref.get(repairEvents));
          else
            yield* Effect.logWarning("Stop could not cancel orphaned delegated follow-ups", {
              threadId: command.threadId,
              cause: repaired.cause,
            });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop": {
        const stopResult = yield* dispatchThreadStop(
          command,
          events,
          effects,
          command.onlyIfOwnedByTaskIds,
        );
        if (!stopResult.skipWaveSeatCancel) {
          cancelUnsettledEffects = stopResult.cancelUnsettledEffects;
          yield* cancelQueuedWaveSeats(command, events, effects);
        }
        break;
      }
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "queued-run.start":
      case "queue.resume":
        yield* dispatchQueueStart(command, events);
        break;
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel":
        yield* dispatchQueuedRunCancel(command, events);
        break;
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events, effects);
        break;
      case "run.output.submit":
        yield* dispatchRunOutputSubmit(command, events);
        break;
      case "runtime-request.delivery.fail":
        yield* dispatchRuntimeRequestDeliveryFail(command, events);
        break;
      case "thread.background-work.settle":
        yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.interrupt.unresponsive":
        yield* dispatchInterruptUnresponsive(command, events);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "wave.stop":
        yield* cancelQueuedWaveSeats(command, events, effects);
        break;
      case "wave.request":
        yield* dispatchWaveRequest(command, events, effects);
        break;
      case "wave.member.launch":
        yield* dispatchWaveSeat(command, events, effects);
        break;
      case "thread.delegatedTask.resume":
        yield* dispatchDelegatedTaskResume(command, events, effects);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.remote.complete":
        yield* dispatchRemoteDelegatedTaskComplete(command, events);
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.wake-policy":
        updateDelegatedCompletionOnlyRunId = yield* dispatchDelegatedTaskWakePolicy(
          command,
          events,
        );
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        updateDelegatedCompletionOnlyRunId =
          yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "secret_request.record":
        yield* dispatchSecretRequestRecord(command, events);
        break;
      default:
        return yield* dispatchUnsupported(command);
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(updateDelegatedCompletionOnlyRunId === undefined
        ? {}
        : { updateDelegatedCompletionOnlyRunId }),
    };
  });

  const validateCommandReceipt = Effect.fn("orchestrationV2.dispatch.validateReceipt")(function* (
    command: ReceiptCommand,
    receipt: CommandReceiptV2,
  ) {
    const dispatchThreadId = commandThreadId(command);
    if (
      receipt.threadId === dispatchThreadId &&
      command.type === "delegated_task.request" &&
      receipt.commandType.startsWith("delegated_task.request:sha256:")
    ) {
      if (receipt.commandType !== receiptType(command)) {
        return yield* reject(
          command,
          "invalid",
          "clientRequestId already identifies a task with different input.",
        );
      }
      return;
    }
    const expectedType = command.type === "message.dispatch" ? receiptType(command) : command.type;
    if (receipt.threadId !== dispatchThreadId || receipt.commandType !== expectedType) {
      return yield* new OrchestratorCommandIdConflictError({
        commandId: command.commandId,
        commandType: command.type,
        receiptCommandType: receipt.commandType,
        receiptThreadId: receipt.threadId,
        commandThreadId: dispatchThreadId,
      });
    }
  });
  const validateAcceptedCommandReceipt = Effect.fn(
    "orchestrationV2.dispatch.validateAcceptedReceipt",
  )(function* (command: ReceiptCommand, receipt: CommandReceiptV2) {
    yield* validateCommandReceipt(command, receipt);
    if (receipt.status === "rejected") {
      if (attachmentSendFingerprint(command) !== undefined) {
        const refusal = Option.getOrUndefined(decodeAttachmentRejection(receipt.error));
        if (refusal !== undefined) {
          return yield* refusal.reason === undefined
            ? new OrchestratorCommandRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                cause: refusal.cause,
              })
            : reject(command, refusal.reason, refusal.cause);
        }
      }
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: receipt.error ?? "Previously rejected.",
      });
    }
  });
  /**
   * Wakes owed after a command commits. A crash or interrupt can land between the commit and these,
   * so a replayed receipt runs them too. Each one rereads current state, so repeating it is safe.
   */
  const runCommittedFollowUps = Effect.fn("orchestrationV2.dispatch.committedFollowUps")(function* (
    command: ReceiptCommand,
    storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    if (
      command.type === "notification.delivery.accept" ||
      // A steer restart that settled a wake can reserve the next one for its siblings.
      ((command.type === "message.dispatch" ||
        command.type === "queued-message.promote-to-steer") &&
        storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (
      command.type === "delegated_task.wake-policy" ||
      command.type === "delegated_task.remote.complete" ||
      command.type === "delegated_task.completion-delivery.acknowledge" ||
      command.type === "delegated_task.completion-delivery.dispose"
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }
    if (
      command.type === "wave.member.launch" &&
      storedEvents.some(({ event }) => event.type === "wave.member.settled")
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }
    if (
      command.type === "subagent.stop" &&
      storedEvents.some(
        ({ event }) => event.type === "wave.member.settled" || event.type === "wake-group.updated",
      )
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (command.type === "wave.stop") {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (command.type === "delegated_task.wake-policy") {
      const { subagents } = yield* projectionStore
        .getThreadRecords(command.parentThreadId, ["subagents"], { subagentIds: [command.taskId] })
        .pipe(mapDispatchError(command));
      const task = subagents.find((task) => task.id === command.taskId);
      if (task !== undefined && decodeDelegatedTaskRow(task)._tag === "Paused")
        yield* offerPausedTaskWake(task);
    }
    if (
      command.type === "thread.delegatedTask.resume" ||
      command.type === "wave.stop" ||
      (command.type === "delegated_task.wake-policy" && command.observedPauseRunId !== undefined)
    ) {
      yield* mapDispatchError(command)(
        readCommandProjection(commandThreadId(command)).pipe(Effect.flatMap(cancelStaleTaskWakes)),
      );
    }
  });
  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: ReceiptCommand,
    receipt: CommandReceiptV2,
  ) {
    yield* validateAcceptedCommandReceipt(command, receipt);
    const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
      mapDispatchError(command),
    );
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* startNextQueuedRun(command.threadId, {
        userStarted: true,
        ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
      });
    }
    yield* runCommittedFollowUps(command, storedEvents);
    return {
      sequence: receipt.resultSequence,
      storedEvents,
      replayed: true,
    } satisfies OrchestratorV2DispatchResult;
  });

  const preflightQuestionAttachments: OrchestratorV2Shape["preflightQuestionAttachments"] =
    Effect.fn("Orchestrator.preflightQuestionAttachments")(function* (command, options) {
      const readReceipt = commandReceipts
        .getByCommandId(command.commandId)
        .pipe(mapDispatchError(command));
      const receipt = yield* readReceipt;
      if (Option.isSome(receipt)) return yield* replayCommandReceipt(command, receipt.value);
      if (options?.receiptOnly) return undefined;
      const eligibility = yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(
          mapDispatchError(command),
          Effect.flatMap((context) => validateQuestionAttachments(command, context)),
          Effect.andThen(
            Effect.gen(function* () {
              const existing = Object.values(command.attachmentsByQuestionId ?? {})
                .flat()
                .filter((attachment) => !attachmentIsPendingUpload(attachment));
              if (existing.length === 0) return;
              const owned = new Set(
                yield* projectionStore
                  .getThreadAttachmentIds(command.threadId, { includeShownByLiveFork: true })
                  .pipe(mapDispatchError(command)),
              );
              if (existing.some((attachment) => !owned.has(attachment.id))) {
                return yield* new OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Each existing attachment must belong to the responding thread.",
                });
              }
            }),
          ),
          Effect.result,
        );
      // The answer can commit while the pending request is being read.
      const concurrentReceipt = yield* readReceipt;
      if (Option.isSome(concurrentReceipt)) {
        return yield* replayCommandReceipt(command, concurrentReceipt.value);
      }
      if (Result.isFailure(eligibility)) return yield* eligibility.failure;
      return undefined;
    });

  const replayDelegatedTaskRequest: OrchestratorV2Shape["replayDelegatedTaskRequest"] = Effect.fn(
    "Orchestrator.replayDelegatedTaskRequest",
  )(function* (parentThreadId, commandId, delegationFingerprint) {
    const command = {
      type: "delegated_task.request" as const,
      commandId,
      parentThreadId,
      ...(delegationFingerprint === undefined ? {} : { delegationFingerprint }),
    };
    return yield* threadDispatch.withLock(
      parentThreadId,
      Effect.gen(function* () {
        const receipt = yield* commandReceipts
          .getByCommandId(commandId)
          .pipe(mapDispatchError(command));
        return Option.isSome(receipt)
          ? yield* replayCommandReceipt(command, receipt.value)
          : undefined;
      }),
    );
  });

  const measureAdmission: typeof withCommandMetrics = (effect, command) =>
    withCommandMetrics(effectOutbox.withAdmission(effect), command);

  /** `sideChatIds` are the live side chats a delete cascades to, read under their locks. */
  const dispatchWithReceiptEffect = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: DispatchCommand,
    sideChatIds: ReadonlyArray<ThreadId> = [],
    cancelledTask?: OrchestrationV2Subagent,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    if (command.type === "wave.request" && eventSink.waves !== undefined) {
      const existing = yield* mapDispatchError(command)(
        eventSink.waves.find(command.parentThreadId, {
          clientRequestId: command.clientRequestId,
        }),
      );
      if (existing !== undefined && existing.request_fingerprint !== command.fingerprint) {
        return yield* reject(
          command,
          "invalid",
          "clientRequestId already identifies a wave with different input.",
        );
      }
      if (existing !== undefined || command.manifest === undefined) {
        return {
          sequence: yield* mapDispatchError(command)(
            eventSink.latestSequence({ threadId: command.parentThreadId }),
          ),
          storedEvents: [],
          ...(existing === undefined
            ? {}
            : {
                replayed: true as const,
                wave: {
                  waveId: existing.wave_id,
                  memberCount: existing.total_members,
                  ...(existing.empty_context_fork === 1
                    ? { warnings: [DELEGATED_FORK_EMPTY] }
                    : {}),
                },
              }),
        };
      }
    }

    // Intake can discard this attempt's copies only while commitCommand has not started.
    const beforeCommit = (error: OrchestratorV2Error) =>
      error._tag === "OrchestratorDispatchError" &&
      (command.type === "queued-run.edit" ||
        (command.type === "runtime-request.respond" &&
          command.attachmentsByQuestionId !== undefined))
        ? new OrchestratorCommandRejectedError({
            commandId: error.commandId,
            commandType: error.commandType,
            cause: error.cause,
          })
        : error;
    const existingReceipt = yield* commandReceipts
      .getByCommandId(command.commandId)
      .pipe(mapDispatchError(command), Effect.mapError(beforeCommit));

    if (Option.isSome(existingReceipt)) {
      return yield* replayCommandReceipt(command, existingReceipt.value);
    }

    if (
      (command.type === "queued-run.start" ||
        command.type === "queue.resume" ||
        command.type === "queued-message.promote-to-steer" ||
        (command.type === "thread.pull-request-watch.sync" && command.wake !== undefined)) &&
      (yield* effectOutbox.draining.pipe(mapDispatchError(command)))
    ) {
      return yield* reject(
        command,
        "busy",
        "New work stays deferred while the server is draining.",
      );
    }

    // Recheck under the lock; the user may have raised modes since sender preflight.
    const limit = yield* DispatchModeLimit;
    if (limit !== undefined) {
      // Fork sources are unlocked; validate the modes copied by their dispatch.
      const threadId = commandThreadId(command);
      const shell = yield* projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (shell !== null) yield* refuseAboveDispatchModeLimit(command, threadId, shell);
    }

    // The run-end release can lag behind a new send; start the queue first so the send waits behind it.
    // A restart continuation resumes the ended run, so it must not be overtaken by the queue.
    // A steer follow-up takes its place first and starts the queue after it commits. A send that
    // beats the run-end reaction places the ended run's unread steers before it starts anything.
    if (
      command.type === "message.dispatch" &&
      command.restartContinuationOfRunId === undefined &&
      command.usageLimitContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      command.steerFollowUpAfterRunOrdinal === undefined &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "defer_start") &&
      !(yield* effectOutbox.hasUnsettledSteer(command.threadId).pipe(mapDispatchError(command)))
    ) {
      yield* mapDispatchError(command)(
        requeueUnreadSteers(command.threadId).pipe(
          Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        ),
      );
    }

    if (command.type === "thread.delete") {
      const thread = yield* findThread(command.threadId);
      if (
        thread?.worktreeCleanupState?.status === "pending" &&
        (limit !== undefined ||
          thread.lineage.parentThreadId !== null ||
          thread.launchedByThreadId === undefined ||
          isActiveChiefOfStaff(yield* findThread(thread.launchedByThreadId)))
      ) {
        return yield* reject(
          command,
          "busy",
          "Finish worktree cleanup before deleting the thread.",
        );
      }
    }

    const plan = yield* dispatchOnce(command, sideChatIds).pipe(
      Effect.filterOrFail(
        (planned) =>
          planned.events.length > 0 ||
          command.idleCompactionSource !== undefined ||
          isUnobservedAcknowledgement(command) ||
          command.type === "run.output.submit" ||
          command.type === "delegated_task.wake-policy" ||
          command.type === "thread.quota.switch" ||
          command.type === "thread.background-work.settle" ||
          // A stale visit changes no read state.
          command.type === "thread.visit" ||
          // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
          command.type === "thread.pull-request-watch.checks-reopen" ||
          command.type === "thread.interrupt.unresponsive" ||
          // A repeated Stop can find the restart already cancelled and its interrupt still pending.
          (command.type === "run.interrupt" && planned.cancelUnsettledEffects !== undefined) ||
          command.type === "thread.stop" ||
          command.type === "subagent.stop" ||
          command.type === "wave.stop" ||
          command.type === "wave.member.launch" ||
          // A secret card may have already reached a terminal status.
          command.type === "secret_request.record" ||
          (command.type === "thread.delete" && command.onlyIfUnused === true),
        () => reject(command, "invalid", "Command produced no domain events."),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // Infrastructure failures leave the command undecided. Recovery reuses its ID.
          if (
            (cause._tag === "OrchestratorProjectionError" &&
              !isProjectionStoreThreadNotFoundError(cause.cause)) ||
            (cause._tag === "OrchestratorDispatchError" && cause.reason === undefined)
          )
            return yield* beforeCommit(cause);
          // Maintenance and cleanup progress/completion can retry the same receipt after a transient failure.
          if (
            command.idleCompactionSource !== undefined ||
            command.type === "thread.worktree-cleanup.record"
          )
            return yield* cause;
          // Refusals depend on modes or an open question the user can change; a recorded rejection
          // would block the retry.
          if (
            command.type === "thread.quota.switch" ||
            command.type === "wave.member.launch" ||
            (command.type === "message.dispatch" &&
              command.usageLimitContinuationOfRunId !== undefined) ||
            (command.type === "thread.delegatedTask.resume" && command.automatic === true) ||
            cause._tag === "OrchestratorThreadAboveModeLimitError" ||
            cause._tag === "OrchestratorSteerBlockedByQuestionError"
          ) {
            return yield* cause;
          }
          const rejectedAt = yield* DateTime.now;
          const receipt = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: receiptType(command),
              rejectedAt,
              error: receiptError(command, cause),
            })
            .pipe(mapDispatchError(command), Effect.mapError(beforeCommit));
          yield* validateCommandReceipt(command, receipt);
          if (receipt.status === "rejected") return yield* beforeCommit(cause);
          return yield* cause;
        }),
      ),
    );

    if (plan.events.length === 0 && plan.effects.length === 0 && cancelledTask === undefined) {
      if (
        command.type === "thread.quota.switch" ||
        command.type === "wave.member.launch" ||
        command.idleCompactionSource !== undefined
      ) {
        // A deferred dispatch must leave its command ID available for the next event.
        return {
          sequence: yield* mapDispatchError(command)(
            eventSink.latestSequence({ threadId: commandThreadId(command) }),
          ),
          storedEvents: [],
        };
      }
      // A settle that ended nothing still records its receipt: a replayed Stop
      // effect then finds it instead of settling work that appeared since. A plan that cancels
      // effects commits below, so its receipt and cancellations land together.
      if (plan.cancelUnsettledEffects === undefined) {
        const { resultSequence, inserted } = yield* Effect.gen(function* () {
          const sequence = yield* eventSink.latestSequence({ threadId: commandThreadId(command) });
          const inserted = yield* commandReceipts.insertIfAbsent({
            commandId: command.commandId,
            threadId: commandThreadId(command),
            commandType: command.type,
            acceptedAt: yield* DateTime.now,
            resultSequence: sequence,
            status: "accepted",
            error: null,
          });
          return { resultSequence: sequence, inserted };
        }).pipe(mapDispatchError(command));
        if (!inserted) {
          const receipt = yield* mapDispatchError(command)(
            commandReceipts.getByCommandId(command.commandId),
          );
          if (Option.isNone(receipt)) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Conflicting receipt is not a thread command receipt.",
            });
          }
          return yield* replayCommandReceipt(command, receipt.value);
        }
        return {
          sequence: resultSequence,
          storedEvents: [],
        } satisfies OrchestratorV2DispatchResult;
      }
    }
    const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
    const committed = yield* eventSink
      .commitCommand({
        commandId: command.commandId,
        threadId: commandThreadId(command),
        commandType: receiptType(command),
        acceptedAt,
        events:
          cancelledTask === undefined
            ? plan.events
            : [
                ...plan.events,
                yield* makeSystemEvent({
                  type: "subagent.updated",
                  threadId: cancelledTask.threadId,
                  nodeId: cancelledTask.id,
                  occurredAt: cancelledTask.updatedAt,
                  payload: cancelledTask,
                }).pipe(mapDispatchError(command)),
              ],
        effects: plan.effects,
        ...(plan.cancelUnsettledEffects === undefined
          ? {}
          : { cancelUnsettledEffects: plan.cancelUnsettledEffects }),
        // A deletion also ends the work its side chats still owe.
        ...(command.type === "thread.delete" ? { cancelUnsettledThreadIds: sideChatIds } : {}),
        ...(plan.updateDelegatedCompletionOnlyRunId === undefined
          ? {}
          : { updateDelegatedCompletionOnlyRunId: plan.updateDelegatedCompletionOnlyRunId }),
      })
      .pipe(mapDispatchError(command));

    yield* validateAcceptedCommandReceipt(command, committed.receipt);
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* startNextQueuedRun(command.threadId, {
        userStarted: true,
        ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
      });
    }
    yield* runCommittedFollowUps(command, committed.storedEvents);
    if (
      command.type === "message.dispatch" &&
      (command.steerFollowUpOfRunId !== undefined ||
        command.steerFollowUpAfterRunOrdinal !== undefined)
    ) {
      yield* startNextQueuedRun(command.threadId, { latestRunEnded: true });
    }
    const createdWave = committed.storedEvents.find(
      ({ event }) => event.type === "wave.created",
    )?.event;
    return {
      sequence: committed.receipt.resultSequence,
      storedEvents: committed.storedEvents,
      ...(createdWave?.type !== "wave.created"
        ? {}
        : {
            wave: {
              waveId: createdWave.payload.waveId,
              memberCount: createdWave.payload.members.length,
              ...(createdWave.payload.contextForkPin === null
                ? { warnings: [DELEGATED_FORK_EMPTY] }
                : {}),
            },
          }),
      ...(committed.committed ? {} : { replayed: true as const }),
    } satisfies OrchestratorV2DispatchResult;
  }, measureAdmission);

  const {
    recoverDelegatedTasks,
    startTaskTimeouts,
    recoverDelegatedTask,
    cancelDelegatedTask: cancelUnderLocks,
    delegatedTaskResultPending,
  } = yield* makeDelegatedRecovery({
    ...base,
    ...core,
    ...delivery,
    ...queue,
    ...runControl,
    ...messages,
    ...threads,
    ...delegation,
  });

  // Recovery calls stopDescendants under both locks, before committing the thread-wide Stop.
  // Abort both steps together when the thread has moved on to a different task.
  const superseded = Symbol("superseded");
  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = (input) =>
    cancelUnderLocks({
      ...input,
      stopDescendants: Effect.fn("OrchestratorV2.stopTaskDescendants")(function* (
        dispatch: OrchestratorV2Shape["dispatch"],
      ) {
        const child = yield* projectionStore
          .getThreadRecords(input.command.threadId, ["runs", "messages"], {
            messageRoles: ["user"],
            delegatedTaskMessagesOnly: true,
          })
          .pipe(mapDispatchError(input.command));
        const monitors = new Set(
          child.messages
            .filter((message) => message.notification?.source.kind === "monitor")
            .map((message) => message.runId),
        );
        const current = latestExecutedRun(child.runs.filter((run) => !monitors.has(run.id)));
        if (current !== null) {
          const owner = resolveOwningDelegatedTask(current, {
            thread: child.thread,
            runs: child.runs,
            messages: child.messages,
          });
          if (owner !== input.taskId) return yield* Effect.fail(superseded);
        }
        yield* input.stopDescendants(dispatch);
      }),
    }).pipe(
      Effect.catchIf(
        (error): error is typeof superseded => error === superseded,
        () => Effect.void,
      ),
    );

  // Scoped child stops re-read parent tasks under both locks (parent first, then child).
  const dispatch: OrchestratorV2Shape["dispatch"] = Effect.fnUntraced(function* (command) {
    return yield* command.type === "thread.stop" && command.onlyIfOwnedByTaskIds !== undefined
      ? withSubagentParentLock(
          command.threadId,
          threadDispatch.withLock(command.threadId, dispatchWithReceiptEffect(command)),
        )
      : dispatchWithReceipt(command);
  });

  return OrchestratorV2.of({
    ...reads,
    findChiefOfStaffThreadId: Effect.fn("OrchestratorV2.findChiefOfStaffThreadId")(
      function (input) {
        return projectionStore
          .findChiefOfStaffThreadId(input)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listChiefOfStaffByProject: Effect.fn("OrchestratorV2.listChiefOfStaffByProject")(function () {
      return projectionStore
        .listChiefOfStaffByProject()
        .pipe(Effect.mapError(shellProjectionError));
    }),
    countActiveLaunchedByThreadId: Effect.fn("OrchestratorV2.countActiveLaunchedByThreadId")(
      function (threadId) {
        return projectionStore
          .countActiveLaunchedByThreadId(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    countActiveLaunchedByThreadIds: Effect.fn("OrchestratorV2.countActiveLaunchedByThreadIds")(
      function (threadIds) {
        return projectionStore
          .countActiveLaunchedByThreadIds(threadIds)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getStoppingRestart,
    resumeQueuedRun,
    resumeQueuedRuns,
    recoverDelegatedTasks,
    startTaskTimeouts,
    isTaskTimeoutClaimed: taskTimeouts.isClaimed,
    preflightQuestionAttachments,
    replayDelegatedTaskRequest,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    disposeDelegatedNotice: Effect.fn("OrchestratorV2.disposeDelegatedNotice")(function (input) {
      return threadDispatch
        .withLock(input.threadId, disposeDelegatedNotice(input))
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(
          Effect.flatMap((pending) =>
            pending
              ? Effect.succeed(true)
              : Effect.map(unscheduledContinuationRetryMs(run), (ms) => ms > 0),
          ),
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: run.threadId, cause }),
          ),
        );
      },
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return unscheduledContinuationRetryMs(run).pipe(
        Effect.flatMap(Effect.sleep),
        Effect.andThen(effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`)),
        Effect.ignore,
      );
    }),
    dispatch,
    hasOutstandingDelegationBarrier,
    getQuotaSwitchOffer,
    switchQuotaAndContinue,
    autoSwitchLimitRecovery,
    autoArmLimitRecovery,
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | CommandPolicyV2
  | CommandReceiptStoreV2
  | ContextHandoffServiceV2
  | EffectOutbox.EffectOutboxV2
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectStore.ProjectStoreV2
  | ProviderAdapterRegistryV2
  | ProviderSessionManagerV2
  | ProviderSwitchServiceV2
  | ProjectionStoreV2
  | RuntimePolicyV2
  | ServerSettings.ServerSettingsService
  | ThreadForkServiceV2
> = Layer.effect(OrchestratorV2, makeOrchestrator()).pipe(
  // Layers memoize by reference, so this is the tracker ThreadLaunchService holds workspaces in.
  Layer.provide(Layer.merge(ThreadCommandExecutor.layer, WorktreeSetupTracker.layer)),
);

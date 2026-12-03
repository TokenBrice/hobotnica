import { isDelegatedTaskLifecyclePaused } from "@hobotnica/shared/delegatedTaskLifecycle";
import {
  decodeDelegatedTaskRow,
  lifecycleHasActiveWork,
  encodeDelegatedTaskLifecycle,
  transitionDelegatedTask,
} from "./orchestrator/delegatedTaskReducer.ts";
import * as TaskTimeouts from "./TaskTimeouts.ts";
import { wakeGroupAdmissionError } from "./WakeGroups.ts";
import type { ThreadFindInput } from "./ThreadFind.ts";
import * as Cause from "effect/Cause";
import type {
  OrchestrationV2ThreadLinkMetadata,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
} from "@hobotnica/contracts";
import { latestExecutedRun } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  CommandId,
  isOrchestrationV2WorkActive,
  MessageId,
  type NodeId,
  type ModelSelection,
  OrchestrationV2Command,
  type OrchestrationV2LimitRecoveryUpdate,
  type QuotaSwitchInput,
  type QuotaSwitchOffer,
  type QuotaSwitchResult,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as KeyedLock from "../lib/KeyedLock.ts";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { backgroundWorkHoldsCompletion } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ProjectStore from "./ProjectStore.ts";
import { CommandPolicyV2, isActiveRun } from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import { ContextHandoffServiceV2, DELEGATED_FORK_EMPTY } from "./ContextHandoffService.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "./RestartBackgroundNote.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import { withoutGuestAttribution } from "./guestAttribution.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { withCommandMetrics } from "../observability/Metrics.ts";
import type { OrchestrationEffectRequestV2, PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import {
  ProjectionStoreV2,
  ProjectionStoreThreadNotFoundError,
  type ProjectionRecordField,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionRecordFilter,
  type ProjectionLimitRecoveryCandidate,
  type ProjectionRecords,
  type ProjectionCheckpointContext,
  type OlderSettledThreadsListing,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type OlderSettledThreadsQuery,
  type ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { delegatedTaskProgress } from "@hobotnica/provider-core/server/subagentProjection";
import { ThreadForkServiceV2 } from "./ThreadForkService.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import { QUOTA_SWITCH_COOLDOWN_MS } from "./QuotaRoutingService.ts";
import { attachmentIsPendingUpload } from "./AttachmentClaims.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorDomainEventStreamError,
  OrchestratorProjectionError,
  OrchestratorV2Error,
} from "./orchestrator/errors.ts";
import {
  type DelegationReceiptCommand,
  type ObservedQuotaFailure,
  type OrchestratorDispatchCommand,
  type OrchestratorV2DispatchResult,
  type RuntimeResponseCommand,
  commandThreadId,
  delegatedTaskTerminalStatus,
  delegatedTasksStopEffect,
  isLiveRun,
  metadataUpdateContinuation,
  queuedRunModelSelection,
  usageLimitHoldsQueue,
  worktreeSetupPending,
} from "./orchestrator/helpers.ts";
import { acquireOrchestratorServices, type ReceiptDispatch } from "./orchestrator/context.ts";
import { makeOrchestratorCore } from "./orchestrator/core.ts";
import { makeCompletionDelivery } from "./orchestrator/completionDelivery.ts";
import { makeQueuedRuns } from "./orchestrator/queuedRuns.ts";
import { makeRunControl } from "./orchestrator/runControl.ts";
import { makeMessageDispatch } from "./orchestrator/messageDispatch.ts";
import { makeThreadCommands } from "./orchestrator/threadCommands.ts";
import { makeDelegatedTasks } from "./orchestrator/delegatedTasks.ts";

export {
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorDomainEventStreamError,
  OrchestratorProjectionError,
  OrchestratorProviderAdapterError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorV2Error,
  isStoredEventStreamOverflow,
} from "./orchestrator/errors.ts";
export {
  type OrchestratorV2DispatchResult,
  providerTurnForRun,
  shouldPrepareLegacyImportHandoff,
} from "./orchestrator/helpers.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);

type WaveCoordinatorService = Effect.Success<typeof WaveCoordinator.make>;
type WaveLookup = {
  readonly wave: NonNullable<Effect.Success<ReturnType<WaveCoordinatorService["find"]>>>;
  readonly members: Effect.Success<ReturnType<WaveCoordinatorService["members"]>>;
};

export interface OrchestratorV2Shape {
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
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly restartContinuationPending: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  /** Declined continuations emit no thread event; this still wakes waiters. */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly hasOutstandingDelegationBarrier: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorV2Error>;
  readonly dispatch: (
    command: OrchestratorDispatchCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  readonly latestThreadEventSequence: Effect.Effect<number, OrchestratorV2Error>;
  readonly getQuotaSwitchOffer: (
    threadId: ThreadId,
  ) => Effect.Effect<QuotaSwitchOffer, OrchestratorV2Error>;
  readonly switchQuotaAndContinue: (
    input: QuotaSwitchInput & ObservedQuotaFailure,
  ) => Effect.Effect<QuotaSwitchResult, OrchestratorV2Error>;
  readonly autoSwitchLimitRecovery: (
    input: ProjectionLimitRecoveryCandidate,
  ) => Effect.Effect<boolean, OrchestratorV2Error>;
  readonly autoArmLimitRecovery: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  readonly searchThreadStream: (
    input: ThreadFindInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly searchThread: (
    input: ThreadFindInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "work",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestratorV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, OrchestratorProjectionError>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    OrchestratorV2Error
  >;
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getAssistantMessageItem: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<
    (OrchestrationV2TurnItem & { readonly delegatedHistory?: true }) | null,
    OrchestratorV2Error
  >;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, OrchestratorV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, OrchestratorV2Error>;
  readonly getWave: (
    threadId: ThreadId,
    waveId: string,
  ) => Effect.Effect<WaveLookup | undefined, OrchestratorProjectionError>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, OrchestratorV2Error>;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: Parameters<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>[1],
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    OrchestratorV2Error
  >;
  readonly countThreads: () => Effect.Effect<number, OrchestratorV2Error>;
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    OrchestratorV2Error
  >;
  readonly listActiveThreads: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, OrchestratorV2Error>;
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>,
    OrchestratorV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, OrchestratorV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, OrchestratorV2Error>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  /** Events arrive projected for the wire and shared by every subscriber; never mutate them. */
  readonly streamRunLedgerChanges: EventSinkV2["Service"]["streamRunLedgerChanges"];
  readonly streamStoredEventsFrom: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  "hobotnica/orchestration-v2/Orchestrator/OrchestratorV2",
) {}
/** How long automatic settlement waits for a queued turn to start. */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;

// A later command for the first message would leave the new thread committed with no run,
// and every client would show it idle until that command landed.
function threadCreateInitialMessage(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: command.modelSelection,
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

// Startup recovery settles whatever is still missed after this window.
const parentTaskSyncRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

function autoQuotaSwitchCommandId(runId: RunId, target: ModelSelection) {
  const options = target.options?.map(({ id, value }) => [id, value]).toSorted() ?? [];
  return CommandId.make(
    `limit-switch:${runId}:${JSON.stringify([target.instanceId, target.model, options])}`,
  );
}
const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const services = yield* acquireOrchestratorServices;
  const {
    eventSink,
    commandReceipts,
    idAllocator,
    worktreeSetupTracker,
    projectionStore,
    wakeGroups,
    taskTimeouts,
    scope,
    effectOutbox,
    providerSessions,
    threadDispatch,
  } = services;
  // Defined below the modules; forwarding keeps the call-time lookup the single closure had.
  const receiptDispatch: ReceiptDispatch = {
    dispatchWithReceiptEffect: (...args) => dispatchWithReceiptEffect(...args),
  };
  const baseContext = { ...services, ...receiptDispatch };
  const coreContext = { ...baseContext, ...makeOrchestratorCore(baseContext) };
  const deliveryContext = { ...coreContext, ...makeCompletionDelivery(coreContext) };
  const queueContext = { ...deliveryContext, ...makeQueuedRuns(deliveryContext) };
  const runControlContext = { ...queueContext, ...makeRunControl(queueContext) };
  const messageContext = { ...runControlContext, ...makeMessageDispatch(runControlContext) };
  const threadContext = { ...messageContext, ...makeThreadCommands(messageContext) };
  const delegationContext = { ...threadContext, ...makeDelegatedTasks(threadContext) };
  const {
    acceptDelegatedCompletionDelivery,
    appOwnedSubagentParentThreadId,
    awaitsRestartContinuation,
    cancelIdleOrphans,
    cancelQueuedWaveSeats,
    cancelStaleTaskWakes,
    childAwaitsRestartContinuation,
    dispatchBackgroundWorkSettle,
    dispatchDelegatedTaskCompletionDeliveryResolution,
    dispatchDelegatedTaskRequest,
    dispatchDelegatedTaskResume,
    dispatchDelegatedTaskWakePolicy,
    dispatchInterruptUnresponsive,
    dispatchMessage,
    dispatchPreparedRunFail,
    dispatchPreparedRunProgress,
    dispatchPreparedRunRelease,
    dispatchPreparedRunRetry,
    dispatchProviderSessionDetach,
    dispatchPullRequestWatchSync,
    dispatchQueuedMessagePromoteToSteer,
    dispatchQueuedRunCancel,
    dispatchQueuedRunEdit,
    dispatchQueuedRunReorder,
    dispatchRemoteDelegatedTaskComplete,
    dispatchRemoteDelegatedTaskStop,
    dispatchRunInterrupt,
    dispatchRunOutputSubmit,
    dispatchRuntimeRequestDeliveryFail,
    dispatchRuntimeRequestRespond,
    dispatchSecretRequestRecord,
    dispatchSubagentStop,
    dispatchThreadCreate,
    dispatchThreadFork,
    dispatchThreadMutation,
    dispatchThreadProjectAdoptFolder,
    dispatchThreadStop,
    dispatchThreadUserInputDismiss,
    dispatchThreadVisit,
    dispatchWaveRequest,
    dispatchWaveSeat,
    dispatchWithReceipt,
    emit,
    finalizeAppOwnedSubagent,
    finalizeDelegatedCompletionDelivery,
    findThread,
    getProjectionWithPendingEvents,
    hasOutstandingDelegationBarrier,
    isUnobservedAcknowledgement,
    limitRecoveryParentIsOpen,
    loadProjectionForCommand,
    makeSystemEvent,
    mapDispatchError,
    offerChildTaskDeliveries,
    offerDelegatedCompletionDeliveries,
    offerDelegatedCompletionDelivery,
    offerPausedTaskWake,
    parentStopIsStoppingChild,
    planWakeGroupSettlement,
    progressAfterTurn,
    quotaSwitchCandidates,
    readCommandProjection,
    recordSubagentFollowup,
    refuseAboveDispatchModeLimit,
    refuseNativeSubagentMessage,
    releaseUnattendedHolds,
    requeueUnreadSteers,
    resumeQueuedRun,
    resumeQueuedRuns,
    retryContinuationStart,
    startNextQueuedRun,
    stopReachedRun,
    validateQuestionAttachments,
    withSubagentParentLock,
    writeSystemEvents,
  } = delegationContext;

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    const now = yield* DateTime.now;
    const parentRunId = yield* acceptDelegatedCompletionDelivery({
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
    command: OrchestratorDispatchCommand,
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
      case "thread.worktree-cleanup.record": {
        const invalid = (cause: string) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          });
        const owner = yield* appOwnedSubagentParentThreadId(command.threadId).pipe(
          mapDispatchError(command),
        );
        if (owner !== command.parentThreadId)
          return yield* invalid("The target is not this caller's app-owned child.");
        const shell = yield* projectionStore
          .getThreadShell(command.threadId)
          .pipe(mapDispatchError(command));
        if (
          shell === null ||
          shell.worktreePath !== command.expectedWorktreePath ||
          shell.branch !== command.expectedBranch ||
          shell.linkOrigin !== undefined ||
          shell.delegatedFrom !== undefined
        )
          return yield* invalid("The child workspace changed.");
        const { worktreeCleanupState: previous } = shell;
        if (
          (previous === undefined && command.state.status !== "pending") ||
          previous?.status === "completed" ||
          (previous !== undefined &&
            (previous.root !== command.state.root ||
              previous.deleteBranch !== command.state.deleteBranch))
        ) {
          return yield* invalid("The cleanup state changed.");
        }
        const { subagents: parentTasks } = yield* projectionStore
          .getThreadRecords(command.parentThreadId, ["subagents"])
          .pipe(mapDispatchError(command));
        if (
          parentTasks.some((task) => {
            if (task.childThreadId !== command.threadId) return false;
            const lifecycle = decodeDelegatedTaskRow(task);
            if (lifecycle._tag !== "Unrecognized") return lifecycle._tag !== "Settled";
            // Legacy rows can retain a resumable pause even in a terminal status.
            const { status, workState, cancelledRunId, pause } = lifecycle.raw;
            return (
              workState === "paused" ||
              status === "idle" ||
              isOrchestrationV2WorkActive(status) ||
              (cancelledRunId === undefined &&
                pause?.canContinueInSession === true &&
                pause.remainingContinuations > 0)
            );
          })
        )
          return yield* invalid("The parent still has a paused or active task for this child.");
        const records = yield* projectionStore
          .getThreadRecords(command.threadId, [
            "runs",
            "runtimeRequests",
            "subagents",
            "providerSessions",
          ])
          .pipe(mapDispatchError(command));
        if (
          shell.activeRunId !== null ||
          (shell.activityRunStatus ?? null) !== null ||
          (shell.pendingOperatorActionCount ?? 0) > 0 ||
          (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
          shell.pendingRuntimeRequest !== null ||
          records.runs.some(
            ({ status }) =>
              status === "queued" ||
              status === "preparing" ||
              status === "starting" ||
              status === "running" ||
              status === "waiting",
          ) ||
          records.runtimeRequests.some(({ status }) => status === "pending") ||
          records.subagents.some((task) => lifecycleHasActiveWork(decodeDelegatedTaskRow(task))) ||
          (yield* effectOutbox
            .hasUnsettledWork(command.threadId)
            .pipe(mapDispatchError(command))) ||
          (yield* worktreeSetupTracker.workspaceIsHeld(command.threadId)) ||
          (yield* Effect.filter(records.providerSessions, ({ id }) => providerSessions.isLive(id)))
            .length > 0
        ) {
          return yield* invalid("The child still has active or pending work.");
        }
        yield* emit(
          events,
          command,
        )({
          type: "thread.worktree-cleanup.updated",
          threadId: command.threadId,
          occurredAt: yield* DateTime.now,
          payload: { worktreeCleanupState: command.state },
        });
        break;
      }
      case "thread.create": {
        yield* dispatchThreadCreate(command, events);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(
            withoutGuestAttribution(initialMessage),
            events,
            effects,
          );
        }
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle": {
        // Recheck live state; changes and explicit overrides take precedence over the sweep snapshot.
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        if (
          thread.settledOverride !== null ||
          thread.autoSettleDisabledAt != null ||
          DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt) ||
          (command.observedSequence !== undefined &&
            (yield* eventSink
              .latestSequence({ threadId: command.threadId })
              .pipe(mapDispatchError(command))) > command.observedSequence)
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} changed before automatic settlement.`,
          });
        }
        // The completion reaction starts or holds the queue just after a run ends; settling
        // first would cancel an automatic wake it was about to start.
        const { runs } = yield* loadProjectionForCommand(command, ["runs"]);
        const endedAt = latestExecutedRun(runs)?.completedAt;
        if (
          endedAt != null &&
          runs.some((run) => run.status === "queued") &&
          Math.abs(DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(endedAt)) <
            QUEUED_TURN_START_GRACE_MS
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} has a queued run that may still start.`,
          });
        }
        yield* dispatchThreadMutation(
          {
            type: "thread.settle",
            commandId: command.commandId,
            threadId: command.threadId,
            ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
          },
          events,
          effects,
        );
        break;
      }
      case "thread.delete": {
        const now = yield* DateTime.now;
        const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
          deletion: typeof command,
        ) {
          const projection = yield* projectionStore
            .getThreadRecords(deletion.threadId, [
              "runs",
              "attempts",
              "nodes",
              "runtimeRequests",
              "subagents",
              "providerSessions",
            ])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
              ),
            );
          return yield* mapDispatchError(command)(
            planThreadDeletion({
              command: deletion,
              projection,
              attachmentIds: yield* projectionStore
                .getThreadAttachmentIds(deletion.threadId)
                .pipe(mapDispatchError(command)),
              now,
              idAllocator,
            }),
          );
        });
        // Checked under the thread lock: a message sent since the client looked keeps the thread.
        if (command.onlyIfUnused === true) {
          const usage = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs", "messages"])
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (usage.runs.length > 0 || usage.messages.length > 0) {
            return { events: [], effects: [] };
          }
        }
        // The dispatch wrapper holds each side chat's lock, so none can commit after this plan.
        const plans = [
          yield* planDeletion(command),
          ...(yield* Effect.forEach(sideChatIds, (threadId) =>
            planDeletion({
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            }),
          )),
        ];
        return {
          events: plans.flatMap((plan) => plan.events),
          effects: plans.flatMap((plan) => plan.effects),
          // A continuation would hold off the purge, and a late title would bring text back.
          cancelUnsettledEffects: {
            effectTypes: ["provider-runtime.continue", "thread-title.generate"],
            reason: "Thread deleted.",
          },
        };
      }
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
      case "thread.metadata.update": {
        const continuation = metadataUpdateContinuation(command);
        if (continuation !== undefined) yield* refuseNativeSubagentMessage(command);
        yield* dispatchThreadMutation(command, events, effects);
        if (continuation !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
          yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
        }
        break;
      }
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
      case "thread.quota.switch": {
        const context = yield* quotaSwitchCandidates(command.threadId, command);
        const candidate = context?.eligible[0];
        if (context === null || candidate === undefined) break;
        const { run, now, requiredPolicy } = context;
        const recovery = run.quotaRecovery;
        yield* dispatchMessage(
          {
            type: "message.dispatch",
            commandId: command.commandId,
            threadId: command.threadId,
            messageId: MessageId.make(`quota-switch:${command.commandId}`),
            usageLimitContinuationOfRunId: run.id,
            text: "Continue where you left off.",
            modelSelection: candidate.selection,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            quotaSwitch: {
              recovery: {
                originalFailedRunId: recovery?.originalFailedRunId ?? run.id,
                visitedSelections: [
                  ...(recovery?.visitedSelections ?? [run.modelSelection]),
                  candidate.selection,
                ],
                visitedBuckets: [
                  ...new Set([
                    ...(recovery?.visitedBuckets ?? []),
                    ...(candidate.sourceBucket === undefined ? [] : [candidate.sourceBucket]),
                    candidate.bucket,
                  ]),
                ],
                nextEligibleSwitchAt: now + QUOTA_SWITCH_COOLDOWN_MS,
              },
              ...(requiredPolicy === undefined ? {} : { requiredPolicy }),
            },
          },
          events,
          effects,
        );
        break;
      }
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
        yield* dispatchPreparedRunRetry(command, events);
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
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        yield* cancelQueuedWaveSeats(command, events, effects);
        break;
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "queued-run.start":
      case "queue.resume": {
        const projection = yield* loadProjectionForCommand(
          command,
          ["runs", "turnItems", "providerSessions", "messages"],
          { turnItemTypes: ["error"], messageRoles: ["user"] },
        );
        if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is not active.`,
          });
        }
        const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
        const selectedRun =
          selectedRunId === undefined
            ? undefined
            : projection.runs.find((run) => run.id === selectedRunId && run.status === "queued");
        if (selectedRunId !== undefined) {
          const selectedMessage = projection.messages.find(
            (message) => message.id === selectedRun?.userMessageId,
          );
          if (
            selectedRun === undefined ||
            selectedMessage === undefined ||
            selectedMessage.delegatedCompletion !== undefined ||
            selectedMessage.notification !== undefined ||
            projection.runs.some(isActiveRun)
          ) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "A queued user message can only be sent now while the thread is stopped.",
            });
          }
        }
        const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
        if (
          usageLimitHoldsQueue(
            projection,
            nextRun === undefined
              ? projection.thread.providerInstanceId
              : queuedRunModelSelection(projection, nextRun).instanceId,
          )
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Continue the limited thread before resuming its queue.",
          });
        }
        if (worktreeSetupPending(projection)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Retry worktree setup or choose a workspace before resuming the queue.",
          });
        }
        const now = yield* DateTime.now;
        const queued = projection.runs.filter((run) => run.status === "queued");
        for (const run of queued) {
          yield* emit(
            events,
            command,
          )({
            type: "run.updated",
            threadId: command.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, queueHeld: false },
          });
        }
        if (queued.length === 0) {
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
        break;
      }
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
    command: OrchestrationV2ServerCommand | DelegationReceiptCommand,
    receipt: CommandReceiptV2,
  ) {
    const dispatchThreadId = commandThreadId(command);
    if (receipt.threadId !== dispatchThreadId || receipt.commandType !== command.type) {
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
  )(function* (
    command: OrchestrationV2ServerCommand | DelegationReceiptCommand,
    receipt: CommandReceiptV2,
  ) {
    yield* validateCommandReceipt(command, receipt);
    if (receipt.status === "rejected") {
      return yield* new OrchestratorCommandPreviouslyRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        detail: receipt.error ?? "Previously rejected.",
      });
    }
  });
  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: OrchestrationV2ServerCommand | DelegationReceiptCommand,
    receipt: CommandReceiptV2,
  ) {
    yield* validateAcceptedCommandReceipt(command, receipt);
    const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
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
  )(function* (parentThreadId, commandId) {
    const command = { type: "delegated_task.request" as const, commandId, parentThreadId };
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

  /** `sideChatIds` are the live side chats a delete, archive, or unarchive cascades to, read under their locks. */
  const dispatchWithReceiptEffect = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: OrchestratorDispatchCommand,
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
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "clientRequestId already identifies a wave with different input.",
        });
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

    const existingReceipt = yield* commandReceipts.getByCommandId(command.commandId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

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
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "New work stays deferred while the server is draining.",
      });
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
      if (thread?.worktreeCleanupState?.status === "pending") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "Finish worktree cleanup before deleting the thread.",
        });
      }
    }

    const plan = yield* dispatchOnce(command, sideChatIds).pipe(
      Effect.filterOrFail(
        (planned) =>
          planned.events.length > 0 ||
          command.idleCompactionSource !== undefined ||
          isUnobservedAcknowledgement(command) ||
          command.type === "delegated_task.wake-policy" ||
          command.type === "thread.quota.switch" ||
          command.type === "thread.background-work.settle" ||
          // A stale visit changes no read state.
          command.type === "thread.visit" ||
          // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
          command.type === "thread.pull-request-watch.checks-reopen" ||
          command.type === "thread.interrupt.unresponsive" ||
          command.type === "thread.stop" ||
          command.type === "subagent.stop" ||
          command.type === "wave.stop" ||
          command.type === "wave.member.launch" ||
          // A secret card may have already reached a terminal status.
          command.type === "secret_request.record" ||
          (command.type === "thread.delete" && command.onlyIfUnused === true),
        (_planned) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Command produced no domain events.",
          }),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // Maintenance and cleanup progress/completion can retry the same receipt after a transient failure.
          if (
            command.idleCompactionSource !== undefined ||
            command.type === "thread.worktree-cleanup.record"
          )
            return yield* cause;
          // Refusals depend on modes the user can change; a recorded rejection would block the retry.
          if (
            command.type === "thread.quota.switch" ||
            command.type === "wave.member.launch" ||
            (command.type === "thread.delegatedTask.resume" && command.automatic === true) ||
            cause._tag === "OrchestratorThreadAboveModeLimitError"
          ) {
            return yield* cause;
          }
          const rejectedAt = yield* DateTime.now;
          const receipt = yield* eventSink
            .commitRejectedCommand({
              commandId: command.commandId,
              threadId: commandThreadId(command),
              commandType: command.type,
              rejectedAt,
              error:
                cause._tag === "OrchestratorDispatchError" &&
                cause.cause === wakeGroupAdmissionError
                  ? wakeGroupAdmissionError
                  : cause instanceof Error
                    ? cause.message
                    : String(cause),
            })
            .pipe(
              Effect.mapError(
                (receiptCause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: receiptCause,
                  }),
              ),
            );
          yield* validateCommandReceipt(command, receipt);
          if (
            (command.type === "queued-run.edit" ||
              (command.type === "runtime-request.respond" &&
                command.attachmentsByQuestionId !== undefined)) &&
            receipt.status === "rejected" &&
            cause._tag === "OrchestratorDispatchError"
          ) {
            return yield* new OrchestratorCommandRejectedError({
              commandId: cause.commandId,
              commandType: cause.commandType,
              cause: cause.cause,
            });
          }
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
      // effect then finds it instead of settling work that appeared since.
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
      }).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );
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
    const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
    const committed = yield* eventSink
      .commitCommand({
        commandId: command.commandId,
        threadId: commandThreadId(command),
        commandType: command.type,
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
        ...(plan.updateDelegatedCompletionOnlyRunId === undefined
          ? {}
          : { updateDelegatedCompletionOnlyRunId: plan.updateDelegatedCompletionOnlyRunId }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause,
            }),
        ),
      );

    yield* validateAcceptedCommandReceipt(command, committed.receipt);
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    if (
      command.type === "notification.delivery.accept" ||
      // A steer restart that settled a wake can reserve the next one for its siblings.
      ((command.type === "message.dispatch" ||
        command.type === "queued-message.promote-to-steer") &&
        committed.storedEvents.some(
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
      command.type === "message.dispatch" &&
      (command.steerFollowUpOfRunId !== undefined ||
        command.steerFollowUpAfterRunOrdinal !== undefined)
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, { latestRunEnded: true }),
      );
    }

    if (
      command.type === "wave.member.launch" &&
      committed.storedEvents.some(({ event }) => event.type === "wave.member.settled")
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }
    if (
      command.type === "subagent.stop" &&
      committed.storedEvents.some(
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
          yield* threadDispatch
            .withLock(
              threadId,
              (run.status === "completed"
                ? releaseUnattendedHolds(threadId, run.id)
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
              ),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
              ),
            );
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
  // Filter run updates before buffering so blocked queue promotion does not retain unrelated tool bodies.
  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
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
            stored.event.payload.status === "rolled_back"),
      ),
      Stream.runForEach((stored) =>
        threadReactions.run(stored.event.threadId, handleRunUpdate(stored)),
      ),
      Effect.forkScoped,
    );

  yield* eventSink
    .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "provider-turn.updated" &&
          stored.event.payload.status === "running",
      ),
      Stream.runForEach(
        Effect.fn("Orchestrator.deliverDeferredSteers")(
          function* (stored) {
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
              .filter(
                (queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id,
              )
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              );
            for (const queued of pending) {
              yield* dispatchWithReceiptEffect({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(
                  `command:deferred-steer:${queued.id}:${run.id}:${turn.runAttemptId}`,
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
        ),
      ),
      Effect.forkScoped,
    );

  // A child whose run ends while its background tasks or its own subagents still run has no
  // result yet. When that work settles there is no run update to finalize it, so these events
  // do it. A roster counts when a task seen holding leaves it, since that may be one follow-up's.
  const holdingTaskIdsByProviderThread = new Map<string, ReadonlySet<string>>();
  const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
    const { event } = stored;
    if (event.type === "wave.settled") return true;
    if (event.type === "subagent.updated")
      return !lifecycleHasActiveWork(decodeDelegatedTaskRow(event.payload));
    if (event.type !== "provider-thread.updated") return false;
    const holding = new Set(
      (event.payload.pendingBackgroundTasks ?? [])
        .filter((task) => backgroundWorkHoldsCompletion([task]))
        .map((task) => task.taskId),
    );
    const previous = holdingTaskIdsByProviderThread.get(event.payload.id);
    if (holding.size > 0) holdingTaskIdsByProviderThread.set(event.payload.id, holding);
    else holdingTaskIdsByProviderThread.delete(event.payload.id);
    return previous !== undefined && [...previous].some((taskId) => !holding.has(taskId));
  };
  yield* Stream.merge(
    eventSink.stream({
      afterSequence: terminalEventsAfterSequence,
      eventType: "provider-thread.updated",
    }),
    Stream.merge(
      eventSink.stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "subagent.updated",
      }),
      eventSink.stream({ afterSequence: terminalEventsAfterSequence, eventType: "wave.settled" }),
    ),
  ).pipe(
    Stream.filter(settlesChildWork),
    Stream.runForEach((stored) =>
      threadReactions.run(stored.event.threadId, updateDelegatedParentTask(stored.event.threadId)),
    ),
    Effect.forkScoped,
  );

  const recoverDelegatedTasks = Effect.gen(function* () {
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
              ),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to reconcile wake groups during recovery", { cause }),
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
            threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)).pipe(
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
    function* (childThreadId: ThreadId, taskId?: NodeId) {
      if (yield* hasOutstandingDelegationBarrier(childThreadId)) return true;
      const child = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runs", "messages", "subagents", "providerThreads", "providerTurns", "attempts"],
        { messageRoles: ["user"] },
      );
      if (taskId !== undefined) {
        const runs = delegatedTaskRuns(child, taskId);
        const run = delegatedTaskResultRun(runs);
        if (
          run === undefined ||
          delegatedTaskTerminalStatus(run.status) === null ||
          delegatedTaskAwaitsWork(runs, child)
        )
          return true;
        return yield* childAwaitsRestartContinuation(runs, run);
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
      return yield* childAwaitsRestartContinuation(child.runs, progress.resultRun);
    },
    (effect, childThreadId, _taskId?) =>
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
        yield* threadDispatch.withLock(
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
          if (
            claimedRun === undefined ||
            (isLiveRun(claimedRun) && claimedRun.activeAttemptId !== timeout.attempt_id)
          ) {
            yield* taskTimeouts.disarm(timeout, now).pipe(mapDispatchError(command));
            return;
          }
        }
        if (
          timeout !== undefined &&
          task !== undefined &&
          (yield* parentStopIsStoppingChild(task, timeout.child_run_id).pipe(
            mapDispatchError(command),
          ))
        ) {
          if (
            stopTarget?.id === timeout.child_run_id &&
            stopTarget.activeAttemptId === timeout.attempt_id
          ) {
            // Keep the receipt key while recording why this Stop reached the child.
            yield* dispatchWithReceiptEffect({ ...command, reason: "Stopped with its parent." });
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
    if (parentStoppedTimeout !== undefined)
      yield* taskTimeouts
        .disarm(parentStoppedTimeout, yield* DateTime.now)
        .pipe(mapDispatchError(command));
    yield* readCommandProjection(input.parentThreadId).pipe(
      Effect.flatMap(cancelStaleTaskWakes),
      mapDispatchError(command),
    );
  });

  const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = (input) =>
    threadDispatch.withLock(input.parentThreadId, cancelDelegatedTaskUnderParentLock(input));

  const finishTimeoutClaim = Effect.fn("Orchestrator.finishTimeoutClaim")(function* (
    task: TaskTimeouts.TaskTimeoutAttempt,
  ) {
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
          commandId: CommandId.make(
            `command:system:execution-timeout:${taskId}:${task.attempt_id}`,
          ),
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
    const logFailure = (cause: unknown) =>
      Effect.logError("Failed to finish a delegated task timeout claim", { taskId, cause });
    yield* cancel.pipe(
      Effect.catch((initialError) =>
        Effect.logWarning("Retrying delegated task timeout claim finish after transient failure", {
          taskId,
          cause: initialError,
        }).pipe(
          Effect.andThen(Effect.sleep("100 millis")),
          Effect.andThen(
            cancel.pipe(
              Effect.retry({
                schedule: Schedule.exponential("200 millis").pipe(
                  Schedule.modifyDelay(({ duration }) =>
                    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                  ),
                ),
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
      yield* taskTimeouts.claimed.pipe(
        Effect.flatMap((tasks) => Effect.forEach(tasks, finishTimeoutClaim, { discard: true })),
        Effect.catch((cause) =>
          Effect.logError("Failed to recover delegated task timeout claims", { cause }),
        ),
      );
      yield* Effect.scoped(
        TaskTimeouts.runTimers(taskTimeouts, taskTimeouts.changed, finishTimeoutClaim),
      ).pipe(Effect.forkIn(scope));
    }),
  );

  const shellProjectionError = (cause: unknown) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

  const switchQuotaAndContinue: OrchestratorV2Shape["switchQuotaAndContinue"] = Effect.fn(
    "OrchestratorV2.switchQuotaAndContinue",
  )(function* (input) {
    const result = yield* withSubagentParentLock(
      input.threadId,
      threadDispatch.withLock(
        input.threadId,
        dispatchWithReceiptEffect({
          ...input,
          type: "thread.quota.switch",
        }),
      ),
    ).pipe(
      Effect.catchTags({
        OrchestratorProjectionError: (error) =>
          isProjectionStoreThreadNotFoundError(error.cause)
            ? Effect.succeed(null)
            : Effect.fail(error),
      }),
    );
    const accepted = result?.storedEvents.some(
      ({ event }) =>
        event.type === "run.created" &&
        event.payload.quotaSwitch === true &&
        event.payload.usageLimitContinuationOfRunId === input.expectedRunId &&
        modelSelectionsEqual(event.payload.modelSelection, input.target),
    );
    return { status: accepted ? "accepted" : "stale-offer" };
  });

  return OrchestratorV2.of({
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
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false));
      },
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore);
    }),
    dispatch: dispatchWithReceipt,
    hasOutstandingDelegationBarrier,
    latestThreadEventSequence: eventSink
      .latestSequence()
      .pipe(Effect.mapError(shellProjectionError)),
    getQuotaSwitchOffer: Effect.fn("OrchestratorV2.getQuotaSwitchOffer")(function* (threadId) {
      const context = yield* quotaSwitchCandidates(threadId);
      if (context === null || context.eligible.length === 0) return null;
      return {
        expectedRunId: context.run.id,
        sourceSelection: context.run.modelSelection,
        targets: context.eligible.map(({ selection, quota }) => ({
          selection,
          quota: quota === "available" ? ("confirmed" as const) : ("unknown" as const),
        })),
      };
    }),
    switchQuotaAndContinue,
    autoSwitchLimitRecovery: Effect.fn("OrchestratorV2.autoSwitchLimitRecovery")(
      function* (thread) {
        if (thread.latestRunId === null || thread.modelSelection === undefined) return false;
        const observed = {
          expectedRunId: thread.latestRunId,
          observedSourceSelection: thread.modelSelection,
          ...(thread.limitRecovery?.requestId === undefined
            ? {}
            : { recoveryGeneration: thread.limitRecovery.requestId }),
          ...(thread.selectionRevision === undefined
            ? {}
            : { selectionRevision: thread.selectionRevision }),
        };
        const context = yield* quotaSwitchCandidates(thread.id, observed);
        const candidate = context?.eligible[0];
        if (candidate === undefined) return false;
        const result = yield* switchQuotaAndContinue({
          ...observed,
          commandId: autoQuotaSwitchCommandId(thread.latestRunId, candidate.selection),
          threadId: thread.id,
          target: candidate.selection,
        });
        return result.status === "accepted";
      },
    ),
    autoArmLimitRecovery: Effect.fn("OrchestratorV2.autoArmLimitRecovery")(function (input) {
      return withSubagentParentLock(
        input.threadId,
        threadDispatch.withLock(
          input.threadId,
          Effect.gen(function* () {
            const thread = yield* projectionStore
              .getThread(input.threadId)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
                ),
              );
            // Stop or an explicit recovery choice can commit after the sweep reads its candidate.
            if (
              (thread.limitRecovery?.runId === input.limitRecovery.runId &&
                thread.limitRecovery.resetAt === input.limitRecovery.resetAt) ||
              !(yield* limitRecoveryParentIsOpen(thread))
            )
              return;
            const command = { type: "thread.metadata.update", ...input } as const;
            // A Stop that reached the run before its limit failure landed had nothing to disarm.
            const stopped = yield* stopReachedRun(
              command,
              input.threadId,
              input.limitRecovery.runId,
            );
            yield* dispatchWithReceiptEffect(
              stopped
                ? {
                    ...command,
                    limitRecovery: { ...input.limitRecovery, autoResume: false },
                  }
                : command,
            );
          }),
        ),
      );
    }),
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: Effect.fn("OrchestratorV2.searchThread")(function (input) {
      return projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadHistoryPage: Effect.fn("OrchestratorV2.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return projectionStore
          .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTimelinePage: Effect.fn("OrchestratorV2.getTimelinePage")(function (threadId, options) {
      return projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessageCount: Effect.fn("OrchestratorV2.getMessageCount")(function (threadId) {
      return projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRunCount: Effect.fn("OrchestratorV2.getRunCount")(function (threadId) {
      return projectionStore
        .getRunCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessagesById: Effect.fn("OrchestratorV2.getMessagesById")(function (threadId, messageIds) {
      return projectionStore
        .getMessagesById(threadId, messageIds)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getTranscriptByteFloor: Effect.fn("OrchestratorV2.getTranscriptByteFloor")(
      function (threadId, limit) {
        return projectionStore
          .getTranscriptByteFloor(threadId, limit)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getAssistantMessageItem: Effect.fn("OrchestratorV2.getAssistantMessageItem")(
      (threadId, messageId) =>
        projectionStore
          .getAssistantMessageItem(threadId, messageId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    ),
    getTurnItem: Effect.fn("OrchestratorV2.getTurnItem")(function (input) {
      return projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadRecords: Effect.fn("OrchestratorV2.getThreadRecords")(
      function (threadId, fields, filter) {
        return projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getWave: Effect.fn("OrchestratorV2.getWave")(function* (threadId, waveId) {
      const coordinator = eventSink.waves;
      if (coordinator === undefined) return undefined;
      return yield* Effect.gen(function* () {
        const wave = yield* coordinator.find(threadId, { waveId });
        if (wave === undefined) return undefined;
        return { wave, members: yield* coordinator.members(waveId) };
      }).pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getThreadProjection: Effect.fn("OrchestratorV2.getThreadProjection")(function (threadId) {
      return projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getCheckpointContext: Effect.fn("OrchestratorV2.getCheckpointContext")(function (threadId) {
      return projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshot: Effect.fn("OrchestratorV2.getThreadSnapshot")(function (threadId) {
      return projectionStore
        .getThreadSnapshot(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshotWindow: Effect.fn("OrchestratorV2.getThreadSnapshotWindow")(
      function (threadId, options) {
        return projectionStore
          .getThreadSnapshotWindow(threadId, options)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getPullRequestSnapshot: Effect.fn("OrchestratorV2.getPullRequestSnapshot")(function (options) {
      return projectionStore
        .getPullRequestSnapshot(options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getAgentAwarenessSnapshot: Effect.fn("OrchestratorV2.getAgentAwarenessSnapshot")(
      function (threadId) {
        return projectionStore
          .getAgentAwarenessSnapshot(threadId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getShellSnapshot: Effect.fn("OrchestratorV2.getShellSnapshot")(function (options) {
      return projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveSubagentThreadIds: Effect.fn("OrchestratorV2.listActiveSubagentThreadIds")(
      function () {
        return projectionStore
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    countThreads: Effect.fn("OrchestratorV2.countThreads")(function () {
      return projectionStore.countThreads().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(function (projectId) {
      return projectionStore
        .listActiveThreads(projectId)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    listOlderSettledThreads: Effect.fn("OrchestratorV2.listOlderSettledThreads")(function (query) {
      return projectionStore
        .listOlderSettledThreads(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    readShellSnapshot: Effect.fn("OrchestratorV2.readShellSnapshot")(function (options) {
      return projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        );
    }),
    getThreadShell: Effect.fn("OrchestratorV2.getThreadShell")(function (threadId) {
      return projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadLinkMetadata: Effect.fn("OrchestratorV2.getThreadLinkMetadata")(function (threadIds) {
      return projectionStore
        .getThreadLinkMetadata(threadIds)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadTitles: Effect.fn("OrchestratorV2.getThreadTitles")(function (threadIds) {
      return projectionStore.getThreadTitles(threadIds).pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadEventSequence: Effect.fn("OrchestratorV2.getThreadEventSequence")(function (threadId) {
      return eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamRunLedgerChanges: eventSink.streamRunLedgerChanges,
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ ...input, bounded: true }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    // Start at the latest sequence; awareness needs no historical replay.
    streamDomainEvents: Stream.unwrap(
      eventSink
        .latestSequence()
        .pipe(Effect.map((latest) => eventSink.stream({ afterSequence: latest }))),
    ).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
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

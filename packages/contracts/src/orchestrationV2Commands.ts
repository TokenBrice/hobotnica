import * as Schema from "effect/Schema";

import {
  CommandId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PlanId,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ThreadIssueKey, ThreadIssueLinkSource } from "./issue.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
  UserInputAttachments,
} from "./providerPolicy.ts";
import { MAX_WAVE_SEATS, MAX_WAVE_TOTAL_BRIEF_BYTES, WaveWakePolicy } from "./settings.ts";
import {
  DelegatedExecutionTimeoutMs,
  DelegatedTaskContinuationModes,
} from "./subagentTelemetry.ts";
import {
  PullRequestWatchUntil,
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLinkSource,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
  ThreadPullRequestWatch,
} from "./threadPullRequest.ts";
import { ThreadTitleRegenerationOutcome } from "./threadTitle.ts";
import {
  OrchestrationV2ChiefOfStaffScope,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2LimitRecoveryUpdate,
  OrchestrationV2LinkOrigin,
  OrchestrationV2LinkedSender,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2WorkspaceAccess,
  WorktreeCleanupState,
} from "./orchestrationV2Core.ts";
import {
  OrchestrationV2CreationFields,
  PullRequestWakeSection,
  QuotaRecoveryChain,
} from "./orchestrationV2Internal.ts";
import {
  DelegatedWakeGroup,
  MaxAutoContinuations,
  OrchestrationV2ConversationMessage,
  OrchestrationV2IdleCompaction,
  OrchestrationV2Notification,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2Entities.ts";
import {
  OrchestrationV2ProviderFailure,
  OrchestrationV2SecretRequestDelivery,
  OrchestrationV2SecretRequestField,
  OrchestrationV2SecretRequestStatus,
} from "./orchestrationV2TurnItems.ts";
import { OrchestrationV2WaveSeat, waveBriefBytes } from "./orchestrationV2Events.ts";

/** The fields a browser may set on `thread.create`. */
const PublicThreadCreateCommand = Schema.Struct({
  type: Schema.Literal("thread.create"),
  ...OrchestrationV2CreationFields,
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  titleRenamed: Schema.optional(Schema.Boolean),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
});

/** Adds what only the server sets; the public schema drops these from a client's command. */
const ThreadCreateCommand = Schema.Struct({
  ...PublicThreadCreateCommand.fields,
  linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
  /** Set with `linkOrigin`, for a linked environment's delegated task. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  /** The thread whose agent launched this one. */
  launchedByThreadId: Schema.optional(ThreadId),
  /** For a thread that is a workflow run's agent step. */
  workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  importedNativeThread: Schema.optional(
    Schema.Struct({
      ref: Schema.Struct({
        driver: ProviderDriverKind,
        nativeId: TrimmedNonEmptyString,
        strength: Schema.Literal("strong"),
      }),
      metadata: Schema.optional(OrchestrationV2ProviderThreadNativeMetadata),
    }),
  ),
  /**
   * The thread and its first run commit together, so no client sees the thread idle before its
   * run exists. The run waits for `workspaceStrategy` when given one.
   */
  initialMessage: Schema.optional(
    Schema.Struct({
      messageId: MessageId,
      text: Schema.String,
      attachments: Schema.Array(ChatAttachment),
      context: Schema.optional(OrchestrationMessageContext),
      titleSeed: Schema.optional(TrimmedNonEmptyString),
      scheduledTaskId: Schema.optional(ScheduledTaskId),
      senderThreadId: Schema.optional(ThreadId),
      outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
      workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
      suppressedRosterIds: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});

const ThreadDeleteCommand = Schema.Struct({
  type: Schema.Literal("thread.delete"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Delete only a thread with no runs and no messages; otherwise succeed without a change. */
  onlyIfUnused: Schema.optional(Schema.Boolean),
});

const ThreadSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.settle"),
  commandId: CommandId,
  threadId: ThreadId,
  expectedLatestRunId: Schema.optional(RunId),
  settledAt: Schema.optional(Schema.DateTimeUtc),
});

const ThreadUnsettleCommand = Schema.Struct({
  type: Schema.Literal("thread.unsettle"),
  commandId: CommandId,
  threadId: ThreadId,
  reason: Schema.Literal("user"),
  // Undo of a settle restores the Active anchor it cleared instead of moving the thread to the top.
  restoreUnsettledAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});

const ThreadAutoSettleSetCommand = Schema.Struct({
  type: Schema.Literal("thread.auto-settle.set"),
  commandId: CommandId,
  threadId: ThreadId,
  enabled: Schema.Boolean,
});

const ThreadChiefOfStaffSetCommand = Schema.Struct({
  type: Schema.Literal("thread.chief-of-staff.set"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Null removes the role. */
  scope: Schema.NullOr(OrchestrationV2ChiefOfStaffScope),
});

const ThreadActiveReorderCommand = Schema.Struct({
  type: Schema.Literal("thread.active.reorder"),
  commandId: CommandId,
  threadId: ThreadId,
  orderKey: TrimmedNonEmptyString,
});

const ThreadVisitCommand = Schema.Struct({
  type: Schema.Literal("thread.visit"),
  commandId: CommandId,
  threadId: ThreadId,
  visitedAt: IsoDateTime,
  // The user opened the thread, as opposed to new activity on an open one.
  // Older servers ignore both fields and only move the read watermark.
  opened: Schema.optional(Schema.Boolean),
  searchQuery: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
});

const ThreadMetadataUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.metadata.update"),
  commandId: CommandId,
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  regenerateTitle: Schema.optional(Schema.Boolean),
  branch: Schema.optional(Schema.NullOr(GitRefName)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  expectedWorktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  expectedBranch: Schema.optional(Schema.NullOr(GitRefName)),
  /** Resume the calling run's task in the same commit as the worktree change. */
  continuation: Schema.optional(Schema.Struct({ messageId: MessageId, resumeRunId: RunId })),
  /** Reject unless no message or run has landed on this thread. */
  expectedEmpty: Schema.optional(Schema.Boolean),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecoveryUpdate)),
  /** Link (object) or unlink (null) a pull request; absent leaves it unchanged. */
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
});

const ThreadRuntimeModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.runtime-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
});

const ThreadInteractionModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.interaction-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode,
});

const ThreadModelSelectionSetCommand = Schema.Struct({
  type: Schema.Literal("thread.model-selection.set"),
  commandId: CommandId,
  threadId: ThreadId,
  modelSelection: ModelSelection,
});

/** The fields a browser may set on `message.dispatch`. */
const PublicMessageDispatchCommandFields = {
  suppressedRosterIds: Schema.optional(Schema.Array(Schema.String)),
  type: Schema.Literal("message.dispatch"),
  ...OrchestrationV2CreationFields,
  /** Start a new provider session without the thread's earlier context. Never steers. */
  freshContext: Schema.optional(Schema.Boolean),
  /** Asks the run for a result as data matching this JSON Schema. Never steers. */
  outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  sourcePlanRef: Schema.optional(Schema.Struct({ threadId: ThreadId, planId: PlanId })),
  manualContinuationOfRunId: Schema.optional(RunId),
  deliveryIntent: Schema.optional(Schema.Literals(["auto", "steer", "restart"])),
  explicitQueue: Schema.optional(Schema.Literal(true)),
  dispatchMode: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("defer_start"),
      workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    }),
    Schema.Struct({ type: Schema.Literal("steer_active"), targetRunId: RunId }),
    Schema.Struct({ type: Schema.Literal("restart_active"), targetRunId: RunId }),
    Schema.Struct({ type: Schema.Literal("queue_after_active") }),
    Schema.Struct({ type: Schema.Literal("start_immediately") }),
  ]),
} as const;

const PublicMessageDispatchCommand = Schema.Struct({
  ...PublicMessageDispatchCommandFields,
  turnLimitContinuation: Schema.optionalKey(Schema.Never),
  quotaSwitch: Schema.optionalKey(Schema.Never),
});

/** Adds what only the server sets; the public schema drops these from a client's command. */
const MessageDispatchCommand = Schema.Struct({
  ...PublicMessageDispatchCommandFields,
  notification: Schema.optional(OrchestrationV2Notification),
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  senderThreadId: Schema.optional(ThreadId),
  linkedSender: Schema.optional(OrchestrationV2LinkedSender),
  idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
  restartContinuationOfRunId: Schema.optional(RunId),
  usageLimitContinuationOfRunId: Schema.optional(RunId),
  steerFollowUpOfRunId: Schema.optional(RunId),
  steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  usageLimitRecoveryRequestId: Schema.optional(CommandId),
  delegatedCompletion: OrchestrationV2ConversationMessage.fields.delegatedCompletion,
});

const InternalMessageDispatchCommand = Schema.Struct({
  ...MessageDispatchCommand.fields,
  quotaSwitch: Schema.optionalKey(
    Schema.Struct({
      recovery: QuotaRecoveryChain,
      requiredPolicy: Schema.optionalKey(Schema.String),
    }),
  ),
  turnLimitContinuation: Schema.optionalKey(
    Schema.Struct({
      taskId: NodeId,
      sourceRunId: RunId,
      requiredNativeSessionId: TrimmedNonEmptyString,
      startedModes: DelegatedTaskContinuationModes,
    }),
  ),
});

const PreparedRunRetryCommand = Schema.Struct({
  suppressedRosterIds: Schema.optional(Schema.Array(Schema.String)),
  type: Schema.Literal("prepared-run.retry"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
});

const WaveStopCommand = Schema.Struct({
  type: Schema.Literal("wave.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  waveId: TrimmedNonEmptyString,
  reason: Schema.optional(Schema.String),
});

const SubagentStopCommand = Schema.Struct({
  type: Schema.Literal("subagent.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  subagentId: NodeId,
});

const RunInterruptCommand = Schema.Struct({
  type: Schema.Literal("run.interrupt"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  reason: Schema.optional(Schema.String),
  holdQueue: Schema.optional(Schema.Boolean),
});

const QueuedMessagePromoteToSteerCommand = Schema.Struct({
  type: Schema.Literal("queued-message.promote-to-steer"),
  commandId: CommandId,
  threadId: ThreadId,
  queuedRunId: RunId,
  targetRunId: RunId,
});

const QueueResumeCommand = Schema.Struct({
  type: Schema.Literal("queue.resume"),
  commandId: CommandId,
  threadId: ThreadId,
});

const QueuedRunStartCommand = Schema.Struct({
  type: Schema.Literal("queued-run.start"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
});

const QueuedRunReorderCommand = Schema.Struct({
  type: Schema.Literal("queued-run.reorder"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  beforeRunId: Schema.NullOr(RunId),
});

const QueuedRunCancelCommand = Schema.Struct({
  type: Schema.Literal("queued-run.cancel"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
});

const QueuedRunEditCommand = Schema.Struct({
  suppressedRosterIds: Schema.optional(Schema.Array(Schema.String)),
  type: Schema.Literal("queued-run.edit"),
  modelSelection: Schema.optional(ModelSelection),
  context: Schema.optional(OrchestrationMessageContext),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  text: Schema.String,
  // Replaces all attachments; absent preserves them for older clients editing text.
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
});

const RuntimeRequestRespondCommand = Schema.Struct({
  type: Schema.Literal("runtime-request.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  decision: Schema.optional(ProviderApprovalDecision),
  feedback: Schema.optional(Schema.String),
  answers: Schema.optional(ProviderUserInputAnswers),
  attachmentsByQuestionId: Schema.optional(UserInputAttachments),
});

const ThreadUserInputDismissCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.dismiss"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
});

const ThreadForkCommand = Schema.Struct({
  type: Schema.Literal("thread.fork"),
  ...OrchestrationV2CreationFields,
  commandId: CommandId,
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  sourcePoint: OrchestrationV2ThreadForkSourcePoint,
  title: Schema.optional(TrimmedNonEmptyString),
  createdAt: Schema.optional(Schema.DateTimeUtc),
});

const ProviderSwitchCommand = Schema.Struct({
  type: Schema.Literal("provider.switch"),
  commandId: CommandId,
  threadId: ThreadId,
  modelSelection: ModelSelection,
});

const DelegatedTaskResumeCommand = Schema.Struct({
  type: Schema.Literal("thread.delegatedTask.resume"),
  commandId: CommandId,
  threadId: ThreadId,
  taskId: NodeId,
  expectedSourceRunId: RunId,
  prompt: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120_000))),
});

/** Browser-callable command allowlist accepted by `orchestration.dispatchCommand` over WS. */
export const PublicOrchestrationV2Command = Schema.Union([
  DelegatedTaskResumeCommand,
  PublicThreadCreateCommand,
  PublicMessageDispatchCommand,
  RunInterruptCommand,
  RuntimeRequestRespondCommand,
  ThreadUserInputDismissCommand,
  ThreadMetadataUpdateCommand,
  ThreadActiveReorderCommand,
  ThreadSettleCommand,
  ThreadUnsettleCommand,
  ThreadAutoSettleSetCommand,
  ThreadChiefOfStaffSetCommand,
  ThreadDeleteCommand,
  ThreadForkCommand,
  ThreadModelSelectionSetCommand,
  ProviderSwitchCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadVisitCommand,
  SubagentStopCommand,
  WaveStopCommand,
  QueuedRunStartCommand,
  QueuedRunReorderCommand,
  QueuedRunCancelCommand,
  QueuedRunEditCommand,
  QueuedMessagePromoteToSteerCommand,
  QueueResumeCommand,
  PreparedRunRetryCommand,
]);
export type PublicOrchestrationV2Command = typeof PublicOrchestrationV2Command.Type;

export const PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES: ReadonlyArray<
  PublicOrchestrationV2Command["type"]
> = PublicOrchestrationV2Command.members.map((member) => member.fields.type.literal).toSorted();

const PUBLIC_ORCHESTRATION_V2_COMMAND_TYPE_SET: ReadonlySet<string> = new Set(
  PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES,
);

export function isPublicOrchestrationV2CommandType(
  type: string,
): type is PublicOrchestrationV2Command["type"] {
  return PUBLIC_ORCHESTRATION_V2_COMMAND_TYPE_SET.has(type);
}

export const OrchestrationV2Command = Schema.Union([
  ThreadForkCommand,
  Schema.Struct({
    type: Schema.Literal("thread.stop"),
    commandId: CommandId,
    threadId: ThreadId,
    reason: Schema.optional(Schema.String),
    /**
     * False when the caller stops the thread's delegated tasks itself, as the server's tree walks
     * do under their caller's dispatch limit. Otherwise Stop also stops every task under the thread.
     */
    stopDelegatedTasks: Schema.optional(Schema.Boolean),
  }),
  ThreadCreateCommand,
  ThreadDeleteCommand,
  ThreadSettleCommand,
  /** Rejects changes since snapshotAt or any explicit settled override to preserve user actions. */
  Schema.Struct({
    type: Schema.Literal("thread.auto-settle"),
    commandId: CommandId,
    threadId: ThreadId,
    snapshotAt: Schema.DateTimeUtc,
    settledAt: Schema.optional(Schema.DateTimeUtc),
  }),
  ThreadUnsettleCommand,
  ThreadAutoSettleSetCommand,
  ThreadChiefOfStaffSetCommand,
  ThreadActiveReorderCommand,
  ThreadVisitCommand,
  Schema.Struct({
    type: Schema.Literal("thread.mark-unread"),
    commandId: CommandId,
    threadId: ThreadId,
  }),
  ThreadMetadataUpdateCommand,
  Schema.Struct({
    type: Schema.Literal("thread.worktree-cleanup.record"),
    commandId: CommandId,
    threadId: ThreadId,
    parentThreadId: ThreadId,
    expectedWorktreePath: TrimmedNonEmptyString,
    expectedBranch: GitRefName,
    state: WorktreeCleanupState,
    retireSharers: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.link"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    url: TrimmedNonEmptyString,
    source: ThreadPullRequestLinkSource,
    repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.unlink"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-link.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    snapshot: ThreadPullRequestSnapshot,
    stack: Schema.NullOr(ThreadPullRequestStack),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.issue.link"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadIssueKey.fields,
    projectId: ProjectId,
    url: TrimmedNonEmptyString,
    displayKey: TrimmedNonEmptyString,
    title: TrimmedNonEmptyString,
    source: ThreadIssueLinkSource,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.issue.unlink"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadIssueKey.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.watch"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    watching: Schema.Boolean,
    /** With `watching`, sets how long the watch holds its thread; absent keeps the current one. */
    until: Schema.optional(PullRequestWatchUntil),
    /** Whether CI was pending with no failure yet when the watch started, so any failure is news. */
    checksPending: Schema.optional(Schema.Boolean),
    link: Schema.optional(
      Schema.Struct({
        url: TrimmedNonEmptyString,
        source: ThreadPullRequestLinkSource,
        repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
    snapshotSequence: NonNegativeInt,
    expected: Schema.Struct({
      workspaceRoot: TrimmedNonEmptyString,
      branch: Schema.NullOr(GitRefName),
      worktreePath: Schema.NullOr(TrimmedNonEmptyString),
      linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
      branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
    }),
    branchPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
    linkedPullRequest: Schema.optional(ThreadLinkedPullRequest),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.title.regeneration.complete"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: CommandId,
    title: Schema.optional(TrimmedNonEmptyString),
    outcome: Schema.optional(ThreadTitleRegenerationOutcome),
  }),
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadModelSelectionSetCommand,
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    commandId: CommandId,
    threadId: ThreadId,
    providerSessionId: ProviderSessionId,
    reason: Schema.optional(Schema.String),
  }),
  MessageDispatchCommand,
  Schema.Struct({
    ...DelegatedTaskResumeCommand.fields,
    automatic: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.release"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("notification.delivery.accept"),
    commandId: CommandId,
    threadId: ThreadId,
    messageId: MessageId,
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.progress"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    phase: Schema.Literals(["worktree", "setup"]),
  }),
  Schema.Struct({
    type: Schema.Literal("prepared-run.fail"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    failure: OrchestrationV2ProviderFailure,
  }),
  PreparedRunRetryCommand,
  SubagentStopCommand,
  WaveStopCommand,
  RunInterruptCommand,
  QueuedMessagePromoteToSteerCommand,
  QueueResumeCommand,
  QueuedRunStartCommand,
  QueuedRunReorderCommand,
  QueuedRunCancelCommand,
  QueuedRunEditCommand,
  RuntimeRequestRespondCommand,
  ThreadUserInputDismissCommand,
  Schema.Struct({
    type: Schema.Literal("delegated_task.request"),
    forkLatestStable: Schema.optionalKey(Schema.Literal(true)),
    wakeGroup: Schema.optionalKey(DelegatedWakeGroup),
    executionTimeoutMs: Schema.optionalKey(DelegatedExecutionTimeoutMs),
    outputSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    maxAutoContinuations: Schema.optionalKey(MaxAutoContinuations),
    ...OrchestrationV2CreationFields,
    commandId: CommandId,
    parentThreadId: ThreadId,
    parentRunId: RunId,
    parentNodeId: NodeId,
    task: TrimmedNonEmptyString,
    workspaceReservationDirectory: Schema.optionalKey(TrimmedNonEmptyString),
    title: Schema.optional(TrimmedNonEmptyString),
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    workspaceAccess: Schema.optionalKey(OrchestrationV2WorkspaceAccess),
    completionWake: Schema.optional(Schema.Literals(["always", "settled_only", "group_barrier"])),
    createdAt: Schema.optional(Schema.DateTimeUtc),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.wake-policy"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    completionWake: Schema.Literals(["always", "settled_only"]),
    observedPauseRunId: Schema.optionalKey(RunId),
    releasePauseObservation: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.completion-delivery.acknowledge"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    observedByRunId: Schema.NullOr(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated_task.completion-delivery.dispose"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
  }),

  ProviderSwitchCommand,
]);
export type OrchestrationV2Command = typeof OrchestrationV2Command.Type;

const QuotaModelSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(Schema.toType(ProviderOptionSelections)),
});

export const QuotaSwitchInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  expectedRunId: RunId,
  target: QuotaModelSelection,
});
export type QuotaSwitchInput = typeof QuotaSwitchInput.Type;

// Excluded from dispatchCommand so only the server can send these.
const OrchestrationV2InternalCommand = Schema.Union([
  InternalMessageDispatchCommand,
  Schema.Struct({
    type: Schema.Literal("thread.quota.switch"),
    ...QuotaSwitchInput.fields,
    observedSourceSelection: Schema.optionalKey(ModelSelection),
    recoveryGeneration: Schema.optionalKey(CommandId),
    selectionRevision: Schema.optionalKey(CommandId),
  }),
  Schema.Struct({
    type: Schema.Literal("wave.request"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    clientRequestId: TrimmedNonEmptyString,
    fingerprint: Schema.String,
    manifest: Schema.optional(
      Schema.Struct({
        parentRunId: RunId,
        parentNodeId: NodeId,
        forkLatestStable: Schema.optionalKey(Schema.Literal(true)),
        rosterId: Schema.optional(Schema.String),
        rosterName: Schema.optional(Schema.String),
        title: Schema.optional(TrimmedNonEmptyString),
        maxParallel: PositiveInt,
        wakePolicy: WaveWakePolicy,
        seats: Schema.Array(OrchestrationV2WaveSeat).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(MAX_WAVE_SEATS),
        ),
      }).check(
        Schema.makeFilter(
          (manifest) =>
            waveBriefBytes(manifest.seats) <= MAX_WAVE_TOTAL_BRIEF_BYTES ||
            `A wave's seat briefs can total at most ${MAX_WAVE_TOTAL_BRIEF_BYTES} UTF-8 bytes.`,
        ),
      ),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("wave.member.launch"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    waveId: Schema.String,
    seatIndex: NonNegativeInt,
    finalAttempt: Schema.optional(Schema.Boolean),
    launchFailed: Schema.optional(Schema.Boolean),
  }),
  // The server issues this after checking the value against the run's declared schema.
  Schema.Struct({
    type: Schema.Literal("run.output.submit"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    value: Schema.Json,
  }),
  /** Moves a thread to a project rooted at the folder it already works in, so its cwd never changes. */
  Schema.Struct({
    type: Schema.Literal("thread.project.adopt-folder"),
    commandId: CommandId,
    threadId: ThreadId,
    projectId: ProjectId,
  }),
  /**
   * After a push, the thread's watches forget whether their checks were running, since the push
   * can start new ones. Applied to the watches as they are then, so no earlier read overwrites them.
   * With `pullRequest` only that watched pull request is reopened; without it, all on the thread.
   */
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-watch.checks-reopen"),
    commandId: CommandId,
    threadId: ThreadId,
    pullRequest: Schema.optional(ThreadPullRequestKey),
  }),
  Schema.Struct({
    type: Schema.Literal("thread.pull-request-watch.sync"),
    commandId: CommandId,
    threadId: ThreadId,
    ...ThreadPullRequestKey.fields,
    startedAt: IsoDateTime,
    generation: Schema.optionalKey(TrimmedNonEmptyString),
    watch: Schema.NullOr(ThreadPullRequestWatch),
    /**
     * The watch's `checksPending` when this read started. A push that clears it during the read
     * makes the read's answer describe the old head, so the cleared answer stays.
     */
    checksPendingBefore: Schema.optional(Schema.Boolean),
    /** With `watch: null`, the state the ended watch keeps instead of its last saved one. */
    endedWatch: Schema.optional(ThreadPullRequestWatch),
    /** More watches of this thread recorded together, which `wake` also reports on. */
    others: Schema.optional(
      Schema.Array(
        Schema.Struct({
          ...ThreadPullRequestKey.fields,
          startedAt: IsoDateTime,
          generation: Schema.optionalKey(TrimmedNonEmptyString),
          watch: Schema.NullOr(ThreadPullRequestWatch),
          checksPendingBefore: Schema.optional(Schema.Boolean),
          endedWatch: Schema.optional(ThreadPullRequestWatch),
          includesRemarks: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
    wake: Schema.optional(
      Schema.Struct({
        messageId: MessageId,
        text: Schema.String,
        notification: OrchestrationV2Notification,
        /** Comments stay worth reading after a push, so the wake outlives a newer head. */
        includesRemarks: Schema.optional(Schema.Boolean),
        /** With `others`, each pull request's own part, in the same order. */
        sections: Schema.optional(Schema.Array(PullRequestWakeSection)),
      }),
    ),
  }),
  /**
   * Completes a delegated task that ran in a linked environment, with what its
   * thread there ended as. The parent wakes exactly as for a child here. A
   * task that already has a result keeps it; `stoppedThere` is still recorded,
   * and without it (a Stop or cancel here) the task owes a stop there instead.
   */
  Schema.Struct({
    type: Schema.Literal("delegated_task.remote.complete"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: Schema.Literals(["completed", "failed", "cancelled", "interrupted"]),
    result: Schema.String,
    executedModel: Schema.optional(Schema.String),
    /**
     * `ran-out`: the run there ended by itself; `stopped`: a stop from here reached it. Either
     * sets `remoteChild.stoppedThere` on a task this report completes. On a task already
     * cancelled or stopped here only `stopped` does, since a run that ended by itself leaves
     * the stop owed for whatever follows it.
     */
    stoppedThere: Schema.optional(Schema.Literals(["ran-out", "stopped"])),
    /** The stop generation this report acknowledges; absent for the original unnumbered stop. */
    stopCount: Schema.optional(NonNegativeInt),
  }),
  /**
   * Owes a stop to the thread there of a remote task that already has its result, as Stop on
   * a parent stops a finished child here. The task keeps its status, result and completion
   * delivery; its follower sends the stop and reports it with `delegated_task.remote.complete`.
   */
  Schema.Struct({
    type: Schema.Literal("delegated_task.remote.stop"),
    commandId: CommandId,
    parentThreadId: ThreadId,
    taskId: NodeId,
  }),
  /** Delivering the answer to request `requestId` failed on its last attempt. */
  Schema.Struct({
    type: Schema.Literal("runtime-request.delivery.fail"),
    commandId: CommandId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  }),
  /** The provider did not confirm a Stop of this turn in time. */
  Schema.Struct({
    type: Schema.Literal("thread.interrupt.unresponsive"),
    commandId: CommandId,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.background-work.settle"),
    commandId: CommandId,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    /** Replaces the Stop's own reason on the result, as Force stop does. */
    reason: Schema.optional(Schema.String),
    subagent: Schema.optional(
      Schema.Struct({
        id: NodeId,
        stoppedAt: Schema.DateTimeUtc,
        outcome: Schema.Struct({
          status: Schema.Literals(["completed", "failed", "cancelled"]),
          completedAt: Schema.DateTimeUtc,
          result: Schema.NullOr(Schema.String),
        }),
      }),
    ),
  }),
  /**
   * Internal so no client can mark a request saved without the value being
   * stored.
   */
  Schema.Struct({
    type: Schema.Literal("secret_request.record"),
    commandId: CommandId,
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    label: TrimmedNonEmptyString,
    reason: Schema.String,
    url: Schema.optional(Schema.String),
    placeholder: Schema.optional(Schema.String),
    delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
    referenceDelivery: Schema.optionalKey(Schema.Literal(true)),
    fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
    secretStatus: OrchestrationV2SecretRequestStatus,
    answerGeneration: Schema.optionalKey(Schema.Int),
  }),
]);
export type OrchestrationV2InternalCommand = typeof OrchestrationV2InternalCommand.Type;

export type OrchestrationV2ServerCommand = OrchestrationV2Command | OrchestrationV2InternalCommand;

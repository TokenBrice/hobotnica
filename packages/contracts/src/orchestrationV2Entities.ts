import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaGetter from "effect/SchemaGetter";

import {
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EnvironmentId,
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
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { StoredThreadTags, ThreadGuestShare } from "./historicalRecords.ts";
import { ThreadIssueLink } from "./issue.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "./providerPolicy.ts";
import { ThreadTokenUsageSnapshot, TurnTokenUsage } from "./providerRuntime.ts";
import {
  DelegatedExecutionTimeoutMs,
  DelegatedTaskCancellationReason,
  DelegatedTaskContinuationModes,
  DelegatedTaskPause,
  SubagentOrigin,
  SubagentPlanStepStatus,
  SubagentStatus,
} from "./subagentTelemetry.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "./threadPullRequest.ts";
import {
  ContextForkSource,
  LenientThreadOpens,
  OrchestrationV2Actor,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2CreationFields,
  type OrchestrationV2CreationSource,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2ForkSource,
  OrchestrationV2LastTitleRegeneration,
  OrchestrationV2LimitRecovery,
  OrchestrationV2LinkOrigin,
  OrchestrationV2LinkedSender,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2ThreadHistoryOrigin,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2WorkspaceAccess,
  WorktreeCleanupState,
} from "./orchestrationV2Core.ts";

export const OrchestrationV2AppThread = Schema.Struct({
  /** The delegate binding new agent-driven runs take; cleared when a person messages the thread. */
  workspaceAccess: Schema.optionalKey(OrchestrationV2WorkspaceAccess),
  delegatedAdmissionLimit: Schema.optionalKey(PositiveInt),
  worktreeCleanupState: Schema.optionalKey(WorktreeCleanupState),
  ...OrchestrationV2CreationFields,
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  /** Issues linked to this thread; optional so pre-linking servers still decode. */
  issues: Schema.optional(Schema.Array(ThreadIssueLink)),
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
  linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  lineage: OrchestrationV2AppThreadLineage,
  contextForkSource: Schema.optionalKey(Schema.NullOr(ContextForkSource)),
  forkedFrom: Schema.NullOr(OrchestrationV2ForkSource),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  archivedAt: Schema.NullOr(Schema.DateTimeUtc),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  settledAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
  quotaSelectionRevision: Schema.optional(CommandId),
  guestShare: Schema.optional(Schema.NullOr(ThreadGuestShare)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Absent on threads written before tags existed; read as empty. */
  tags: Schema.optional(StoredThreadTags),
  lastVisitedAt: Schema.NullOr(Schema.DateTimeUtc).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  opens: Schema.optional(LenientThreadOpens),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtc,
      }),
    ),
  ),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationV2LastTitleRegeneration)),
  /** Set by a rename or a naming launch until a generated title replaces it; absent reads false. */
  titleRenamed: Schema.optional(Schema.Boolean),
  rollbackRequestId: Schema.optional(CommandId),
  rollbackFailure: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        message: TrimmedNonEmptyString,
      }),
    ),
  ),
  /** Repositories a completed rewind left as they were: none had a snapshot to go back to. */
  rollbackUnrestored: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        repositories: Schema.Array(TrimmedNonEmptyString),
      }),
    ),
  ),
  deletedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2AppThread = typeof OrchestrationV2AppThread.Type;

/** A visit changes read state only, so its event leaves the rest of the thread out. */
export const OrchestrationV2ThreadVisit = Schema.Struct({
  lastVisitedAt: OrchestrationV2AppThread.fields.lastVisitedAt,
  opens: OrchestrationV2AppThread.fields.opens,
});
export type OrchestrationV2ThreadVisit = typeof OrchestrationV2ThreadVisit.Type;

export function applyOrchestrationV2ThreadVisit<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  visit: OrchestrationV2ThreadVisit,
): Thread {
  return {
    ...thread,
    lastVisitedAt: visit.lastVisitedAt,
    ...(visit.opens === undefined ? {} : { opens: visit.opens }),
  };
}

/** A thread another agent drives: a local subagent or a task delegated from a linked environment. */
export const isDelegatedAppThread = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
): boolean =>
  // MCP-launched threads store `delegatedFrom: null` at runtime, so check both absent shapes.
  thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null;

/** Provider-native children cannot receive messages; `delegate_task` children can. */
export function isProviderNativeSubagentThread(thread: {
  readonly lineage: Pick<OrchestrationV2AppThread["lineage"], "relationshipToParent">;
  readonly creationSource: OrchestrationV2AppThread["creationSource"];
}): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.creationSource === "provider";
}

export const IDLE_COMPACTION_TEXT = "/compact";

interface CompactionMessageFields {
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly idleCompaction?: OrchestrationV2IdleCompaction | undefined;
}

/** A prompt that only asks the provider to compact, so its turn is the compaction itself. */
export function isCompactionCommandMessage(message: CompactionMessageFields): boolean {
  return (
    message.role === "user" &&
    message.text.trim().toLowerCase() === IDLE_COMPACTION_TEXT &&
    (message.attachments?.length ?? 0) === 0
  );
}

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;

/**
 * Who sent a message, in a line the model reads before its text, or the text unchanged when a
 * person typed it. Providers parse slash commands and skill mentions such as `$deploy` from the
 * start of a prompt, so those stay as sent.
 */
export function withMessageSenderNote(
  message: {
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly scheduledTaskId?: ScheduledTaskId | undefined;
    readonly senderThreadId?: ThreadId | undefined;
    readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  },
  text: string,
): string {
  const agent = message.createdBy === "agent";
  const note =
    agent && message.linkedSender !== undefined
      ? `[Hobotnica: the agent in thread ${JSON.stringify(message.linkedSender.threadId)} on linked environment ${JSON.stringify(message.linkedSender.environmentId)} sent this message, not the user.]`
      : agent && message.senderThreadId !== undefined
        ? `[Hobotnica: the agent in thread ${JSON.stringify(message.senderThreadId)} sent this message, not the user.]`
        : message.scheduledTaskId !== undefined
          ? `[Hobotnica: scheduled task ${JSON.stringify(message.scheduledTaskId)} sent this prompt, not the user typing in this chat.]`
          : agent && message.creationSource === "mcp"
            ? "[Hobotnica: this message came through Hobotnica's tools, not from the user typing in this chat.]"
            : undefined;
  if (note === undefined || LEADING_COMMAND.test(text)) return text;
  return text === "" ? note : `${note}\n\n${text}`;
}

export type OrchestrationV2GoalCommand =
  | { readonly type: "show" }
  | { readonly type: "clear" }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "set"; readonly objective: string };

/** Reads a `/goal` control message. Messages with attachments are ordinary prompts. */
export function parseGoalCommand(message: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}): OrchestrationV2GoalCommand | null {
  if ((message.attachments?.length ?? 0) > 0) return null;
  const match = /^\/goal(?:\s+([\s\S]*))?$/u.exec(message.text.trim());
  if (match === null) return null;
  const argument = (match[1] ?? "").trim();
  switch (argument.toLowerCase()) {
    case "":
    case "edit":
      return { type: "show" };
    case "clear":
      return { type: "clear" };
    case "pause":
      return { type: "pause" };
    case "resume":
      return { type: "resume" };
    default:
      return { type: "set", objective: argument };
  }
}

/** Why Hobotnica sent this `/compact` on its own, or undefined for one someone asked for. */
export function idleCompactionOf(
  message: CompactionMessageFields,
): OrchestrationV2IdleCompaction | undefined {
  if (!isCompactionCommandMessage(message)) return undefined;
  if (message.idleCompaction !== undefined) return message.idleCompaction;
  // Servers before `idleCompaction` marked their own as agent-created.
  return message.createdBy === "agent" && message.creationSource === "server"
    ? "beforeCacheExpires"
    : undefined;
}

export const OrchestrationV2RunStatus = Schema.Literals([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
export type OrchestrationV2RunStatus = typeof OrchestrationV2RunStatus.Type;

export const OrchestrationV2DelegatedCompletionTaskDeliveryState = Schema.Literals([
  "pending",
  "claimed",
  "acknowledged",
  "delivered",
  "disposed",
]);
export type OrchestrationV2DelegatedCompletionTaskDeliveryState =
  typeof OrchestrationV2DelegatedCompletionTaskDeliveryState.Type;

export const OrchestrationV2DelegatedCompletionTaskDelivery = Schema.Struct({
  state: OrchestrationV2DelegatedCompletionTaskDeliveryState,
  observedByRunId: Schema.NullOr(RunId),
});
export type OrchestrationV2DelegatedCompletionTaskDelivery =
  typeof OrchestrationV2DelegatedCompletionTaskDelivery.Type;

export { DelegatedExecutionTimeoutMs, DelegatedTaskCancellationReason };
export const DelegatedWakeGroup = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u),
);

const WaveNotice = Schema.Struct({
  wakeGroup: Schema.optionalKey(DelegatedWakeGroup),
  id: Schema.String,
  text: Schema.String,
  summaryTruncated: Schema.optionalKey(Schema.Boolean),
});

export const OrchestrationV2DelegatedCompletionDelivery = Schema.Struct({
  generation: PositiveInt,
  messageId: MessageId,
  taskIds: Schema.Array(NodeId),
  waveNotice: Schema.optional(WaveNotice),
});
export type OrchestrationV2DelegatedCompletionDelivery =
  typeof OrchestrationV2DelegatedCompletionDelivery.Type;

export const OrchestrationV2DelegatedCompletionCohort = Schema.Struct({
  disposition: Schema.Literals(["open", "stopped", "disposed"]),
  /** Reopened for a follow-up after a Stop; the tasks that Stop interrupted still need the Stop note. */
  reopenedAfterStop: Schema.optionalKey(Schema.Literal(true)),
  nextGeneration: PositiveInt,
  delivery: Schema.NullOr(OrchestrationV2DelegatedCompletionDelivery),
  pendingWaveNotices: Schema.optional(Schema.Array(WaveNotice)),
});
export type OrchestrationV2DelegatedCompletionCohort =
  typeof OrchestrationV2DelegatedCompletionCohort.Type;

export const OrchestrationV2RestartCancelledBackgroundWork = Schema.Struct({
  kind: Schema.Literals(["subagent", "shell", "monitor", "task"]),
  label: TrimmedNonEmptyString,
  id: Schema.optional(TrimmedNonEmptyString),
  /** The agent was waiting on this work, so its restart note wakes the agent even for a shell. */
  awaited: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2RestartCancelledBackgroundWork =
  typeof OrchestrationV2RestartCancelledBackgroundWork.Type;

export const OrchestrationV2RunBackgroundWorkCancelled = Schema.Struct({
  runId: RunId,
  restartCancelledBackgroundWork: Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
});
export type OrchestrationV2RunBackgroundWorkCancelled =
  typeof OrchestrationV2RunBackgroundWorkCancelled.Type;

export const ChildWorkspaceArtifact = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    branch: GitRefName,
    worktreePath: TrimmedNonEmptyString,
    baseCommitSha: Schema.String,
    headCommitSha: Schema.String,
    commitCount: NonNegativeInt,
    dirtyFileCount: NonNegativeInt,
    diffStat: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
]);
export type ChildWorkspaceArtifact = typeof ChildWorkspaceArtifact.Type;

export const OrchestrationV2ThreadLaunchWorkspaceStrategy = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("root"),
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: TrimmedNonEmptyString,
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: GitRefName,
    baseCommitSha: Schema.optional(
      Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
    ),
    branch: Schema.optional(GitRefName),
    startFromOrigin: Schema.optional(Schema.Boolean),
  }),
]);
export type OrchestrationV2ThreadLaunchWorkspaceStrategy =
  typeof OrchestrationV2ThreadLaunchWorkspaceStrategy.Type;

const OrchestrationV2WorkspacePreparation = Schema.Union([
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[0],
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[1],
  OrchestrationV2ThreadLaunchWorkspaceStrategy.members[2].mapFields((fields) => ({
    ...fields,
    reservationPath: Schema.optionalKey(TrimmedNonEmptyString),
  })),
]);

export const ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE = "workspace_preparation_failed";

/** What a run returned as data: a value the server accepted against the run's `outputSchema`. */
export const OrchestrationV2RunOutput = Schema.Struct({
  value: Schema.Json,
  // A string, not a DateTime: the run's JSON form only converts its own top-level dates.
  submittedAt: IsoDateTime,
});
export type OrchestrationV2RunOutput = typeof OrchestrationV2RunOutput.Type;

export const QuotaRecoveryChain = Schema.Struct({
  originalFailedRunId: RunId,
  visitedSelections: Schema.Array(ModelSelection),
  visitedBuckets: Schema.Array(Schema.String),
  nextEligibleSwitchAt: Schema.Number,
});

export const OrchestrationV2Run = Schema.Struct({
  rolledBackAt: Schema.optional(Schema.DateTimeUtc),
  id: RunId,
  threadId: ThreadId,
  ordinal: PositiveInt,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  userMessageId: MessageId,
  rootNodeId: Schema.NullOr(NodeId),
  activeAttemptId: Schema.NullOr(RunAttemptId),
  status: OrchestrationV2RunStatus,
  queuePosition: Schema.optional(Schema.NullOr(PositiveInt)),
  queueHeld: Schema.optional(Schema.Boolean),
  drainHeld: Schema.optional(Schema.Boolean),
  /** The sender asked for a separate turn; it is not an ordering barrier for a later auto send. */
  explicitQueue: Schema.optional(Schema.Literal(true)),
  steerWhenReadyRunId: Schema.optional(RunId),
  requestedAt: Schema.DateTimeUtc,
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  contextHandoffId: Schema.NullOr(ContextHandoffId),
  restartContinuationOfRunId: Schema.optional(RunId),
  manualContinuationOfRunId: Schema.optional(RunId),
  usageLimitContinuationOfRunId: Schema.optional(RunId),
  quotaRecovery: Schema.optional(QuotaRecoveryChain),
  quotaSwitch: Schema.optional(Schema.Literal(true)),
  requiredQuotaPolicy: Schema.optional(Schema.String),
  delegatedTaskId: Schema.optional(NodeId),
  /** Set on an agent-driven delegated run: it waits for an admission slot before starting. */
  delegatedAdmissionLimit: Schema.optionalKey(PositiveInt),
  /** The run's own read-only access, kept when a person later takes the thread over. */
  workspaceAccess: Schema.optionalKey(OrchestrationV2WorkspaceAccess),
  turnLimitContinuationOfRunId: Schema.optionalKey(RunId),
  requiredNativeSessionId: Schema.optionalKey(TrimmedNonEmptyString),
  turnLimitContinuationModes: Schema.optionalKey(DelegatedTaskContinuationModes),
  workStartedAt: Schema.optional(Schema.DateTimeUtc),
  maintenanceExpiresAt: Schema.optionalKey(IsoDateTime),
  restartCancelledBackgroundWork: Schema.optional(
    Schema.Array(OrchestrationV2RestartCancelledBackgroundWork),
  ),
  sourcePlanRef: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      planId: PlanId,
    }),
  ),
  delegatedCompletion: Schema.optional(OrchestrationV2DelegatedCompletionCohort),
  workspacePreparation: Schema.optional(OrchestrationV2WorkspacePreparation),
  workspace: Schema.optionalKey(ChildWorkspaceArtifact),
  /** Starts a new provider conversation; earlier runs stay visible but never reach the provider. */
  freshContext: Schema.optional(Schema.Boolean),
  /** The JSON Schema of the result this run was asked to return as data. */
  outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  /**
   * Its own field, written by its own event: lifecycle writers hold a copy of the run from when
   * the turn started, and their updates must not put an unanswered run back.
   */
  output: Schema.optional(OrchestrationV2RunOutput),
});
export type OrchestrationV2Run = typeof OrchestrationV2Run.Type;

export const OrchestrationV2RunOutputSubmitted = Schema.Struct({
  runId: RunId,
  output: OrchestrationV2RunOutput,
});
export type OrchestrationV2RunOutputSubmitted = typeof OrchestrationV2RunOutputSubmitted.Type;

export function orchestrationV2RunWorkStartedAt(
  run: Pick<OrchestrationV2Run, "workStartedAt" | "startedAt" | "requestedAt">,
): OrchestrationV2Run["requestedAt"] {
  return run.workStartedAt ?? run.startedAt ?? run.requestedAt;
}

export const OrchestrationV2RunAttempt = Schema.Struct({
  id: RunAttemptId,
  // Provider-thread rows can be reused after recovery; retain the native input destination.
  nativeThreadId: Schema.optional(Schema.String),
  runId: RunId,
  attemptOrdinal: PositiveInt,
  rootNodeId: NodeId,
  providerInstanceId: ProviderInstanceId,
  providerThreadId: ProviderThreadId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  reason: Schema.Literals(["initial", "steering_restart", "retry", "provider_recovery"]),
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "superseded",
  ]),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  /** The thread's modes when this attempt's turn started. A later change reaches only the next turn. */
  startedModes: Schema.optional(DelegatedTaskContinuationModes),
  quotaPolicyAtStart: Schema.optional(Schema.String),
  quotaSelectionRevision: Schema.optional(CommandId),
});
export type OrchestrationV2RunAttempt = typeof OrchestrationV2RunAttempt.Type;

export const OrchestrationV2ExecutionNode = Schema.Struct({
  id: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  parentNodeId: Schema.NullOr(NodeId),
  rootNodeId: NodeId,
  kind: Schema.Literals([
    "root_turn",
    "assistant_message",
    "reasoning",
    "plan",
    "todo_list",
    "tool_call",
    "approval_request",
    "user_input_request",
    "subagent",
    "hook",
    "system",
  ]),
  status: Schema.Literals([
    "idle",
    "pending",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ]),
  countsForRun: Schema.Boolean,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
  runtimeRequestId: Schema.NullOr(RuntimeRequestId),
  checkpointScopeId: Schema.NullOr(CheckpointScopeId),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ExecutionNode = typeof OrchestrationV2ExecutionNode.Type;

/** Append-only: phases discovered at runtime join when they start. */
export const OrchestrationV2WorkflowPhase = Schema.Struct({
  index: NonNegativeInt,
  title: TrimmedNonEmptyString,
});
export type OrchestrationV2WorkflowPhase = typeof OrchestrationV2WorkflowPhase.Type;

/** Nested timestamps use epoch milliseconds; only top-level DateTimeUtc fields are remapped for JSON. */
export const OrchestrationV2WorkflowAgent = Schema.Struct({
  index: NonNegativeInt,
  label: TrimmedNonEmptyString,
  agentId: Schema.optional(TrimmedNonEmptyString),
  childThreadId: Schema.optional(ThreadId),
  state: Schema.Literals(["queued", "running", "completed", "failed"]),
  phaseIndex: Schema.optional(NonNegativeInt),
  phaseTitle: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  effort: Schema.optional(TrimmedNonEmptyString),
  speed: Schema.optional(TrimmedNonEmptyString),
  attempt: Schema.optional(NonNegativeInt),
  totalTokens: Schema.optional(NonNegativeInt),
  toolCalls: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
  queuedAt: Schema.optional(NonNegativeInt),
  startedAt: Schema.optional(NonNegativeInt),
  completedAt: Schema.optional(NonNegativeInt),
  prompt: Schema.optional(Schema.NonEmptyString),
  result: Schema.optional(Schema.NonEmptyString),
});
export type OrchestrationV2WorkflowAgent = typeof OrchestrationV2WorkflowAgent.Type;

export const OrchestrationV2WorkflowRunHandles = Schema.Struct({
  runId: Schema.optional(TrimmedNonEmptyString),
  transcriptDir: Schema.optional(TrimmedNonEmptyString),
  scriptPath: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2WorkflowRunHandles = typeof OrchestrationV2WorkflowRunHandles.Type;

export const OrchestrationV2SubagentWorkflow = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyString),
  runHandles: Schema.optional(OrchestrationV2WorkflowRunHandles),
  phases: Schema.Array(OrchestrationV2WorkflowPhase),
  agents: Schema.Array(OrchestrationV2WorkflowAgent),
  totalTokens: Schema.optional(NonNegativeInt),
  toolCalls: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2SubagentWorkflow = typeof OrchestrationV2SubagentWorkflow.Type;

/**
 * Wire-only, for clients that opted in with `acceptDedupedBodies` or `dedupeBodies=1`: the field
 * was blanked because an earlier record on the same response or stream holds the same value.
 * Restore with `@hobotnica/shared/orchestrationV2DedupedBodies`; never store or forward a marked
 * value. Clients restore only these fields, so blanking another field needs a new opt-in.
 */
export const DedupedBodyMarker = Schema.optionalKey(Schema.Literal(true));

/**
 * Wire-only: `result` is a prefix cut at the transport cap. `orchestration.getTurnItem` returns
 * more of it, still marked when it exceeds that larger cap too. Travels with a deduped body.
 */
export const TruncatedBodyMarker = Schema.optionalKey(Schema.Literal(true));

/**
 * Where an app-owned task runs when it runs in a linked environment instead
 * of in a child thread here: that environment and the ordinary thread it runs
 * as there. Such a task has no `childThreadId`.
 */
export const OrchestrationV2RemoteTaskChild = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  label: Schema.String,
  /** The title it launched with there; absent on tasks recorded before it was kept. */
  title: Schema.optional(Schema.String),
  /** The run there that carries the task; absent on tasks recorded before it was kept. */
  runId: Schema.optional(RunId),
  /**
   * Nothing is left to stop there: a stop reached it, was refused for good, or the thread
   * or link is gone. A run ending there by itself sets it too, unless the task here was
   * cancelled or stopped and still owes a stop, which its follower keeps sending across
   * restarts. `false`: a Stop here owes one to a task that already had its result.
   */
  stoppedThere: Schema.optional(Schema.Boolean),
  /**
   * Stops asked for here once the task had its result. The count names the
   * one owed, so each reaches the thread there once however often it is sent.
   */
  stopCount: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2RemoteTaskChild = typeof OrchestrationV2RemoteTaskChild.Type;

export function isTerminalDelegatedTaskStatus(
  status: string,
): status is "completed" | "failed" | "cancelled" | "interrupted" {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export const MaxAutoContinuations = NonNegativeInt.check(Schema.isLessThanOrEqualTo(2));

export const DelegatedStructuredResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("accepted"),
    sourceRunId: RunId,
    value: Schema.Json,
  }),
  Schema.Struct({
    status: Schema.Literals(["missing", "not_requested"]),
    sourceRunId: Schema.Null,
  }),
]);
export type DelegatedStructuredResult = typeof DelegatedStructuredResult.Type;

export const DelegatedVerdict = Schema.Struct({
  verdict: Schema.Literals(["approve", "changes", "block", "warning", "neutral"]),
  summary: Schema.optionalKey(Schema.String),
  blockersCount: Schema.optionalKey(NonNegativeInt),
  majorsCount: Schema.optionalKey(NonNegativeInt),
  minorsCount: Schema.optionalKey(NonNegativeInt),
});

export const OrchestrationV2Subagent = Schema.Struct({
  workspace: Schema.optionalKey(ChildWorkspaceArtifact),
  workspaceAccess: Schema.optionalKey(OrchestrationV2WorkspaceAccess),
  structuredResult: Schema.optionalKey(DelegatedStructuredResult),
  workState: Schema.optionalKey(Schema.Literal("paused")),
  pause: Schema.optionalKey(DelegatedTaskPause),
  remainingAutoContinuations: Schema.optionalKey(MaxAutoContinuations),
  autoResumePending: Schema.optionalKey(Schema.Boolean),
  observedPauseRunId: Schema.optionalKey(RunId),
  cappedOutputDigest: Schema.optionalKey(Schema.String),
  id: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  parentNodeId: NodeId,
  origin: SubagentOrigin,
  createdBy: OrchestrationV2Actor,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  childThreadId: Schema.NullOr(ThreadId),
  remoteChild: Schema.optional(OrchestrationV2RemoteTaskChild),
  nativeTaskRef: Schema.NullOr(OrchestrationV2ProviderRef),
  prompt: Schema.String,
  title: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  modelSelection: Schema.optional(ModelSelection),
  executedModel: Schema.optional(Schema.String),
  wakeGroup: Schema.optionalKey(DelegatedWakeGroup),
  executionTimeoutMs: Schema.optionalKey(DelegatedExecutionTimeoutMs),
  cancellationReason: Schema.optionalKey(DelegatedTaskCancellationReason),
  completionWake: Schema.optional(
    Schema.Literals(["always", "settled_only", "wave_barrier", "group_barrier"]),
  ),
  waveId: Schema.optional(Schema.String),
  rosterName: Schema.optional(Schema.String),
  seatIndex: Schema.optional(NonNegativeInt),
  completionDelivery: Schema.optional(OrchestrationV2DelegatedCompletionTaskDelivery),
  // The run whose unfinished task was cancelled, committed with its Stop.
  cancelledRunId: Schema.optional(RunId),
  status: SubagentStatus,
  progress: Schema.optional(Schema.String),
  workflow: Schema.optional(OrchestrationV2SubagentWorkflow),
  result: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  updatedAt: Schema.DateTimeUtc,
  /** Same as this subagent's previous record on this stream: its snapshot or `subagent.updated`. */
  promptOmitted: DedupedBodyMarker,
  resultOmitted: DedupedBodyMarker,
  resultTruncated: TruncatedBodyMarker,
});
export type OrchestrationV2Subagent = typeof OrchestrationV2Subagent.Type;

export function isOrchestrationV2WorkActive(
  status: OrchestrationV2ExecutionNode["status"],
): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export const OrchestrationV2CheckpointScope = Schema.Struct({
  id: CheckpointScopeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  parentScopeId: Schema.NullOr(CheckpointScopeId),
  providerThreadId: Schema.NullOr(ProviderThreadId),
  kind: Schema.Literals(["root_run", "subagent", "tool", "provider_thread", "manual"]),
  ordinalWithinParent: NonNegativeInt,
  advancesAppRunCount: Schema.Boolean,
  cwd: TrimmedNonEmptyString,
  /** Repository scopes: the folder's display name. */
  label: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * Set on a repository scope: one tracked Git folder the thread reaches, a child of the root
   * scope, holding the tracked path (it stays the same when `cwd` moves). Such a scope uses kind
   * `manual`, because clients already released reject a kind they do not know.
   */
  repositoryPath: Schema.optionalKey(TrimmedNonEmptyString),
  createdAt: Schema.DateTimeUtc,
});
export type OrchestrationV2CheckpointScope = typeof OrchestrationV2CheckpointScope.Type;

export const OrchestrationV2ProviderSession = Schema.Struct({
  id: ProviderSessionId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  status: Schema.Literals(["starting", "ready", "running", "waiting", "stopped", "error"]),
  cwd: TrimmedNonEmptyString,
  model: Schema.NullOr(TrimmedNonEmptyString),
  capabilities: OrchestrationV2ProviderCapabilities,
  extensionStatuses: Schema.optional(
    Schema.Array(
      Schema.Struct({
        key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
        text: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
      }),
    ).check(Schema.isMaxLength(32)),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * The slow step a provider is in while it starts a turn, such as `plugins`. A string, because
   * clients already released reject a literal they do not know; they show the ones they do.
   */
  startupPhase: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  /** Set by a session that serves several threads: the one thread whose start the phase describes. */
  startupPhaseThreadId: Schema.optionalKey(ThreadId),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  lastError: Schema.NullOr(Schema.String),
});
export type OrchestrationV2ProviderSession = typeof OrchestrationV2ProviderSession.Type;

export const OrchestrationV2ProviderSessionDetached = Schema.Struct({
  providerSessionId: ProviderSessionId,
  detachedAt: Schema.DateTimeUtc,
  reason: Schema.optional(Schema.String),
});
export type OrchestrationV2ProviderSessionDetached =
  typeof OrchestrationV2ProviderSessionDetached.Type;

function encodedKind(member: Schema.Top): string {
  const encoded = SchemaAST.toEncoded(member.ast);
  const kind = SchemaAST.isObjects(encoded)
    ? encoded.propertySignatures.find((property) => property.name === "kind")?.type
    : undefined;
  if (kind !== undefined && SchemaAST.isLiteral(kind) && typeof kind.literal === "string") {
    return kind.literal;
  }
  throw new Error("Each member of a kind union needs a literal string `kind`.");
}

function kindUnionWithFallback<
  const Members extends ReadonlyArray<Schema.Top & { readonly Encoded: { readonly kind: string } }>,
  Unknown extends Schema.Top,
>(
  members: Members,
  unknown: (kind: Schema.optional<Schema.String>) => Unknown,
  fallback: (value: Unknown["Type"]) => Schema.Union<Members>["Encoded"],
) {
  const knownKinds: ReadonlySet<string> = new Set(members.map(encodedKind));
  const unknownKind = unknown(
    Schema.optional(
      Schema.String.check(
        Schema.makeFilter(
          (kind: string) => !knownKinds.has(kind) || "A known kind must decode in full.",
        ),
      ),
    ),
  ).pipe(
    Schema.decodeTo(Schema.Union(members), {
      decode: SchemaGetter.transform(fallback),
      encode: SchemaGetter.forbidden(() => "Unknown kinds are decode-only."),
    }),
  );
  return Schema.Union([...members, unknownKind]);
}

const PendingBackgroundTaskFields = {
  command: Schema.optional(Schema.String),
  itemId: Schema.optional(TurnItemId),
  sourceThreadId: Schema.optional(ThreadId),
  taskId: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  /** The subagent task that started this work and waits on it. */
  parentTaskId: Schema.optional(TrimmedNonEmptyString),
  /** Native id of the turn item that started this work, when it is not `taskId`. */
  nativeItemId: Schema.optional(TrimmedNonEmptyString),
  /** The run that was executing when the work first appeared, stamped by the projection. */
  runId: Schema.optional(RunId),
  /**
   * The agent declared it resumes when this work ends, so the thread holds like it does for a
   * subagent. Only the agent knows whether a command is a wait or a dev server it left running.
   */
  awaited: Schema.optional(Schema.Literal(true)),
  needsUserAction: Schema.optional(Schema.Literal(true)),
  needsUserActionAt: Schema.optional(IsoDateTime),
};

export const OrchestrationV2PendingBackgroundTask = kindUnionWithFallback(
  [
    Schema.Struct({
      ...PendingBackgroundTaskFields,
      kind: Schema.Literal("subagent"),
      /** The owning provider thread's instance, populated in derived pending work. */
      providerInstanceId: Schema.optional(ProviderInstanceId),
      childThreadId: Schema.optional(ThreadId),
    }),
    Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("command") }),
    Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("monitor") }),
    Schema.Struct({ ...PendingBackgroundTaskFields, kind: Schema.Literal("background_task") }),
  ],
  (kind) => Schema.Struct({ ...PendingBackgroundTaskFields, kind }),
  ({ kind: _kind, ...rest }) => ({ ...rest, kind: "background_task" }),
);
export type OrchestrationV2PendingBackgroundTask = typeof OrchestrationV2PendingBackgroundTask.Type;

export const OrchestrationV2ProviderThreadNativeMetadata = Schema.Struct({
  cursorStoreCwd: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  title: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updatedAt: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  itemIdentityVersion: Schema.optional(Schema.Literal(2)),
  forkHeadMessageId: Schema.optional(TrimmedNonEmptyString),
  claudeAttachmentBudget: Schema.optional(
    Schema.Struct({ bytesUsed: NonNegativeInt, pagesUsed: NonNegativeInt }),
  ),
  /** MCP app notes already in the Claude session's history: note key to a digest of its text. */
  claudeDeliveredAppContext: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** Digests of the Hobotnica instructions already in this native conversation's history. */
  deliveredInstructions: Schema.optional(
    Schema.Struct({
      nativeThreadId: TrimmedNonEmptyString,
      instructions: Schema.optional(Schema.String),
      runtimeInstructions: Schema.optional(Schema.String),
    }),
  ),
});
export type OrchestrationV2ProviderThreadNativeMetadata =
  typeof OrchestrationV2ProviderThreadNativeMetadata.Type;

export const OrchestrationV2ProviderGoalStatus = Schema.Literals([
  "active",
  "paused",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
]);
export type OrchestrationV2ProviderGoalStatus = typeof OrchestrationV2ProviderGoalStatus.Type;

export const OrchestrationV2ProviderGoal = Schema.Struct({
  objective: TrimmedNonEmptyString,
  status: OrchestrationV2ProviderGoalStatus,
  tokensUsed: Schema.optional(NonNegativeInt),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  timeUsedSeconds: Schema.optional(NonNegativeInt),
  checks: Schema.optional(NonNegativeInt),
  lastCheck: Schema.optional(Schema.String),
});
export type OrchestrationV2ProviderGoal = typeof OrchestrationV2ProviderGoal.Type;

export const OrchestrationV2ProviderThread = Schema.Struct({
  id: ProviderThreadId,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  providerSessionId: Schema.NullOr(ProviderSessionId),
  appThreadId: Schema.NullOr(ThreadId),
  ownerNodeId: Schema.NullOr(NodeId),
  nativeThreadRef: Schema.NullOr(OrchestrationV2ProviderRef),
  nativeConversationHeadRef: Schema.NullOr(OrchestrationV2ProviderRef),
  status: Schema.Literals(["not_loaded", "idle", "active", "archived", "closed", "error"]),
  firstRunOrdinal: Schema.NullOr(PositiveInt),
  lastRunOrdinal: Schema.NullOr(PositiveInt),
  handoffIds: Schema.Array(ContextHandoffId),
  forkedFrom: Schema.NullOr(
    Schema.Struct({
      providerThreadId: ProviderThreadId,
      providerTurnId: Schema.optional(ProviderTurnId),
    }),
  ),
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationV2PendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  contextUsage: Schema.optional(Schema.NullOr(ThreadTokenUsageSnapshot)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  nativeMetadata: Schema.optional(Schema.NullOr(OrchestrationV2ProviderThreadNativeMetadata)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ProviderThread = typeof OrchestrationV2ProviderThread.Type;

export const OrchestrationV2HistoricalMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  runStatus: Schema.optional(Schema.String),
  /** The server resumed the thread after a usage limit; the text is not a new instruction. */
  usageLimitResume: Schema.optional(Schema.Boolean),
  /** A bare `/compact`. One sent with attachments is an ordinary prompt and is not marked. */
  compactionCommand: Schema.optional(Schema.Boolean),
  /** An agent, a schedule or the server supplied this user-role prompt. */
  automatedPrompt: Schema.optional(Schema.Boolean),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  itemId: TurnItemId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  status: Schema.String,
  kind: Schema.String,
});
export type OrchestrationV2HistoricalMessage = typeof OrchestrationV2HistoricalMessage.Type;

export const OrchestrationV2ContextHandoff = Schema.Struct({
  id: ContextHandoffId,
  transferId: Schema.optional(Schema.NullOr(ContextTransferId)),
  threadId: ThreadId,
  targetRunId: RunId,
  fromProviderThreadIds: Schema.Array(ProviderThreadId),
  toProviderThreadId: ProviderThreadId,
  coveredRunOrdinals: Schema.Struct({
    from: PositiveInt,
    to: PositiveInt,
  }),
  strategy: Schema.Literals([
    "delta_since_target_last_seen",
    "fork_delta_summary",
    "full_thread_summary",
    "checkpoint_summary",
    "manual_context",
  ]),
  status: Schema.Literals(["pending", "ready", "failed", "superseded"]),
  summaryMessageId: Schema.NullOr(MessageId),
  summaryText: Schema.String,
  history: Schema.optional(
    Schema.Struct({
      messages: Schema.Array(OrchestrationV2HistoricalMessage),
      coverage: Schema.String,
      omittedItems: NonNegativeInt,
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
      /**
       * Tool items too old to fit, counted in `omittedItems` but never read or listed by ID. They
       * cover the run through this ordinal; a restarted run can gain later items.
       */
      omittedRuns: Schema.optional(
        Schema.Array(Schema.Struct({ runId: RunId, throughOrdinal: NonNegativeInt })),
      ),
    }),
  ),
  delivery: Schema.optional(
    Schema.Struct({
      nativeThreadId: Schema.String,
      status: Schema.Literals(["pending", "injected", "inline"]),
      itemIds: Schema.Array(TurnItemId),
      omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
    }),
  ),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
  createdByProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ContextHandoff = typeof OrchestrationV2ContextHandoff.Type;

export const OrchestrationV2ProviderTurn = Schema.Struct({
  id: ProviderTurnId,
  providerThreadId: ProviderThreadId,
  nodeId: NodeId,
  runAttemptId: Schema.NullOr(RunAttemptId),
  nativeTurnRef: Schema.NullOr(OrchestrationV2ProviderRef),
  /** The native session that held this turn, when a provider can move a thread between sessions. */
  nativeThreadRef: Schema.optional(OrchestrationV2ProviderRef),
  ordinal: PositiveInt,
  status: Schema.Literals([
    "pending",
    "running",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
  ]),
  startedAt: Schema.NullOr(Schema.DateTimeUtc),
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  tokenUsage: Schema.optional(OrchestrationV2ProviderTurnTokenUsage),
  turnTokenUsage: Schema.optional(TurnTokenUsage),
  /** The model the provider reported running this turn's root agent, which can differ from the requested one. */
  model: Schema.optional(TrimmedNonEmptyString),
  /** True when the provider dropped this turn's request before persisting it to native history. */
  promptDropped: Schema.optional(Schema.Literal(true)),
  quotaPolicyConfirmed: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2ProviderTurn = typeof OrchestrationV2ProviderTurn.Type;

export function isDeliveredProviderTurn(
  turn: Pick<OrchestrationV2ProviderTurn, "promptDropped">,
): boolean {
  return turn.promptDropped !== true;
}

/** Codex goals can span multiple native turns within one attempt. */
export function latestProviderTurnForAttempt<
  Turn extends Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal">,
>(
  providerTurns: ReadonlyArray<Turn>,
  attemptId: RunAttemptId | null | undefined,
): Turn | undefined {
  let latest: Turn | undefined;
  for (const turn of providerTurns) {
    if (attemptId == null || turn.runAttemptId !== attemptId) continue;
    if (latest === undefined || turn.ordinal > latest.ordinal) latest = turn;
  }
  return latest;
}

/** A queued provider thread reserves a seat for the next run; it does not own the thread yet. */
export function isQueuedProviderThreadPlaceholder(
  providerThread: Pick<
    OrchestrationV2ProviderThread,
    "status" | "firstRunOrdinal" | "nativeThreadRef" | "providerSessionId"
  >,
): boolean {
  return (
    providerThread.status === "not_loaded" &&
    providerThread.firstRunOrdinal === null &&
    providerThread.nativeThreadRef === null &&
    providerThread.providerSessionId === null
  );
}

export const OrchestrationV2RuntimeRequest = Schema.Struct({
  id: RuntimeRequestId,
  nodeId: NodeId,
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeRequestRef: Schema.NullOr(OrchestrationV2ProviderRef),
  kind: Schema.Union([
    ProviderRequestKind,
    Schema.Literals(["dynamic_tool_call", "user_input", "auth_refresh"]),
  ]),
  status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
  responseCapability: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("live"),
      providerSessionId: ProviderSessionId,
      supportsFeedback: Schema.optional(Schema.Boolean),
    }),
    Schema.Struct({ type: Schema.Literal("message") }),
    Schema.Struct({ type: Schema.Literal("not_resumable"), reason: Schema.String }),
  ]),
  createdAt: Schema.DateTimeUtc,
  resolvedAt: Schema.NullOr(Schema.DateTimeUtc),
  decision: Schema.optional(ProviderApprovalDecision),
  feedback: Schema.optional(Schema.String),
  answers: Schema.optional(ProviderUserInputAnswers),
});
export type OrchestrationV2RuntimeRequest = typeof OrchestrationV2RuntimeRequest.Type;

/** Live questions a running provider turn waits on. A message steered into that turn never reaches them. */
export function liveQuestionRequestIds(projection: {
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "id" | "status">>;
}): Array<RuntimeRequestId> {
  const running = new Set(
    projection.providerTurns.flatMap((turn) => (turn.status === "running" ? [turn.id] : [])),
  );
  return projection.runtimeRequests.flatMap((request) =>
    request.status === "pending" &&
    request.kind === "user_input" &&
    request.responseCapability.type === "live" &&
    request.providerTurnId !== null &&
    running.has(request.providerTurnId)
      ? [request.id]
      : [],
  );
}

const SubagentNotificationSource = Schema.Struct({
  kind: Schema.Literal("subagent"),
  childThreadId: Schema.optional(ThreadId),
});
const CommandNotificationSource = Schema.Struct({ kind: Schema.Literal("command") });
const OrchestrationV2NotificationOutcome = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "updated",
  "unknown",
]);
/** One pull request's part of a wake, which stands alone once the others are outdated. */
export const PullRequestWakeSection = Schema.Struct({
  text: Schema.String,
  outcome: OrchestrationV2NotificationOutcome,
  summary: TrimmedNonEmptyString,
});
const MonitorPullRequestStamp = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  watchStartedAt: IsoDateTime,
  /** Null when the wake is not about one head, so a newer push does not outdate it. */
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  watchEnded: Schema.optional(Schema.Boolean),
  /** Set on a wake covering several pull requests. */
  section: Schema.optional(PullRequestWakeSection),
});

/** Encode legacy background_command/background_task shapes first so older clients accept command/subagent sources. */
export const OrchestrationV2NotificationSource = kindUnionWithFallback(
  [
    Schema.Struct({
      kind: Schema.Literal("delegated_task"),
      taskIds: Schema.Array(NodeId),
      childThreadId: Schema.optional(ThreadId),
    }),
    Schema.Struct({
      kind: Schema.Literal("background_task"),
      work: Schema.Literal("subagent"),
      childThreadId: Schema.optional(ThreadId),
    }).pipe(
      Schema.decodeTo(Schema.toType(SubagentNotificationSource), {
        decode: SchemaGetter.transform(({ childThreadId }) =>
          childThreadId === undefined
            ? { kind: "subagent" as const }
            : { kind: "subagent" as const, childThreadId },
        ),
        encode: SchemaGetter.transform(({ childThreadId }) => ({
          kind: "background_task" as const,
          work: "subagent" as const,
          ...(childThreadId === undefined ? {} : { childThreadId }),
        })),
      }),
    ),
    Schema.Struct({ kind: Schema.Literal("background_command").transform("command") }),
    SubagentNotificationSource,
    CommandNotificationSource,
    Schema.Struct({
      kind: Schema.Literal("monitor"),
      pullRequest: Schema.optional(MonitorPullRequestStamp),
      /** The other pull requests one wake covers; outdated ones leave it before it starts. */
      otherPullRequests: Schema.optional(Schema.Array(MonitorPullRequestStamp)),
    }),
    Schema.Struct({ kind: Schema.Literal("background_task") }),
    Schema.Struct({ kind: Schema.Literal("system") }),
  ],
  (kind) => Schema.Struct({ kind }),
  () => ({ kind: "background_task" }),
);
export type OrchestrationV2NotificationSource = typeof OrchestrationV2NotificationSource.Type;

export const OrchestrationV2Notification = Schema.Struct({
  source: OrchestrationV2NotificationSource,
  outcome: OrchestrationV2NotificationOutcome,
  summary: TrimmedNonEmptyString,
  detail: Schema.optional(Schema.String),
});
export type OrchestrationV2Notification = typeof OrchestrationV2Notification.Type;

/** Why Hobotnica compacted a thread on its own, on the `/compact` it sent. */
export const OrchestrationV2IdleCompaction = Schema.Literals(["beforeCacheExpires", "onReturn"]);
export type OrchestrationV2IdleCompaction = typeof OrchestrationV2IdleCompaction.Type;

export const OrchestrationV2ConversationMessage = Schema.Struct({
  suppressedRosterIds: Schema.optional(Schema.Array(Schema.String)),
  notification: Schema.optional(OrchestrationV2Notification),
  ...OrchestrationV2CreationFields,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /** A message that named no model; it runs on the thread's selection at start. */
  followsThreadSelection: Schema.optional(Schema.Literal(true)),
  senderThreadId: Schema.optional(ThreadId),
  linkedSender: Schema.optional(OrchestrationV2LinkedSender),
  idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
  /**
   * The message is the script a provider-native workflow run executes, not prose. Clients show
   * the workflow's opening instead and keep the script behind a disclosure.
   */
  workflowScript: Schema.optional(Schema.Boolean),
  id: MessageId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  role: Schema.Literals(["user", "assistant", "system"]),
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  streaming: Schema.Boolean,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  delegatedCompletion: Schema.optional(
    Schema.Struct({
      parentRunId: RunId,
      generation: PositiveInt,
      taskIds: Schema.Array(NodeId),
      waveNoticeId: Schema.optional(Schema.String),
    }),
  ),
});
export type OrchestrationV2ConversationMessage = typeof OrchestrationV2ConversationMessage.Type;

export const OrchestrationV2PlanStep = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  status: SubagentPlanStepStatus,
  durationAnchorAt: Schema.optional(IsoDateTime),
  durationMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationV2PlanStep = typeof OrchestrationV2PlanStep.Type;

const OrchestrationV2PlanArtifactBaseFields = {
  id: PlanId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: NodeId,
  status: Schema.Literals(["draft", "active", "completed", "superseded"]),
  detailInTurnItem: Schema.optional(Schema.Literal(true)),
} as const;

export const OrchestrationV2PlanArtifact = Schema.Union([
  Schema.Struct({
    ...OrchestrationV2PlanArtifactBaseFields,
    kind: Schema.Literal("proposed_plan"),
    markdown: Schema.String,
  }),
  Schema.Struct({
    ...OrchestrationV2PlanArtifactBaseFields,
    kind: Schema.Literal("todo_list"),
    steps: Schema.Array(OrchestrationV2PlanStep),
    explanation: Schema.optional(Schema.String),
  }),
]);
export type OrchestrationV2PlanArtifact = typeof OrchestrationV2PlanArtifact.Type;

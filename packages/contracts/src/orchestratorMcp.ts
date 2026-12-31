import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { DelegatedTaskPause, SubagentTelemetryEntry } from "./subagentTelemetry.ts";
import { WaveWakePolicy } from "./settings.ts";
import {
  ContextTransferId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ProviderInteractionMode, ProviderRequestKind, RuntimeMode } from "./providerPolicy.ts";
import { PullRequestState } from "./pullRequest.ts";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLinkSource,
} from "./threadPullRequest.ts";
import { MAX_SECRET_REQUEST_TIMEOUT_MS, secretRequestPageUrl } from "./secretRequest.ts";
import { ThreadMetadataClientRequestId } from "./threadMetadataMcp.ts";
import { LastThreadTitleRegeneration, ThreadTitleRegeneration } from "./threadTitle.ts";
import {
  DelegatedStructuredResult,
  DelegatedExecutionTimeoutMs,
  DelegatedTaskCancellationReason,
  DelegatedVerdict,
  DelegatedWakeGroup,
  MaxAutoContinuations,
  RunLedgerRollup,
  OrchestrationV2Actor,
  OrchestrationV2ChiefOfStaffScope,
  OrchestrationV2CreationSource,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2RunStatus,
  OrchestrationV2ShellThreadStatus,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  ChildWorkspaceArtifact,
  isProviderNativeSubagentThread,
} from "./orchestrationV2.ts";
import { ProviderOptionSelection, ProviderOptionSelectionValue } from "./model.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const OrchestratorMcpThreadSearchScope = Schema.Literals([
  "messages",
  "activity",
  "subagents",
  "all",
]);

export const OrchestratorMcpActivityKind = Schema.Literals([
  "proposed_plan",
  "todo_list",
  "file_change",
  "error",
  "command",
]);

const extendedSearchHitFields = {
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  snippet: Schema.String.check(Schema.isMaxLength(240)),
};

export const OrchestratorMcpActivitySearchHit = Schema.Struct({
  ...extendedSearchHitFields,
  source: Schema.Literal("activity"),
  turnItemId: TurnItemId,
  activityKind: OrchestratorMcpActivityKind,
});

export const OrchestratorMcpSubagentSearchHit = Schema.Struct({
  ...extendedSearchHitFields,
  source: Schema.Literal("subagent"),
  childThreadId: ThreadId,
  parentThreadId: ThreadId,
  messageId: MessageId,
  role: Schema.Literals(["user", "assistant"]),
});

const OrchestratorMcpPrompt = TrimmedNonEmptyString.check(Schema.isMaxLength(120_000));
const OrchestratorMcpTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
export const OrchestratorMcpClientRequestId = ThreadMetadataClientRequestId;

const OrchestratorMcpTargetOptionsFromRecord = Schema.Record(
  Schema.String,
  ProviderOptionSelectionValue,
).pipe(
  Schema.decodeTo(
    Schema.Array(ProviderOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) =>
        Effect.succeed(
          Object.entries(record)
            .sort(([left], [right]) => (left < right ? -1 : Number(left !== right)))
            .map(([id, value]) => ({ id, value })),
        ),
      encode: (selections: ReadonlyArray<ProviderOptionSelection>) =>
        Effect.succeed(
          Object.fromEntries(selections.map((selection) => [selection.id, selection.value])),
        ),
    }),
  ),
);

// Shared with `apps/server/src/mcp/advertisedJsonSchema.ts`: `tools/list` shows this AST in the
// schema's place, and decoding ignores it.
export const MCP_ADVERTISED_SCHEMA_KEY = "hobotnica/mcp/advertisedSchema" as const;

// Decodes both forms, but only invites the record, so each listing carries one shape.
export const OrchestratorMcpTargetOptions = Schema.Union([
  Schema.Array(ProviderOptionSelection),
  OrchestratorMcpTargetOptionsFromRecord,
]).annotate({
  [MCP_ADVERTISED_SCHEMA_KEY]: Schema.Record(Schema.String, ProviderOptionSelectionValue).ast,
});
export type OrchestratorMcpTargetOptions = typeof OrchestratorMcpTargetOptions.Type;

export const OrchestratorMcpTarget = Schema.Struct({
  providerInstanceId: Schema.optional(
    ProviderInstanceId.annotate({
      description: "From `orchestrator_capabilities`.",
    }),
  ),
  driverKind: Schema.optional(
    ProviderDriverKind.annotate({
      description: "Prefer `providerInstanceId`.",
    }),
  ),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(
    OrchestratorMcpTargetOptions.annotate({
      description: "Use advertised options. {} clears.",
    }),
  ),
});
export type OrchestratorMcpTarget = typeof OrchestratorMcpTarget.Type;

export const OrchestratorMcpRuntimeMode = Schema.Union([Schema.Literal("inherit"), RuntimeMode]);
export type OrchestratorMcpRuntimeMode = typeof OrchestratorMcpRuntimeMode.Type;

export const OrchestratorMcpInteractionMode = Schema.Union([
  Schema.Literal("inherit"),
  ProviderInteractionMode,
]);
export type OrchestratorMcpInteractionMode = typeof OrchestratorMcpInteractionMode.Type;

export const OrchestratorMcpTaskRole = Schema.Literals([
  "implementation",
  "research",
  "review",
  "design",
  "test",
  "general",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export const OrchestratorMcpDelegatedTaskStatus = Schema.Literals([
  "queued",
  "starting",
  "running",
  "waiting",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpDelegatedTaskStatus = typeof OrchestratorMcpDelegatedTaskStatus.Type;

export const OrchestratorMcpTerminalDelegatedTaskStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type OrchestratorMcpTerminalDelegatedTaskStatus =
  typeof OrchestratorMcpTerminalDelegatedTaskStatus.Type;

export const MAX_DELEGATED_RESULT_BYTES = 16_000;
const MAX_DELEGATED_RESULT_BYTES_LABEL = MAX_DELEGATED_RESULT_BYTES.toLocaleString("en-US");

const OutputSchemaValue = Schema.Union([
  Schema.Record(Schema.String, Schema.Json),
  Schema.Literal(false),
]);
const DelegateOutputSchema = Schema.optionalKey(
  OutputSchemaValue.annotate({
    description: `JSON Schema for the result. The child submits with hobotnica_submit_output; the value returns as structuredResult (${MAX_DELEGATED_RESULT_BYTES_LABEL}-byte cap). role "review" implies a verdict schema unless this is false (no structured result).`,
  }),
);

const DelegateContextMode = Schema.Literals(["none", "parent_digest", "fork_latest_stable"]);
const WorktreeOverrides = {
  baseRef: Schema.optionalKey(TrimmedNonEmptyString),
  branch: Schema.optionalKey(TrimmedNonEmptyString),
};

// Described copies: rosters, stored events and other tools use the shared schemas undescribed.
const DelegateWakeGroup = DelegatedWakeGroup.annotate({
  description:
    "Wake once, after every task sharing this value in your run settles. Add the whole batch before any settles; a settled group is closed (max 100). A question or a pause not auto-continued still wakes you.",
});
const DelegateMaxAutoContinuations = MaxAutoContinuations.annotate({
  description:
    "0 to 2 automatic continuations after a provider turn limit, when resumable. Default 1; 0 disables request-limit continuations.",
});
const DelegateRole = OrchestratorMcpTaskRole.annotate({
  description:
    'Opens the brief with "Act as the <role> sub-agent for this task." (except general). research and review are read-only where the driver enforces it.',
});
const DelegateTaskBrief = OrchestratorMcpPrompt.annotate({
  description:
    'Brief for a child with no history. State the output you need and cap the final report, e.g. "under 300 words".',
});

const Isolation = Schema.Literals(["shared", "worktree"]);

export const OrchestratorMcpDelegateTaskInput = Schema.Struct({
  wakeGroup: Schema.optionalKey(DelegateWakeGroup),
  executionTimeoutMs: Schema.optionalKey(DelegatedExecutionTimeoutMs).annotate({
    description: "Execution cap in ms; omit unless bounded or requested.",
  }),
  ...WorktreeOverrides,
  contextMode: Schema.optionalKey(DelegateContextMode).annotate({
    description: "Filtered stable history.",
  }),
  outputSchema: DelegateOutputSchema,
  maxAutoContinuations: Schema.optionalKey(DelegateMaxAutoContinuations),
  task: DelegateTaskBrief,
  // Some providers send the whole target object as JSON text.
  target: Schema.optional(
    Schema.Union([OrchestratorMcpTarget, Schema.fromJsonString(OrchestratorMcpTarget)]),
  ),
  title: Schema.optional(OrchestratorMcpTitle),
  role: Schema.optional(DelegateRole),
  isolation: Schema.optional(
    Isolation.annotate({
      description:
        "Give confined children contents or in-worktree paths. Skip installs covered by a parallel or blocking setup script.",
    }),
  ),
  mode: Schema.optional(
    Schema.Literals(["async", "wait"]).annotate({
      description:
        "Default async; wait only if needed this turn. A question or approval ends the wait.",
    }),
  ),
  timeoutMs: Schema.optional(Schema.Finite).annotate({
    description: "Wait only, max 45 s. A timeout does not cancel the child.",
  }),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  runtimeMode: Schema.optional(
    OrchestratorMcpRuntimeMode.annotate({
      description:
        "User-requested only; capped by yours. Narrow modes pause for human approval, not read-only.",
    }),
  ),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});
export type OrchestratorMcpDelegateTaskInput = typeof OrchestratorMcpDelegateTaskInput.Type;

const WaveTaskTarget = Schema.Struct({
  providerInstanceId: Schema.optional(ProviderInstanceId),
  driverKind: Schema.optional(ProviderDriverKind),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(OrchestratorMcpTargetOptions),
});

// delegate_task's seat fields. Every session already lists delegate_task, so the seat copies of
// its longest descriptions are dropped.
const WaveTask = OrchestratorMcpDelegateTaskInput.mapFields((fields) => ({
  executionTimeoutMs: Schema.optionalKey(DelegatedExecutionTimeoutMs),
  ...Struct.pick(fields, ["baseRef", "branch", "task", "title", "role", "interactionMode"]),
  outputSchema: Schema.optionalKey(OutputSchemaValue),
  isolation: Schema.optional(Isolation),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  target: Schema.optional(WaveTaskTarget),
}));

export const OrchestratorMcpDelegateWaveInput = Schema.Struct({
  baseRef: WorktreeOverrides.baseRef,
  contextMode: Schema.optionalKey(DelegateContextMode),
  sharedContext: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(32_000)).annotate({
      description: "Appended to every seat brief (max 32,000 chars; 2,000,000 bytes total).",
    }),
  ),
  maxAutoContinuations: Schema.optionalKey(DelegateMaxAutoContinuations),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  title: Schema.optional(OrchestratorMcpTitle),
  roster: Schema.optional(TrimmedNonEmptyString),
  brief: Schema.optional(
    OrchestratorMcpPrompt.annotate({ description: "Roster only: shared brief." }),
  ),
  seatBriefs: Schema.optional(
    Schema.Array(OrchestratorMcpPrompt)
      .check(Schema.isMinLength(1))
      .annotate({ description: "Roster only: per-seat briefs in order." }),
  ),
  tasks: Schema.optional(
    Schema.Array(WaveTask)
      .check(Schema.isMinLength(1))
      .annotate({ description: "One delegate_task per seat." }),
  ),
  maxParallel: Schema.optional(
    PositiveInt.annotate({
      description: "Omit to run all seats (or roster default); excess queues at maxConcurrent.",
    }),
  ),
  wakePolicy: Schema.optional(
    WaveWakePolicy.annotate({
      description:
        "Wake when all settle; first_failure_or_all: also on first failure to inspect/replace; each: per seat (max 20). Default: the roster's policy, else all_settled.",
    }),
  ),
}).check(
  Schema.makeFilter((input) => {
    const sources =
      Number(input.brief !== undefined) +
      Number(input.seatBriefs !== undefined) +
      Number(input.tasks !== undefined);
    if (input.roster === undefined) {
      return (
        (input.tasks !== undefined && sources === 1) ||
        "Pass tasks alone, or a roster with brief, seatBriefs, or per-seat tasks."
      );
    }
    return (
      sources === 1 || "Pass a roster with exactly one of brief, seatBriefs, or per-seat tasks."
    );
  }),
);
export type OrchestratorMcpDelegateWaveInput = typeof OrchestratorMcpDelegateWaveInput.Type;

const OrchestratorMcpWaveMemberStatus = Schema.Literals([
  "queued",
  "scheduled",
  "waiting",
  "skipped",
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/** Why a seat failed before it had a task, already bounded to one short line. */
const LaunchFailureReason = Schema.optionalKey(Schema.String);

export const DelegateWaveMember = Schema.Struct({
  seatIndex: NonNegativeInt,
  label: Schema.optionalKey(Schema.String),
  status: OrchestratorMcpWaveMemberStatus,
  taskId: Schema.optionalKey(NodeId),
  childThreadId: Schema.optionalKey(ThreadId),
  launchFailureReason: LaunchFailureReason,
});
export type DelegateWaveMember = typeof DelegateWaveMember.Type;

export const OrchestratorMcpDelegateWaveResult = Schema.Struct({
  waveId: Schema.String,
  memberCount: PositiveInt,
  warnings: Schema.optional(Schema.Array(Schema.String)),
  members: Schema.optionalKey(Schema.Array(DelegateWaveMember)),
  membersOmitted: Schema.optionalKey(PositiveInt),
});
export type OrchestratorMcpDelegateWaveResult = typeof OrchestratorMcpDelegateWaveResult.Type;

/** Why `hobotnica_thread_send` refused a thread whose turn waits on these live questions. */
export const orchestratorMcpQuestionBlocksSend = (
  threadId: string,
  requestIds: ReadonlyArray<string>,
): string =>
  `Nothing was sent: thread ${threadId} is waiting on a question, and a message cannot reach it. Read the question with hobotnica_pending_request action read, threadId ${threadId}, and requestId ${requestIds.join(" or ")}. Answer it with action respond only when the answer follows from the user's instructions; otherwise ask the user. Never guess an answer.`;

/** Why a send refused a subagent its provider runs. Nothing was sent or claimed. */
export const orchestratorMcpReadOnlySubagentSend = (input: {
  readonly threadId: string;
  readonly parentThreadId: string | null;
  readonly callerIsParent: boolean;
}): string => {
  const next = input.callerIsParent
    ? " It is your own subagent: use your provider's subagent tool if it can still reach it."
    : input.parentThreadId === null
      ? ""
      : ` To change its work, message its parent thread ${input.parentThreadId}.`;
  return `Nothing was sent: thread ${input.threadId} is a subagent its provider runs, so it is read-only. Do not send to it again. hobotnica_thread_read shows its work.${next}`;
};

/** `readOnly` for a list or read result: set only on provider-run subagents, which refuse sends. */
export const orchestratorMcpThreadReadOnly = (
  thread: Parameters<typeof isProviderNativeSubagentThread>[0],
): { readonly readOnly?: true } =>
  isProviderNativeSubagentThread(thread) ? { readOnly: true } : {};

/**
 * `next` for a `queue` send. Agents repeat the mode of their earlier sends, so the result is where
 * one that queued an urgent message can still deliver it, and where the habit is broken.
 * `promote` is absent for callers without `hobotnica_queue`.
 */
export const orchestratorMcpQueueSendNext = (
  delivery: string,
  promote: { readonly threadId: string; readonly queuedRunId: string } | undefined,
): string => {
  if (delivery !== "queued")
    return "The thread was idle, so this started at once and `queue` had no effect. Keep `queue` for separate, later work. Omit `mode` on an addendum or correction: `queue` hides it from a running turn until that turn ends.";
  const urgent =
    promote === undefined
      ? ""
      : ` If the turn is waiting for it, or it changes or informs what the turn is doing (a go-ahead, a release, an answer, a contract, a correction), call \`hobotnica_queue\` with ${JSON.stringify({ action: "promote_to_steer", ...promote })} now. Leave it queued only if it is separate, later work.`;
  return `Not delivered yet: the thread is mid-turn and will finish that turn without seeing this.${urgent} Keep \`queue\` for separate, later work. Omit \`mode\` on an addendum or correction, so the running turn sees it.`;
};

// Set only on results for still-running tasks whose completion will wake the parent.
export const ORCHESTRATOR_MCP_RUNNING_TASK_NEXT =
  "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.";
/** For a thread run the caller watches, which wakes it like a running task's completion. */
export const ORCHESTRATOR_MCP_WATCHED_THREAD_NEXT =
  "Completion or a blocker wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.";
// A string, not a literal: linked environments on other versions send their own wording.
const OrchestratorMcpRunningTaskNext = Schema.String;

// Optional: linked environments on older versions omit it.
const OrchestratorMcpExecutedModel = Schema.NullOr(Schema.String).annotate({
  description:
    "Model the provider reported running, or null when unavailable. Can differ from the requested `model`.",
});

const PendingTaskApproval = Schema.Struct({
  requestId: RuntimeRequestId,
  kind: ProviderRequestKind,
  runId: RunId,
});

const telemetry = SubagentTelemetryEntry.fields;
const TaskTelemetry = Schema.Struct({
  phase: telemetry.phase,
  activeToolName: telemetry.activeToolName,
  currentActivityLabel: telemetry.currentActivityLabel,
  toolCallCount: telemetry.toolCallCount,
  lastTurnActivityAtMs: telemetry.lastTurnActivityAtMs,
  planProgress: telemetry.planProgress,
  tokenUsage: telemetry.tokenUsage,
  workingSet: Schema.Array(Schema.String).check(Schema.isMaxLength(8)),
  failureClass: telemetry.failureClass,
  pendingApproval: Schema.NullOr(PendingTaskApproval),
});

export const OrchestratorMcpDelegateTaskResult = Schema.Struct({
  cancellationReason: Schema.optionalKey(DelegatedTaskCancellationReason),
  workspace: Schema.optionalKey(ChildWorkspaceArtifact),
  structuredResult: Schema.optionalKey(DelegatedStructuredResult),
  warnings: Schema.optional(Schema.Array(Schema.String)),
  taskId: NodeId,
  /** Null for a task that runs in a linked environment; see `remoteChild`. */
  childThreadId: Schema.NullOr(ThreadId),
  /** The linked environment and thread a remote task runs as. */
  remoteChild: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
  link: Schema.optional(Schema.String),
  childRunId: Schema.NullOr(RunId),
  childNodeId: NodeId,
  status: OrchestratorMcpDelegatedTaskStatus.annotate({
    description:
      "starting means the child's provider has not started its turn yet, so no work has begun.",
  }),
  workState: Schema.Literals(["working", "waiting_for_children", "paused", "result_available"]),
  pause: Schema.optionalKey(DelegatedTaskPause),
  hasPendingChildRuns: Schema.Boolean,
  latestTerminalRunId: Schema.NullOr(RunId),
  latestTerminalStatus: Schema.NullOr(OrchestratorMcpTerminalDelegatedTaskStatus),
  latestTerminalSummary: Schema.NullOr(Schema.String),
  latestTerminalResultContextTransferId: Schema.NullOr(ContextTransferId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.NullOr(Schema.String),
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
  summary: Schema.NullOr(Schema.String),
  summaryTruncated: Schema.optionalKey(Schema.Boolean),
  failure: Schema.optionalKey(
    Schema.Struct({
      class: OrchestrationV2ProviderFailureClass,
      code: Schema.NullOr(Schema.String),
      retryable: Schema.NullOr(Schema.Boolean),
    }),
  ),
  usageLimit: Schema.optionalKey(
    Schema.Struct({
      limitedUntil: IsoDateTime,
    }),
  ),
  resultContextTransferId: Schema.NullOr(ContextTransferId),
  hasPendingQuestion: Schema.Boolean.annotate({
    description:
      "A question blocks the child and ends a wait. Answer via `hobotnica_pending_request` on `childThreadId`, or the user does.",
  }),
  telemetry: Schema.optionalKey(TaskTelemetry),
  pendingApproval: Schema.NullOr(PendingTaskApproval).annotate({
    description: "Oldest pending approval, or null. Ends a wait. Grants no approval rights.",
  }),
  waitTimedOut: Schema.Boolean.annotate({
    description: "True only on the timed-out wait call. The child keeps running.",
  }),
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
});
export type OrchestratorMcpDelegateTaskResult = typeof OrchestratorMcpDelegateTaskResult.Type;

/** An accepted structured value too large to inline; `task_status({ taskId })` returns it in full. */
export const OrchestratorMcpStructuredResultHandle = Schema.Struct({
  status: Schema.Literal("accepted"),
  sourceRunId: RunId,
  valueOmitted: Schema.Literal(true),
  verdict: Schema.optionalKey(
    Schema.Struct({
      verdict: DelegatedVerdict.fields.verdict,
      blockersCount: DelegatedVerdict.fields.blockersCount,
      majorsCount: DelegatedVerdict.fields.majorsCount,
      minorsCount: DelegatedVerdict.fields.minorsCount,
    }),
  ),
});
export type OrchestratorMcpStructuredResultHandle =
  typeof OrchestratorMcpStructuredResultHandle.Type;

const fullTaskResult = OrchestratorMcpDelegateTaskResult.fields;
const [readyWorkspace, unavailableWorkspace] = ChildWorkspaceArtifact.members;

// An allowlist: a key the full record gains is dropped from compact rows until it is added here
// and to the server's compactTaskResult.
export const OrchestratorMcpCompactTaskResult = Schema.Struct({
  taskId: fullTaskResult.taskId,
  childThreadId: fullTaskResult.childThreadId,
  remoteChild: fullTaskResult.remoteChild,
  link: fullTaskResult.link,
  status: fullTaskResult.status,
  workState: fullTaskResult.workState,
  cancellationReason: fullTaskResult.cancellationReason,
  latestTerminalStatus: Schema.optionalKey(OrchestratorMcpTerminalDelegatedTaskStatus),
  summary: fullTaskResult.summary,
  summaryTruncated: fullTaskResult.summaryTruncated,
  structuredResult: Schema.optionalKey(
    Schema.Union([DelegatedStructuredResult, OrchestratorMcpStructuredResultHandle]),
  ),
  pause: Schema.optionalKey(
    Schema.Struct({
      sourceRunId: DelegatedTaskPause.fields.sourceRunId,
      reason: DelegatedTaskPause.fields.reason,
      canContinueInSession: DelegatedTaskPause.fields.canContinueInSession,
      remainingContinuations: DelegatedTaskPause.fields.remainingContinuations,
    }),
  ),
  hasPendingQuestion: Schema.optionalKey(Schema.Literal(true)),
  pendingApproval: Schema.optionalKey(PendingTaskApproval),
  workspace: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        status: readyWorkspace.fields.status,
        branch: readyWorkspace.fields.branch,
        worktreePath: readyWorkspace.fields.worktreePath,
        headCommitSha: readyWorkspace.fields.headCommitSha,
        commitCount: readyWorkspace.fields.commitCount,
        dirtyFileCount: readyWorkspace.fields.dirtyFileCount,
      }),
      unavailableWorkspace,
    ]),
  ),
  failure: fullTaskResult.failure,
  usageLimit: fullTaskResult.usageLimit,
});
export type OrchestratorMcpCompactTaskResult = typeof OrchestratorMcpCompactTaskResult.Type;

export const OrchestratorMcpTaskResumeInput = Schema.Struct({
  taskId: NodeId,
  expectedSourceRunId: RunId.annotate({ description: "The paused task's pause.sourceRunId." }),
  prompt: Schema.optionalKey(OrchestratorMcpPrompt),
  clientRequestId: OrchestratorMcpClientRequestId,
});
export type OrchestratorMcpTaskResumeInput = typeof OrchestratorMcpTaskResumeInput.Type;

const WaveId = TrimmedNonEmptyString;
const McpWaveStatus = Schema.Literals(["running", "stopping", "settled"]);

export const OrchestratorMcpTaskStatusInput = Schema.Struct({
  taskId: Schema.optionalKey(NodeId),
  taskIds: Schema.optionalKey(
    Schema.Array(NodeId).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  ),
  waveId: Schema.optionalKey(WaveId),
  cursor: Schema.optionalKey(Schema.String),
  seatIndex: Schema.optionalKey(NonNegativeInt),
  seatIndexes: Schema.optionalKey(
    Schema.Array(NonNegativeInt).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(8),
      Schema.isUnique(),
    ),
  ),
  // Batch and wave rows are compact unless true; a single taskId or seatIndex read is always full.
  detail: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter(({ taskId, taskIds, waveId, cursor, seatIndex, seatIndexes }) => {
    if (seatIndex !== undefined && (waveId === undefined || cursor !== undefined))
      return "Pass seatIndex only with waveId, and not with cursor.";
    if (seatIndexes !== undefined && (waveId === undefined || seatIndex !== undefined))
      return "Pass seatIndexes only with waveId, without seatIndex.";
    if ([taskId, taskIds, waveId].filter((selector) => selector !== undefined).length !== 1)
      return "Pass exactly one of taskId, taskIds, or waveId.";
    return (
      cursor === undefined || taskId === undefined || "Pass cursor only with waveId or taskIds."
    );
  }),
);
export type OrchestratorMcpTaskStatusInput = typeof OrchestratorMcpTaskStatusInput.Type;

const DetailedStatusRow = Schema.Struct({
  ...fullTaskResult,
  structuredResult: OrchestratorMcpCompactTaskResult.fields.structuredResult,
});

export const OrchestratorMcpTaskBatchStatusResult = Schema.Struct({
  nextCursor: Schema.optionalKey(Schema.String),
  next: Schema.optionalKey(Schema.String),
  tasks: Schema.Array(Schema.Union([DetailedStatusRow, OrchestratorMcpCompactTaskResult])),
});
export type OrchestratorMcpTaskBatchStatusResult = typeof OrchestratorMcpTaskBatchStatusResult.Type;

export const OrchestratorMcpWaveStatusResult = Schema.Struct({
  waveId: WaveId,
  status: McpWaveStatus,
  // Optional: linked environments on older versions return every member unpaged.
  counts: Schema.optionalKey(
    Schema.Struct({
      total: NonNegativeInt,
      pending: NonNegativeInt,
      completed: NonNegativeInt,
      failed: NonNegativeInt,
      cancelled: NonNegativeInt,
      interrupted: NonNegativeInt,
      skipped: NonNegativeInt,
    }),
  ),
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  next: Schema.optionalKey(Schema.String),
  members: Schema.Array(
    Schema.Struct({
      seatIndex: NonNegativeInt,
      label: Schema.NullOr(Schema.String),
      status: OrchestratorMcpWaveMemberStatus,
      launchFailureReason: LaunchFailureReason,
      task: Schema.NullOr(
        // Full, then compact, then the handle: a truncated compact row would otherwise pass as a handle.
        Schema.Union([
          DetailedStatusRow,
          OrchestratorMcpCompactTaskResult,
          // A member too large for its page keeps only the handle task_status({ taskId }) reads.
          Schema.Struct({
            taskId: NodeId,
            status: OrchestratorMcpDelegatedTaskStatus,
            summaryTruncated: Schema.Literal(true),
            structuredResult: Schema.optionalKey(OrchestratorMcpStructuredResultHandle),
          }),
        ]),
      ),
    }),
  ),
});
export type OrchestratorMcpWaveStatusResult = typeof OrchestratorMcpWaveStatusResult.Type;

export const OrchestratorMcpTaskStatusResult = Schema.Union([
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpTaskBatchStatusResult,
  OrchestratorMcpWaveStatusResult,
]);
export type OrchestratorMcpTaskStatusResult = typeof OrchestratorMcpTaskStatusResult.Type;

export const OrchestratorMcpTaskCancelInput = Schema.Struct({
  taskId: Schema.optionalKey(NodeId),
  waveId: Schema.optionalKey(WaveId),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
}).check(
  Schema.makeFilter(
    ({ taskId, waveId }) =>
      (taskId === undefined) !== (waveId === undefined) || "Pass exactly one of taskId or waveId.",
  ),
);
export type OrchestratorMcpTaskCancelInput = typeof OrchestratorMcpTaskCancelInput.Type;

export const OrchestratorMcpTaskCancelResult = Schema.Union([
  Schema.Struct({
    taskId: NodeId,
    status: Schema.Literals([
      "cancel_requested",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
    ]),
  }),
  Schema.Struct({
    waveId: WaveId,
    status: Schema.Literals(["cancel_requested", "settled"]),
  }),
]);
export type OrchestratorMcpTaskCancelResult = typeof OrchestratorMcpTaskCancelResult.Type;

export const OrchestratorMcpThreadStatus = OrchestrationV2ShellThreadStatus;
export type OrchestratorMcpThreadStatus = typeof OrchestratorMcpThreadStatus.Type;

const OrchestratorMcpProjectTarget = Schema.optional(
  ProjectId.annotate({
    description: "Outside a thread, required.",
  }),
);

// Codex hides `minimum` and `maximum` from the model, so a value above the maximum clamps on
// decode instead of failing the call; pagination returns the rest. Values below 1 still fail:
// 0 asks for nothing, and answering it with one item would be a different request.
export const clampedPositiveInt = (maximum: number) =>
  PositiveInt.pipe(
    Schema.decodeTo(
      PositiveInt.check(Schema.isLessThanOrEqualTo(maximum)),
      SchemaTransformation.transform({
        decode: (value) => Math.min(value, maximum),
        encode: (value) => value,
      }),
    ),
  );

export const OrchestratorMcpThreadListInput = Schema.Struct({
  projectId: OrchestratorMcpProjectTarget,
  allProjects: Schema.optional(Schema.Boolean),
  statuses: Schema.optional(
    Schema.Array(OrchestratorMcpThreadStatus).check(Schema.isMaxLength(10)),
  ),
  titleContains: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  settled: Schema.optional(Schema.Boolean),
  includeSubagents: Schema.optional(Schema.Boolean),
  chiefOfStaffOnly: Schema.optional(Schema.Boolean),
  launchedByThreadId: Schema.optional(ThreadId),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
});
export type OrchestratorMcpThreadListInput = typeof OrchestratorMcpThreadListInput.Type;

/** state is null until the host is read. */
export const OrchestratorMcpThreadPullRequest = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  source: ThreadPullRequestLinkSource,
  state: Schema.NullOr(PullRequestState),
  watching: Schema.Boolean,
  watchStartedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadPullRequest = typeof OrchestratorMcpThreadPullRequest.Type;

/** Background work still open on the thread, as its provider reported it. */
export const OrchestratorMcpThreadBackgroundTask = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  kind: Schema.Literals(["subagent", "command", "monitor", "background_task"]),
  description: Schema.optional(TrimmedNonEmptyString),
  /** The agent waits on this command or monitor. Other kinds always hold the thread. */
  awaited: Schema.optional(Schema.Literal(true)),
  childThreadId: Schema.optional(ThreadId),
});
export type OrchestratorMcpThreadBackgroundTask = typeof OrchestratorMcpThreadBackgroundTask.Type;

export const OrchestratorMcpThreadListItem = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  /** A subagent its provider runs: read it, but message its parent. Absent when it takes messages. */
  readOnly: Schema.optional(Schema.Literal(true)),
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  chiefOfStaffScope: Schema.optional(OrchestrationV2ChiefOfStaffScope),
  /** The Chief of Staff thread that launched this one. */
  launchedByThreadId: Schema.optional(ThreadId),
  /** Runs this thread still watches. Absent when zero. */
  activeWatchCount: Schema.optional(PositiveInt),
  /** Threads it launched that still have a queued or active run. Absent when zero. */
  activeLaunchedCount: Schema.optional(PositiveInt),
  itemCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadListItem = typeof OrchestratorMcpThreadListItem.Type;

/**
 * A listed thread. Clients outside a thread get every `OrchestratorMcpThreadListItem` field. An
 * agent's rows leave out unset and default ones, and a `projectId` the list already names.
 */
export const OrchestratorMcpThreadListRow = OrchestratorMcpThreadListItem.mapFields(
  Struct.mapPick(
    [
      "projectId",
      "latestRunId",
      "interactionMode",
      "linkedPullRequest",
      "settled",
      "settledAt",
      "parentThreadId",
      "relationshipToParent",
    ],
    Schema.optional,
  ),
);
export type OrchestratorMcpThreadListRow = typeof OrchestratorMcpThreadListRow.Type;

export const OrchestratorMcpThreadListResult = Schema.Struct({
  /** null with `allProjects`. */
  projectId: Schema.NullOr(ProjectId),
  currentThreadId: Schema.NullOr(ThreadId),
  threads: Schema.Array(OrchestratorMcpThreadListRow),
  nextCursor: Schema.NullOr(NonNegativeInt),
  total: NonNegativeInt,
});
export type OrchestratorMcpThreadListResult = typeof OrchestratorMcpThreadListResult.Type;

export const OrchestratorMcpThreadReadInput = Schema.Struct({
  threadId: ThreadId,
  itemId: Schema.optional(TurnItemId),
  query: Schema.optional(OrchestrationV2SearchThreadInput.fields.query),
  itemTypes: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(30))),
  omitHeader: Schema.optional(Schema.Boolean),
  textOffset: Schema.optional(NonNegativeInt),
  view: Schema.optional(Schema.Literals(["messages", "activity"])),
  afterPosition: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  beforePosition: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)).annotate({ description: "Max 100." }),
  runLimit: Schema.optional(clampedPositiveInt(50)).annotate({ description: "Max 50." }),
  maxCharsPerItem: Schema.optional(clampedPositiveInt(20_000)).annotate({
    description: "Max 20000.",
  }),
});
export type OrchestratorMcpThreadReadInput = typeof OrchestratorMcpThreadReadInput.Type;

export const OrchestratorMcpThreadDetail = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: Schema.optional(Schema.String),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  status: OrchestratorMcpThreadStatus,
  latestRunId: Schema.NullOr(RunId),
  /** Why the latest run failed, and when a usage limit it hit resets. Absent when unknown. */
  lastErrorClass: Schema.optional(Schema.NullOr(OrchestrationV2ProviderFailureClass)),
  usageLimitResetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  activeRunId: Schema.NullOr(RunId),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Up to 5 open linked pull requests, watched first, on the first page only; list_thread_pull_requests pages all of them. */
  pullRequests: Schema.optional(Schema.Array(OrchestratorMcpThreadPullRequest)),
  pullRequestCount: Schema.optional(NonNegativeInt),
  openPullRequestCount: Schema.optional(NonNegativeInt),
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(LastThreadTitleRegeneration)),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  parentThreadId: Schema.NullOr(ThreadId),
  relationshipToParent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
  /** A subagent its provider runs: read it, but message its parent. Absent when it takes messages. */
  readOnly: Schema.optional(Schema.Literal(true)),
  /** The linked environment's thread that delegated this one; absent otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  chiefOfStaffScope: Schema.optional(OrchestrationV2ChiefOfStaffScope),
  /** The Chief of Staff thread that launched this one. */
  launchedByThreadId: Schema.optional(ThreadId),
  runCount: NonNegativeInt,
  itemCount: NonNegativeInt,
  pendingRequestCount: NonNegativeInt,
  /** Live questions the active turn waits on; answer them with `hobotnica_pending_request`. */
  pendingQuestionRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  archived: Schema.Boolean,
  settled: Schema.Boolean,
  settledAt: Schema.NullOr(IsoDateTime),
  /** Absent from linked environments that predate it. */
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  /** Absent from linked environments that predate it. */
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestratorMcpThreadBackgroundTask)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadDetail = typeof OrchestratorMcpThreadDetail.Type;

export const OrchestratorMcpThreadRun = Schema.Struct({
  runId: RunId,
  ordinal: PositiveInt,
  status: OrchestrationV2RunStatus,
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  executedModel: Schema.optional(OrchestratorMcpExecutedModel),
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorMcpThreadRun = typeof OrchestratorMcpThreadRun.Type;

export const OrchestratorMcpThreadTimelineItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  itemId: TurnItemId,
  subagentId: Schema.optional(NodeId),
  runId: Schema.NullOr(RunId),
  messageId: Schema.NullOr(MessageId),
  createdBy: Schema.NullOr(OrchestrationV2Actor),
  creationSource: Schema.NullOr(OrchestrationV2CreationSource),
  senderThreadId: Schema.optional(ThreadId),
  type: Schema.String,
  status: OrchestrationV2TurnItemStatus,
  title: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  textTruncated: Schema.Boolean,
  nextTextOffset: Schema.optional(Schema.NullOr(NonNegativeInt)),
  updatedAt: IsoDateTime,
});
export type OrchestratorMcpThreadTimelineItem = typeof OrchestratorMcpThreadTimelineItem.Type;

export const OrchestratorMcpThreadReadResult = Schema.Struct({
  runLedger: Schema.optionalKey(RunLedgerRollup),
  waveRunLedgers: Schema.optionalKey(Schema.Record(Schema.String, RunLedgerRollup)),
  thread: Schema.optional(OrchestratorMcpThreadDetail),
  recentRuns: Schema.optional(Schema.Array(OrchestratorMcpThreadRun)),
  find: Schema.optional(OrchestrationV2SearchThreadResult),
  items: Schema.Array(OrchestratorMcpThreadTimelineItem),
  nextPosition: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  /** null when nothing is older than the page. Missing from peers that only read forward. */
  earlierPosition: Schema.optional(Schema.NullOr(NonNegativeInt)),
});
export type OrchestratorMcpThreadReadResult = typeof OrchestratorMcpThreadReadResult.Type;

/**
 * What `hobotnica_thread_read` returns. Clients outside a thread get every
 * `OrchestratorMcpThreadReadResult` field. An agent's page leaves out unset and default ones, and
 * its later pages only identify the thread.
 */
export const OrchestratorMcpThreadReadPage = Schema.Struct({
  ...OrchestratorMcpThreadReadResult.fields,
  thread: Schema.optional(
    Schema.Struct({
      ...Struct.map(OrchestratorMcpThreadDetail.fields, Schema.optional),
      ...Struct.pick(OrchestratorMcpThreadDetail.fields, ["threadId", "title"]),
    }),
  ),
  recentRuns: Schema.optional(
    Schema.Array(
      OrchestratorMcpThreadRun.mapFields(
        Struct.mapPick(["startedAt", "completedAt"], Schema.optional),
      ),
    ),
  ),
  items: Schema.Array(
    OrchestratorMcpThreadTimelineItem.mapFields(
      Struct.mapPick(
        [
          "visibility",
          "sourceThreadId",
          "runId",
          "messageId",
          "createdBy",
          "creationSource",
          "status",
          "title",
          "text",
          "textTruncated",
        ],
        Schema.optional,
      ),
    ),
  ),
});
export type OrchestratorMcpThreadReadPage = typeof OrchestratorMcpThreadReadPage.Type;

export const OrchestratorMcpThreadSendInput = Schema.Struct({
  threadId: ThreadId,
  message: OrchestratorMcpPrompt,
  mode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  freshContext: Schema.optional(
    Schema.Boolean.annotate({
      description: "Fresh session, like /clear. Never steers.",
    }),
  ),
  outputSchema: Schema.optional(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description: "JSON Schema returned as `output` via `hobotnica_thread_wait`. Never steers.",
    }),
  ),
  watch: Schema.optional(Schema.Boolean.annotate({ description: "Wake on settle/blocker." })),
  wakeGroup: Schema.optionalKey(
    DelegatedWakeGroup.annotate({ description: "Group settled wakes." }),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadSendInput = typeof OrchestratorMcpThreadSendInput.Type;

export const OrchestratorMcpThreadSendResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  messageId: MessageId,
  runId: RunId,
  taskId: Schema.optional(NodeId),
  status: OrchestrationV2RunStatus,
  delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  /** With `steered`: whether the provider has read the message yet. */
  read: Schema.optional(Schema.Boolean),
  /** Set only when a watch was asked for: whether this run will wake the caller. */
  watching: Schema.optional(Schema.Boolean),
  next: Schema.optional(Schema.String),
});
export type OrchestratorMcpThreadSendResult = typeof OrchestratorMcpThreadSendResult.Type;

export const OrchestratorMcpThreadWaitInput = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  timeoutMs: Schema.optional(Schema.Finite),
  untilDelegatedWorkSettled: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Wait for delegated/background work to settle; `resultRun` names the final answer.",
    }),
  ),
  untilOutput: Schema.optional(
    Schema.Boolean.annotate({
      description: "Wait for the requested `output` (may arrive on a later turn).",
    }),
  ),
});
export type OrchestratorMcpThreadWaitInput = typeof OrchestratorMcpThreadWaitInput.Type;

export const OrchestratorMcpThreadWaitResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: OrchestratorMcpThreadStatus,
  timedOut: Schema.Boolean,
  next: Schema.optional(OrchestratorMcpRunningTaskNext),
  /** With untilDelegatedWorkSettled, once settled: the run whose reply is the thread's result. */
  resultRun: Schema.optional(Schema.Struct({ runId: RunId, status: OrchestrationV2RunStatus })),
  /** What the run returned against the `outputSchema` it was sent with. Absent until submitted. */
  output: Schema.optional(Schema.Json),
});
export type OrchestratorMcpThreadWaitResult = typeof OrchestratorMcpThreadWaitResult.Type;

export const OrchestratorMcpThreadInterruptInput = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  /**
   * Stop the thread as its Stop button does instead: interrupt its running
   * turn whichever run that is, hold its queued messages, end its pull request
   * watches and stop every task it delegated. `runId` is then not used.
   */
  stop: Schema.optional(Schema.Boolean),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type OrchestratorMcpThreadInterruptInput = typeof OrchestratorMcpThreadInterruptInput.Type;

export const OrchestratorMcpThreadInterruptResult = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  status: Schema.Union([
    Schema.Literal("interrupt_requested"),
    Schema.Literal("no_active_run"),
    Schema.Literals(["completed", "failed", "cancelled", "interrupted", "rolled_back"]),
  ]),
});
export type OrchestratorMcpThreadInterruptResult = typeof OrchestratorMcpThreadInterruptResult.Type;

export const OrchestratorMcpCapabilitiesInput = Schema.Struct({
  search: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Filter model IDs and names.",
    }),
  ),
});
export type OrchestratorMcpCapabilitiesInput = typeof OrchestratorMcpCapabilitiesInput.Type;

export const OrchestratorMcpModelOption = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(ProviderOptionSelectionValue),
  default: Schema.optional(ProviderOptionSelectionValue),
});
export type OrchestratorMcpModelOption = typeof OrchestratorMcpModelOption.Type;

export const OrchestratorMcpProviderCapability = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  displayName: Schema.NullOr(Schema.String),
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      /** Omitted when it only restates the id. */
      label: Schema.optional(Schema.String),
      options: Schema.optional(Schema.Array(OrchestratorMcpModelOption)),
    }),
  ),
  /** Models left out of `models`: unlisted visible models, or matches past the cap with `search`. */
  omittedModels: Schema.optional(NonNegativeInt),
  quotaBlockedUntil: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  remainingPercent: Schema.optionalKey(Schema.Number),
  modelBlocks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        model: Schema.String,
        blockedUntil: Schema.NullOr(IsoDateTime),
      }),
    ),
  ),
  runtimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  maxConcurrent: Schema.optionalKey(PositiveInt),
  canRunChildTask: Schema.Boolean,
  constraints: Schema.Array(Schema.String),
});
export type OrchestratorMcpProviderCapability = typeof OrchestratorMcpProviderCapability.Type;

export const OrchestratorMcpCapabilitiesResult = Schema.Struct({
  parentThreadId: Schema.NullOr(ThreadId),
  inheritedProviderInstanceId: Schema.NullOr(ProviderInstanceId),
  inheritedModel: Schema.NullOr(Schema.String),
  inheritedOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  /** Set to `"any"` when a multi-word `search` matched nothing with all terms and broadened to any term. */
  searchMatchMode: Schema.optional(Schema.Literal("any")),
  providers: Schema.Array(OrchestratorMcpProviderCapability),
  rosters: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        keywords: Schema.Array(Schema.String),
        seatCount: NonNegativeInt,
        seats: Schema.Array(
          Schema.Struct({
            label: Schema.optional(Schema.String),
            count: PositiveInt,
            providerInstanceId: Schema.optional(ProviderInstanceId),
            model: Schema.optional(Schema.String),
            options: Schema.optional(Schema.Array(ProviderOptionSelection)),
          }),
        ),
      }),
    ),
  ),
  features: Schema.Struct({
    appOwnedSubagents: Schema.Boolean,
    cancellation: Schema.Boolean,
    threadManagement: Schema.Boolean,
    incrementalThreadRead: Schema.Boolean,
  }),
  worktreeSetup: Schema.optionalKey(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      mode: Schema.Literals(["parallel", "blocking", "skipped"]),
    }),
  ),
  operatorGuidance: Schema.optionalKey(TrimmedNonEmptyString),
  projectGuidance: Schema.optionalKey(TrimmedNonEmptyString),
});
export type OrchestratorMcpCapabilitiesResult = typeof OrchestratorMcpCapabilitiesResult.Type;

// Not trimmed: whitespace in a password matters. The check stays out of the advertised schema.
const PastedSecretValue = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0, { expected: "a non-empty string" }),
);

const RequestSecretFields = Schema.Array(
  Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)),
    label: TrimmedNonEmptyString,
    placeholder: Schema.optional(TrimmedNonEmptyString),
    secret: Schema.optional(Schema.Boolean).annotate({
      description: "False shows the value.",
    }),
  }),
)
  .check(Schema.isMinLength(1), Schema.isMaxLength(8))
  .check(
    Schema.makeFilter((fields) =>
      new Set(fields.map((field) => field.name)).size === fields.length
        ? true
        : "Field names must be unique.",
    ),
  );

export const OrchestratorMcpRequestSecretInput = Schema.Struct({
  label: TrimmedNonEmptyString.annotate({
    description: "Card title.",
  }),
  reason: TrimmedNonEmptyString.annotate({
    description: "Purpose and where to get it.",
  }),
  url: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.makeFilter((value) => secretRequestPageUrl(value) !== null, {
        expected: "an http(s) URL",
      }),
    ),
  ).annotate({
    description: "Sign-in/setup page, shown as a button.",
  }),
  placeholder: Schema.optional(TrimmedNonEmptyString),
  delivery: Schema.optional(Schema.Literals(["secretRef", "file"])).annotate({
    description: "Prefer file (default); secretRef for tools.",
  }),
  fields: Schema.optional(RequestSecretFields).annotate({
    description: "Files or secretRefs by field.",
  }),
  value: Schema.optional(PastedSecretValue).annotate({
    description: "Pasted in this thread; no card.",
  }),
  /** Default 10 minutes. */
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: MAX_SECRET_REQUEST_TIMEOUT_MS })),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
    description: "Retry key.",
  }),
});
export type OrchestratorMcpRequestSecretInput = typeof OrchestratorMcpRequestSecretInput.Type;

export const OrchestratorMcpRequestSecretResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("saved"),
    secretRef: SecretRef.annotate({
      description: "One-use. Pass to a tool that accepts a secretRef. You never see the value.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("saved"),
    secretRefs: Schema.Record(Schema.String, SecretRef),
  }),
  Schema.Struct({
    status: Schema.Literal("saved").annotate({ description: "file holds the value." }),
    file: Schema.String.annotate({
      description:
        "Owner-only file with the value. Read it inside commands and never print it. Deleted after 24 hours.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("saved"),
    files: Schema.Record(Schema.String, Schema.String).annotate({
      description: "One file per field name, used like `file`.",
    }),
  }),
  Schema.Struct({
    status: Schema.Literals(["declined", "cancelled", "timed_out"]).annotate({
      description:
        "declined: user chose not to; don't ask again. cancelled: ended with the run. timed_out: no answer in time. After cancelled or timed_out, ask again with a new `clientRequestId` only if still needed.",
    }),
    note: Schema.optional(Schema.String).annotate({ description: "What to do next." }),
  }),
]);
export type OrchestratorMcpRequestSecretResult = typeof OrchestratorMcpRequestSecretResult.Type;

export class OrchestratorMcpFailure extends Schema.TaggedError<OrchestratorMcpFailure>()(
  "OrchestratorMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "parent_not_active",
      "provider_unavailable",
      "model_unavailable",
      "runtime_mode_escalation_denied",
      "interaction_mode_escalation_denied",
      "task_not_found",
      "task_not_cancellable",
      "thread_not_found",
      "run_not_found",
      "thread_not_sendable",
      "thread_not_interruptible",
      "invalid_request",
      "orchestration_error",
      "thread_credential_required",
      "target_required",
    ]),
    message: Schema.String,
    retryable: Schema.optional(Schema.Boolean),
    causeTag: Schema.optional(Schema.String),
  },
) {}

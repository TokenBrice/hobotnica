import * as Schema from "effect/Schema";

import {
  NodeId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { OrchestrationV2ChiefOfStaffScope } from "./orchestrationV2Core.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const DelegatedExecutionTimeoutMs = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 }),
);
export const DelegatedTaskCancellationReason = Schema.Literal("execution_timeout");

const TerminalStatusSchema = Schema.Literals([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

export const SubagentOrigin = Schema.Literals(["provider_native", "app_owned"]);
export const SubagentStatus = Schema.Literals([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
export const SubagentPlanStepStatus = Schema.Literals([
  "pending",
  "running",
  "completed",
  "skipped",
  "failed",
]);

export const DelegatedTaskLifecyclePhase = Schema.Literals([
  "pending",
  "working",
  "stopping_for_timeout",
  "paused",
  "cancelling",
  "settled",
]);

export const DelegatedTaskLifecycle = Schema.Struct({
  phase: DelegatedTaskLifecyclePhase,
  outcome: Schema.optionalKey(TerminalStatusSchema),
  atMs: Schema.Finite,
});
export type DelegatedTaskLifecycle = typeof DelegatedTaskLifecycle.Type;

export const DelegatedTaskContinuationModes = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});

export const DelegatedTaskPause = Schema.Struct({
  sourceRunId: RunId,
  occurrenceRunId: Schema.optionalKey(RunId),
  reason: Schema.Literals(["turn_limit", "execution_timeout"]),
  partialSummary: Schema.NullOr(Schema.String),
  partialSummaryTruncated: Schema.optionalKey(Schema.Boolean),
  partialSummarySourceRunId: Schema.optionalKey(RunId),
  requiredNativeSessionId: Schema.NullOr(TrimmedNonEmptyString),
  canContinueInSession: Schema.Boolean,
  remainingContinuations: NonNegativeInt,
  startedModes: Schema.optionalKey(DelegatedTaskContinuationModes),
  turnCount: Schema.optionalKey(NonNegativeInt),
  turnLimit: Schema.optionalKey(PositiveInt),
});
export type DelegatedTaskPause = typeof DelegatedTaskPause.Type;

export const SUBAGENT_ACTIVITY_LABEL_MAX_CHARS = 120;
export const SUBAGENT_LATEST_SNIPPET_MAX_CHARS = 140;
export const SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS = 240;
export const SUBAGENT_WORKING_SET_MAX_ENTRIES = 16;
export const SUBAGENT_EFFORT_MAX_CHARS = 32;
export const SUBAGENT_FAILURE_SUMMARY_MAX_CHARS = 240;
export const SUBAGENT_FAILURE_CLASS_MAX_CHARS = 64;
export const SUBAGENT_PLAN_STEPS_MAX_ENTRIES = 12;
export const SUBAGENT_PLAN_STEP_TEXT_MAX_CHARS = 80;

export const SubagentActivityOrigin = Schema.Literals(["app_owned", "provider_native", "root"]);
export type SubagentActivityOrigin = typeof SubagentActivityOrigin.Type;

export const SubagentActivityPhase = Schema.Literals([
  "starting",
  "thinking",
  "tool_running",
  "awaiting_approval",
  "completed",
  "failed",
  "interrupted",
]);
export type SubagentActivityPhase = typeof SubagentActivityPhase.Type;

export function isSubagentActivityPhaseActive(phase: SubagentActivityPhase): boolean {
  return (
    phase === "starting" ||
    phase === "thinking" ||
    phase === "tool_running" ||
    phase === "awaiting_approval"
  );
}

export const SubagentWorkingSetOp = Schema.Literals(["read", "edit", "write", "search", "exec"]);
export type SubagentWorkingSetOp = typeof SubagentWorkingSetOp.Type;

export const SubagentWorkingSetEntry = Schema.Struct({
  path: Schema.String,
  op: SubagentWorkingSetOp,
  at: Schema.Finite,
  source: Schema.Literal("push"),
});
export type SubagentWorkingSetEntry = typeof SubagentWorkingSetEntry.Type;

const SubagentPlanProgressStep = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(SUBAGENT_PLAN_STEP_TEXT_MAX_CHARS)),
  status: SubagentPlanStepStatus,
});

export const SubagentPlanProgress = Schema.Struct({
  completed: NonNegativeInt,
  total: NonNegativeInt,
  currentStep: Schema.NullOr(Schema.String),
  steps: Schema.optional(
    Schema.Array(SubagentPlanProgressStep).check(
      Schema.isMaxLength(SUBAGENT_PLAN_STEPS_MAX_ENTRIES),
    ),
  ),
});
export type SubagentPlanProgress = typeof SubagentPlanProgress.Type;

export const SubagentTokenUsage = Schema.Struct({
  inputTokens: Schema.optional(NonNegativeInt),
  outputTokens: Schema.optional(NonNegativeInt),
  cachedInputTokens: Schema.optional(NonNegativeInt),
  totalTokens: Schema.optional(NonNegativeInt),
});
export type SubagentTokenUsage = typeof SubagentTokenUsage.Type;

export const SubagentPendingActionKind = Schema.Literals(["approval", "question", "secret"]);
export type SubagentPendingActionKind = typeof SubagentPendingActionKind.Type;

export const SubagentPendingActionAudience = Schema.Literals(["operator", "parent"]);
export type SubagentPendingActionAudience = typeof SubagentPendingActionAudience.Type;

/** Redacted summary of an open operator or parent action; never carries secret values or refs. */
export const SubagentPendingAction = Schema.Struct({
  kind: SubagentPendingActionKind,
  targetThreadId: ThreadId,
  requestId: Schema.optional(Schema.String),
  turnItemId: Schema.optional(Schema.String),
  audience: SubagentPendingActionAudience,
  summary: Schema.String,
  awaitingSinceMs: Schema.Finite,
});
export type SubagentPendingAction = typeof SubagentPendingAction.Type;

export const SubagentTelemetryEntry = Schema.Struct({
  key: TrimmedNonEmptyString,
  subagentId: TrimmedNonEmptyString,
  owningThreadId: ThreadId,
  parentThreadId: Schema.NullOr(ThreadId),
  childThreadId: Schema.NullOr(ThreadId),
  origin: SubagentActivityOrigin,
  chiefOfStaffScope: Schema.optionalKey(OrchestrationV2ChiefOfStaffScope),
  waveId: Schema.NullOr(Schema.String),
  rosterName: Schema.optional(Schema.String),
  seatIndex: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  role: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  providerDriver: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(SUBAGENT_EFFORT_MAX_CHARS))),
  ),
  nativeSessionId: Schema.NullOr(Schema.String),
  cwd: Schema.NullOr(Schema.String),
  projectName: Schema.NullOr(Schema.String),
  phase: SubagentActivityPhase,
  awaitingAdmission: Schema.optionalKey(Schema.Literal(true)),
  lifecycle: Schema.optionalKey(DelegatedTaskLifecycle),
  workState: Schema.optionalKey(Schema.Literal("paused")),
  pause: Schema.optionalKey(DelegatedTaskPause),
  cancellationReason: Schema.optionalKey(DelegatedTaskCancellationReason),
  executionTimeoutMs: Schema.optionalKey(DelegatedExecutionTimeoutMs),
  activeToolName: Schema.NullOr(Schema.String),
  currentActivityLabel: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(SUBAGENT_ACTIVITY_LABEL_MAX_CHARS)),
  ),
  latestSnippet: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(SUBAGENT_LATEST_SNIPPET_MAX_CHARS)),
  ),
  workingSet: Schema.Array(SubagentWorkingSetEntry).check(
    Schema.isMaxLength(SUBAGENT_WORKING_SET_MAX_ENTRIES),
  ),
  toolCallCount: Schema.optional(NonNegativeInt),
  planProgress: Schema.NullOr(SubagentPlanProgress),
  tokenUsage: Schema.NullOr(SubagentTokenUsage),
  pendingActions: Schema.Array(SubagentPendingAction),
  failureSummary: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(SUBAGENT_FAILURE_SUMMARY_MAX_CHARS))),
  ),
  failureClass: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(SUBAGENT_FAILURE_CLASS_MAX_CHARS))),
  ),
  startedAtMs: Schema.Finite,
  updatedAtMs: Schema.Finite,
  lastTurnActivityAtMs: Schema.optionalKey(Schema.Finite),
  completedAtMs: Schema.NullOr(Schema.Finite),
  supersedes: Schema.optional(Schema.NullOr(Schema.String)),
});
export type SubagentTelemetryEntry = typeof SubagentTelemetryEntry.Type;

export const OrchestrationV2SubscribeSubagentTelemetryInput = Schema.Struct({
  parentThreadId: Schema.optionalKey(ThreadId),
});
export type OrchestrationV2SubscribeSubagentTelemetryInput =
  typeof OrchestrationV2SubscribeSubagentTelemetryInput.Type;

export const OrchestrationV2SubagentTelemetryFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    entries: Schema.Array(SubagentTelemetryEntry),
    serverTimeMs: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("upsert"),
    entries: Schema.Array(SubagentTelemetryEntry),
    serverTimeMs: Schema.Finite,
  }),
  Schema.Struct({
    type: Schema.Literal("remove"),
    keys: Schema.Array(TrimmedNonEmptyString),
    serverTimeMs: Schema.Finite,
  }),
]);
export type OrchestrationV2SubagentTelemetryFrame =
  typeof OrchestrationV2SubagentTelemetryFrame.Type;

export const OrchestrationV2SubagentSummary = Schema.Struct({
  key: TrimmedNonEmptyString,
  subagentId: NodeId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  origin: SubagentOrigin,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  childThreadId: Schema.NullOr(ThreadId),
  waveId: Schema.NullOr(Schema.String),
  rosterName: Schema.optional(Schema.String),
  seatIndex: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  role: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  effort: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(SUBAGENT_EFFORT_MAX_CHARS))),
  ),
  status: SubagentStatus,
  phase: SubagentActivityPhase,
  awaitingAdmission: Schema.optionalKey(Schema.Literal(true)),
  lifecycle: Schema.optionalKey(DelegatedTaskLifecycle),
  workState: Schema.optionalKey(Schema.Literal("paused")),
  pause: Schema.optionalKey(DelegatedTaskPause),
  cancellationReason: Schema.optionalKey(DelegatedTaskCancellationReason),
  executionTimeoutMs: Schema.optionalKey(DelegatedExecutionTimeoutMs),
  promptPreview: Schema.String.check(Schema.isMaxLength(SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS)),
  resultPreview: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(SUBAGENT_SUMMARY_PREVIEW_MAX_CHARS)),
  ),
  activeToolName: Schema.NullOr(Schema.String),
  currentActivityLabel: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(SUBAGENT_ACTIVITY_LABEL_MAX_CHARS)),
  ),
  latestSnippet: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(SUBAGENT_LATEST_SNIPPET_MAX_CHARS)),
  ),
  toolCallCount: Schema.optional(NonNegativeInt),
  failureSummary: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(SUBAGENT_FAILURE_SUMMARY_MAX_CHARS))),
  ),
  failureClass: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(SUBAGENT_FAILURE_CLASS_MAX_CHARS))),
  ),
  planProgress: Schema.optional(Schema.NullOr(SubagentPlanProgress)),
  tokenUsage: Schema.optional(Schema.NullOr(SubagentTokenUsage)),
  pendingActionCount: NonNegativeInt,
  startedAtMs: Schema.NullOr(Schema.Finite),
  updatedAtMs: Schema.Finite,
  completedAtMs: Schema.NullOr(Schema.Finite),
});
export type OrchestrationV2SubagentSummary = typeof OrchestrationV2SubagentSummary.Type;

export const OrchestrationV2GetThreadSubagentsInput = Schema.Struct({
  threadId: ThreadId,
  cursor: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
export type OrchestrationV2GetThreadSubagentsInput =
  typeof OrchestrationV2GetThreadSubagentsInput.Type;

export const OrchestrationV2GetThreadSubagentsResult = Schema.Struct({
  entries: Schema.Array(OrchestrationV2SubagentSummary),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type OrchestrationV2GetThreadSubagentsResult =
  typeof OrchestrationV2GetThreadSubagentsResult.Type;

export class OrchestrationV2SubagentTelemetryError extends Schema.TaggedError<OrchestrationV2SubagentTelemetryError>()(
  "OrchestrationV2SubagentTelemetryError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

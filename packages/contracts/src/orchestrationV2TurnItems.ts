import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { AuthMcpClientAccess } from "./auth.ts";
import {
  ContextHandoffId,
  EnvironmentId,
  ForwardCompatibleUnionArray,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PlanId,
  PositiveInt,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  isUnknownUnionMember,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import {
  AgentFeedbackPreview,
  AgentFeedbackRequestStatus,
  AgentFeedbackTrace,
} from "./historicalRecords.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderRequestKind,
  UserInputAttachmentAnswerPayload,
} from "./providerPolicy.ts";
import {
  ToolActivityIcon,
  ToolActivitySource,
  ToolActivitySurface,
  UserInputQuestionOption,
} from "./providerRuntime.ts";
import { SubagentOrigin } from "./subagentTelemetry.ts";
import {
  OrchestrationV2CreationFields,
  OrchestrationV2ForkSource,
  OrchestrationV2LinkedSender,
  OrchestrationV2ProviderRef,
} from "./orchestrationV2Core.ts";
import {
  DedupedBodyMarker,
  DelegatedVerdict,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ConversationMessage,
  OrchestrationV2IdleCompaction,
  OrchestrationV2Notification,
  OrchestrationV2PlanStep,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Run,
  TruncatedBodyMarker,
} from "./orchestrationV2Entities.ts";

export const OrchestrationV2UserInputQuestion = Schema.Struct({
  id: TrimmedNonEmptyString,
  header: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  options: Schema.Array(UserInputQuestionOption),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  attachmentsAllowed: Schema.optional(Schema.Boolean),
  attachmentsAllowedInMessage: Schema.optional(Schema.Literal(true)),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2UserInputQuestion = typeof OrchestrationV2UserInputQuestion.Type;

export const OrchestrationV2TurnItemStatus = Schema.Literals([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export type OrchestrationV2TurnItemStatus = typeof OrchestrationV2TurnItemStatus.Type;

export const OrchestrationV2FileChangeDetail = Schema.Struct({
  operation: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  oldPath: Schema.optional(TrimmedNonEmptyString),
  fileType: Schema.optional(TrimmedNonEmptyString),
  mimeType: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2FileChangeDetail = typeof OrchestrationV2FileChangeDetail.Type;

export const OrchestrationV2ProviderFailureClass = Schema.Literals([
  "usage_limit",
  "turn_limit_reached",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type OrchestrationV2ProviderFailureClass = typeof OrchestrationV2ProviderFailureClass.Type;

const OrchestrationV2ProviderFailureMessage = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
);
const OrchestrationV2ProviderFailureCode = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const GoogleAccountVerificationUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
  Schema.isPattern(
    /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u,
  ),
);

/** Producers must redact credentials from diagnostic text before construction. */
export const OrchestrationV2ProviderFailure = Schema.Struct({
  class: OrchestrationV2ProviderFailureClass,
  message: OrchestrationV2ProviderFailureMessage,
  code: Schema.NullOr(OrchestrationV2ProviderFailureCode),
  retryable: Schema.NullOr(Schema.Boolean),
  resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  verificationUrl: Schema.optionalKey(GoogleAccountVerificationUrl),
  turnLimit: Schema.optionalKey(
    Schema.Struct({
      canContinueInSession: Schema.Boolean,
      turnCount: Schema.optionalKey(NonNegativeInt),
      turnLimit: Schema.optionalKey(PositiveInt),
    }),
  ),
});
export type OrchestrationV2ProviderFailure = typeof OrchestrationV2ProviderFailure.Type;

export const OrchestrationV2ProviderRetry = Schema.Struct({
  attempt: PositiveInt,
  maxAttempts: Schema.NullOr(PositiveInt),
  retryDelayMs: Schema.NullOr(NonNegativeInt),
});
export type OrchestrationV2ProviderRetry = typeof OrchestrationV2ProviderRetry.Type;

export const OrchestrationV2UserMessageInputIntent = Schema.Literals([
  "turn_start",
  "queued_turn",
  "steer",
  "promoted_queued_to_steer",
]);
export type OrchestrationV2UserMessageInputIntent =
  typeof OrchestrationV2UserMessageInputIntent.Type;

/** Notices without a level predate it and are warnings. */
const OrchestrationV2SystemNoticeLevel = Schema.Literals(["info", "warning", "error"]);

/** A same-harness model or effort change that took effect with this message. */
export const OrchestrationV2ModelSwitch = Schema.Struct({
  from: ModelSelection,
  to: ModelSelection,
});
export type OrchestrationV2ModelSwitch = typeof OrchestrationV2ModelSwitch.Type;

const AssistantMessagePhase = Schema.Literals(["commentary", "partial_answer", "final_answer"]);

export type TurnItemDateTimeSchema =
  | typeof Schema.DateTimeUtc
  | typeof Schema.DateTimeUtcFromString;

const OrchestrationV2TurnItemCoreFields = {
  /** Wire-only cursor for collapsed work; persisted items keep their complete history. */
  deferredWork: Schema.optionalKey(
    Schema.Struct({
      cursor: TrimmedNonEmptyString,
      itemCount: PositiveInt,
      lastOrdinal: NonNegativeInt,
    }),
  ),
  toolNonExecutionKind: Schema.optional(Schema.String),
  toolSurface: Schema.optional(ToolActivitySurface),
  toolIcon: Schema.optional(ToolActivityIcon),
  toolSource: Schema.optional(ToolActivitySource),
  id: TurnItemId,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  nodeId: Schema.NullOr(NodeId),
  providerThreadId: Schema.NullOr(ProviderThreadId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
  nativeItemRef: Schema.NullOr(OrchestrationV2ProviderRef),
  parentItemId: Schema.NullOr(TurnItemId),
  ordinal: NonNegativeInt,
  status: OrchestrationV2TurnItemStatus,
  title: Schema.NullOr(Schema.String),
} as const;

const makeTurnItemBaseFields = <DateTimeSchema extends TurnItemDateTimeSchema>(
  dateTime: DateTimeSchema,
) =>
  ({
    ...OrchestrationV2TurnItemCoreFields,
    startedAt: Schema.NullOr(dateTime),
    completedAt: Schema.NullOr(dateTime),
    updatedAt: dateTime,
  }) as const;

export const OrchestrationV2FileSearchResult = Schema.Struct({
  fileName: TrimmedNonEmptyString,
  line: Schema.optional(PositiveInt),
  column: Schema.optional(PositiveInt),
  preview: Schema.optional(Schema.String),
});
export type OrchestrationV2FileSearchResult = typeof OrchestrationV2FileSearchResult.Type;

export const OrchestrationV2WebSearchResult = Schema.Struct({
  title: Schema.optional(Schema.String),
  url: Schema.optional(TrimmedNonEmptyString),
  snippet: Schema.optional(Schema.String),
});
export type OrchestrationV2WebSearchResult = typeof OrchestrationV2WebSearchResult.Type;

export const OrchestrationV2SecretRequestStatus = Schema.Literals([
  "pending",
  "saved",
  "declined",
  "cancelled",
]);
export type OrchestrationV2SecretRequestStatus = typeof OrchestrationV2SecretRequestStatus.Type;

/** `file`: the value goes to an owner-only file the agent's shell commands can read. */
export const OrchestrationV2SecretRequestDelivery = Schema.Literal("file");

/** One input of a multi-value card. `secret: false` shows what the user types, such as an email. */
export const OrchestrationV2SecretRequestField = Schema.Struct({
  name: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  placeholder: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2SecretRequestField = typeof OrchestrationV2SecretRequestField.Type;

const OrchestrationV2SecretRequestFields = {
  type: Schema.Literal("secret_request"),
  label: TrimmedNonEmptyString,
  reason: Schema.String,
  url: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  delivery: Schema.optional(OrchestrationV2SecretRequestDelivery),
  referenceDelivery: Schema.optionalKey(Schema.Literal(true)),
  fields: Schema.optional(Schema.Array(OrchestrationV2SecretRequestField)),
  secretStatus: OrchestrationV2SecretRequestStatus,
  answerGeneration: Schema.optionalKey(Schema.Int),
} as const;

export const OrchestrationV2LinkRequestStatus = Schema.Literals([
  "pending",
  "linked",
  "declined",
  "cancelled",
  "failed",
]);
export type OrchestrationV2LinkRequestStatus = typeof OrchestrationV2LinkRequestStatus.Type;

/**
 * An agent asked the user to link another environment. The user picks the
 * access; the pairing code never passes through orchestration, so the item
 * carries only what was asked and how it ended.
 */
const OrchestrationV2LinkRequestFields = {
  type: Schema.Literal("link_request"),
  /** The address the agent named, if it named one. */
  url: Schema.optional(TrimmedNonEmptyString),
  reason: Schema.String,
  /**
   * The environment the agent named. Without it or `url` the user picks the
   * machine in the card. Beside a `url`, this and `label` are what answered
   * there on an older server: unauthenticated, so clients ignore both.
   */
  environmentId: Schema.optional(EnvironmentId),
  label: Schema.optional(Schema.String),
  /** A phrase from the user's words, such as "vps", that preselects a machine. */
  hint: Schema.optional(Schema.String),
  /** The access the agent suggested; the user's choice is final. */
  requestedAccess: Schema.optional(AuthMcpClientAccess),
  linkStatus: OrchestrationV2LinkRequestStatus,
  linkedEnvironmentId: Schema.optional(EnvironmentId),
  linkedLabel: Schema.optional(Schema.String),
  linkedAccess: Schema.optional(AuthMcpClientAccess),
  failure: Schema.optional(Schema.String),
} as const;

/**
 * A report the user asked the agent to send to the maintainers, shown for approval. Send stores and
 * sends exactly `preview`, with `conversationTrace` as its trace if the user included the
 * conversation. Once answered, the card keeps only what was sent.
 */
const OrchestrationV2FeedbackRequestFields = {
  type: Schema.Literal("feedback_request"),
  preview: AgentFeedbackPreview,
  /** The preview's trace with message text, sent instead if the user includes the conversation. */
  conversationTrace: Schema.optionalKey(AgentFeedbackTrace),
  feedbackStatus: AgentFeedbackRequestStatus,
} as const;

const OrchestrationV2UserMessageTurnItemFields = {
  ...OrchestrationV2CreationFields,
  type: Schema.Literal("user_message"),
  messageId: MessageId,
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  senderThreadId: Schema.optional(ThreadId),
  linkedSender: Schema.optional(OrchestrationV2LinkedSender),
  idleCompaction: Schema.optional(OrchestrationV2IdleCompaction),
  workflowScript: OrchestrationV2ConversationMessage.fields.workflowScript,
  freshContext: OrchestrationV2Run.fields.freshContext,
  inputIntent: OrchestrationV2UserMessageInputIntent,
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  modelSwitch: Schema.optional(OrchestrationV2ModelSwitch),
} as const;

const OrchestrationV2AssistantMessageTurnItemFields = {
  type: Schema.Literal("assistant_message"),
  phase: Schema.optional(AssistantMessagePhase),
  /** The provider sent this mid-turn, apart from the turn's answer. */
  delivery: Schema.optional(Schema.Literal("async")),
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  streaming: Schema.Boolean,
} as const;

const OrchestrationV2SubagentTurnItemFields = {
  type: Schema.Literal("subagent"),
  subagentId: NodeId,
  origin: SubagentOrigin,
  driver: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
  childThreadId: Schema.NullOr(ThreadId),
  remoteChild: Schema.optional(OrchestrationV2RemoteTaskChild),
  prompt: Schema.String,
  progress: Schema.optional(Schema.String),
  result: Schema.NullOr(Schema.String),
  structuredVerdict: Schema.optionalKey(DelegatedVerdict),
} as const;

export const makeOrchestrationV2TurnItem = <
  DateTimeSchema extends TurnItemDateTimeSchema,
  MessageMarkers extends Schema.Struct.Fields,
  SubagentMarkers extends Schema.Struct.Fields,
>(
  dateTime: DateTimeSchema,
  wireMarkers: { readonly message: MessageMarkers; readonly subagent: SubagentMarkers },
) => {
  const baseFields = makeTurnItemBaseFields(dateTime);
  return Schema.Union([
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("notification"),
      ...OrchestrationV2Notification.fields,
    }),
    Schema.Struct({
      ...baseFields,
      ...OrchestrationV2UserMessageTurnItemFields,
      ...wireMarkers.message,
    }),
    Schema.Struct({
      ...baseFields,
      ...OrchestrationV2AssistantMessageTurnItemFields,
      ...wireMarkers.message,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("reasoning"),
      text: Schema.String,
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("proposed_plan"),
      planId: PlanId,
      markdown: Schema.String,
      streaming: Schema.Boolean,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("todo_list"),
      planId: PlanId,
      steps: Schema.Array(OrchestrationV2PlanStep),
      explanation: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("user_input_request"),
      requestId: RuntimeRequestId,
      questions: Schema.Array(OrchestrationV2UserInputQuestion),
      questionAnswer: Schema.optional(UserInputAttachmentAnswerPayload),
      responseMode: Schema.optional(Schema.Literal("message")),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("file_change"),
      fileName: TrimmedNonEmptyString,
      additions: Schema.optional(NonNegativeInt),
      deletions: Schema.optional(NonNegativeInt),
      diffStr: Schema.optional(Schema.String),
      oldStr: Schema.optional(Schema.String),
      newStr: Schema.optional(Schema.String),
      changes: Schema.optional(Schema.Array(OrchestrationV2FileChangeDetail)),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("command_execution"),
      input: Schema.String,
      output: Schema.optional(Schema.String),
      /** Set on the wire when output was withheld; fetch it with getTurnItem. */
      outputOmitted: Schema.optional(Schema.Boolean),
      outputIndicatesFailure: Schema.optional(Schema.Boolean),
      exitCode: Schema.optional(Schema.Int),
      /** Set when the command is a monitor, so background work lists it as a monitor. */
      monitor: Schema.optional(Schema.Boolean),
      /** The provider wakes the agent when this command finishes after its turn. */
      completionWake: Schema.optional(Schema.Literal("always")),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("file_search"),
      pattern: Schema.optional(Schema.String),
      results: Schema.optional(Schema.Array(OrchestrationV2FileSearchResult)),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("web_search"),
      patterns: Schema.optional(Schema.Array(Schema.String)),
      results: Schema.optional(Schema.Array(OrchestrationV2WebSearchResult)),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("approval_request"),
      requestId: RuntimeRequestId,
      requestKind: ProviderRequestKind,
      prompt: Schema.optional(Schema.String),
      reason: Schema.optional(Schema.String),
      fullAccessOverride: Schema.optional(ProviderApprovalFullAccessOverride),
      appName: Schema.optional(Schema.String),
      pushHooks: Schema.optional(ProviderApprovalPushHooks),
      options: Schema.optional(Schema.Array(ProviderApprovalOption)),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run_interrupt_request"),
      message: Schema.String,
      /** Set when the provider did not confirm the stop in time; clients then offer Force stop. */
      unresponsiveAt: Schema.optionalKey(dateTime),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("run_interrupt_result"),
      message: Schema.String,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("system_notice"),
      message: Schema.String,
      level: Schema.optional(OrchestrationV2SystemNoticeLevel),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("error"),
      failure: OrchestrationV2ProviderFailure,
      retry: Schema.optional(OrchestrationV2ProviderRetry),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("compaction"),
      driver: Schema.NullOr(ProviderDriverKind),
      summary: Schema.optional(Schema.String),
      beforeTokenCount: Schema.optional(NonNegativeInt),
      afterTokenCount: Schema.optional(NonNegativeInt),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("handoff"),
      contextHandoffId: ContextHandoffId,
      fromProviderThreadIds: Schema.Array(ProviderThreadId),
      toProviderThreadId: ProviderThreadId,
      fromProviderInstanceIds: Schema.Array(ProviderInstanceId),
      toProviderInstanceId: ProviderInstanceId,
      fromModelSelections: Schema.optional(Schema.Array(ModelSelection)),
      toModel: Schema.optional(Schema.String),
      strategy: OrchestrationV2ContextHandoff.fields.strategy,
      summary: Schema.optional(Schema.String),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("fork"),
      source: OrchestrationV2ForkSource,
      targetThreadId: ThreadId,
      providerThreadId: Schema.optional(ProviderThreadId),
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("thread_created"),
      targetThreadId: ThreadId,
      targetRunId: Schema.NullOr(RunId),
      targetProviderInstanceId: ProviderInstanceId,
      targetModel: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      ...baseFields,
      ...OrchestrationV2SecretRequestFields,
    }),
    Schema.Struct({
      ...baseFields,
      ...OrchestrationV2LinkRequestFields,
    }),
    Schema.Struct({
      ...baseFields,
      ...OrchestrationV2FeedbackRequestFields,
    }),
    Schema.Struct({
      ...baseFields,
      ...OrchestrationV2SubagentTurnItemFields,
      ...wireMarkers.subagent,
    }),
    Schema.Struct({
      ...baseFields,
      type: Schema.Literal("dynamic_tool"),
      toolName: Schema.NullOr(TrimmedNonEmptyString),
      viewedImagePath: Schema.optional(TrimmedNonEmptyString),
      input: Schema.Unknown,
      output: Schema.optional(Schema.Unknown),
      /** Set on the wire when output was withheld; fetch it with getTurnItem. */
      outputOmitted: Schema.optional(Schema.Boolean),
    }),
  ]);
};

export const OrchestrationV2TurnItem = makeOrchestrationV2TurnItem(Schema.DateTimeUtc, {
  /** Same as the text of message `messageId`. */
  message: { textOmitted: DedupedBodyMarker },
  /** Same as the prompt and result of subagent `subagentId`. */
  subagent: {
    promptOmitted: DedupedBodyMarker,
    resultOmitted: DedupedBodyMarker,
    resultTruncated: TruncatedBodyMarker,
  },
});
export type OrchestrationV2TurnItem = typeof OrchestrationV2TurnItem.Type;

// Dropping unknown rows validates every decoded row a second time. Lists of only known rows, nearly
// all of them, pass the first member; the rest are retried through the compatible codec.
const knownRowsFirst = <Row extends Schema.Top, Compatible extends Schema.Top>(
  row: Row,
  compatible: Compatible,
): Compatible => Schema.Union([Schema.Array(row), compatible]) as unknown as Compatible;

export const turnItemArray = <
  Members extends ReadonlyArray<Schema.Top & { readonly fields: object }>,
>(
  union: Schema.Union<Members>,
) => knownRowsFirst(union, ForwardCompatibleUnionArray(union.members, "type"));

export const projectedTurnItemArray = <Row extends Schema.Top, Item extends Schema.Top>(
  row: Row,
  rowWithUnknownItem: Item,
) =>
  knownRowsFirst(
    row,
    Schema.Array(rowWithUnknownItem).pipe(
      Schema.decodeTo(
        Schema.Array(Schema.toType(row)),
        SchemaTransformation.transform<ReadonlyArray<Row["Type"]>, ReadonlyArray<Item["Type"]>>({
          decode: (rows) =>
            rows.filter(
              (projected) => !isUnknownUnionMember((projected as { readonly item: unknown }).item),
            ) as ReadonlyArray<Row["Type"]>,
          encode: (rows) => rows,
        }),
      ),
    ),
  );

export const OrchestrationV2ProjectedTurnItem = Schema.Struct({
  position: NonNegativeInt,
  visibility: Schema.Literals(["local", "inherited", "synthetic"]),
  sourceThreadId: ThreadId,
  sourceItemId: TurnItemId,
  item: OrchestrationV2TurnItem,
});
export type OrchestrationV2ProjectedTurnItem = typeof OrchestrationV2ProjectedTurnItem.Type;

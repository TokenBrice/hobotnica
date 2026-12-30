import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import {
  ContextHandoffId,
  EnvironmentId,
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
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import {
  AgentFeedbackPreview,
  AgentFeedbackRequestStatus,
  AgentFeedbackTrace,
} from "./historicalRecords.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2LinkedSender, OrchestrationV2ProviderRef } from "./orchestrationV2Core.ts";
import {
  DelegatedVerdict,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ConversationMessage,
  OrchestrationV2IdleCompaction,
  OrchestrationV2Notification,
  OrchestrationV2PlanStep,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Run,
} from "./orchestrationV2Entities.ts";
import {
  OrchestrationV2CreationFields,
  OrchestrationV2ForkSource,
  type TurnItemDateTimeSchema,
} from "./orchestrationV2Internal.ts";
import {
  OrchestrationV2FileChangeDetail,
  OrchestrationV2FileSearchResult,
  OrchestrationV2LinkRequestStatus,
  OrchestrationV2ModelSwitch,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2SecretRequestDelivery,
  OrchestrationV2SecretRequestField,
  OrchestrationV2SecretRequestStatus,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2UserInputQuestion,
  OrchestrationV2UserMessageInputIntent,
  OrchestrationV2WebSearchResult,
} from "./orchestrationV2TurnItems.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderRequestKind,
  UserInputAttachmentAnswerPayload,
} from "./providerPolicy.ts";
import { ToolActivityIcon, ToolActivitySource, ToolActivitySurface } from "./providerRuntime.ts";
import { SubagentOrigin } from "./subagentTelemetry.ts";

/** Notices without a level predate it and are warnings. */
const OrchestrationV2SystemNoticeLevel = Schema.Literals(["info", "warning", "error"]);

const AssistantMessagePhase = Schema.Literals(["commentary", "partial_answer", "final_answer"]);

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

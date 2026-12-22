import {
  OrchestrationSearchThreadsInput,
  OrchestratorMcpThreadSearchScope,
  OrchestratorMcpActivitySearchHit,
  OrchestratorMcpSubagentSearchHit,
  OrchestrationThreadSearchMatch,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
  TrimmedNonEmptyString,
  ModelSelection,
  RuntimeMode,
  ProviderInteractionMode,
  RuntimeRequestId,
  ProviderUserInputAnswers,
  IsoDateTime,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadStatus,
  OrchestrationV2DispatchCommandResult,
  ThreadId,
  RunId,
  NonNegativeInt,
  ProjectId,
  clampedPositiveInt,
  MAX_DELEGATED_RESULT_BYTES,
} from "@hobotnica/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { McpModelSelection, withAdvertisedSchema } from "../../advertisedJsonSchema.ts";

const ThreadOrganizeTool = Tool.make("hobotnica_thread_organize", {
  description:
    "Settle, unsettle, or mark unread. Current thread by default. Self-settle at turn end unless failure or queued message.",
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["settle", "unsettle", "mark_unread"]),
  }),
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
  nextTextOffset: Schema.optionalKey(NonNegativeInt),
  attachmentCount: NonNegativeInt,
  queueHeld: Schema.Boolean,
  drainHeld: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("hobotnica_queue", {
  ...commandTool,
  description:
    "Queued messages. Long text: textOffset=nextTextOffset. Edit keeps attachments. Reorder before beforeRunId (null: end). promote_to_steer targets the active run.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)),
    targetRunId: Schema.optional(RunId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
    textOffset: Schema.optional(NonNegativeInt),
  }),
  success: Schema.Union([
    Schema.Struct({ items: Schema.Array(queueEntry), nextCursor: Schema.NullOr(NonNegativeInt) }),
    queueEntry,
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
const AdvertisedPendingRequestAnswers = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Array(Schema.String)]),
);
const PendingRequestAnswers = withAdvertisedSchema(
  Schema.Union([ProviderUserInputAnswers, Schema.fromJsonString(ProviderUserInputAnswers)]),
  AdvertisedPendingRequestAnswers,
).annotate({
  description: "question.id -> string | string[]",
});
const PendingRequestTool = Tool.make("hobotnica_pending_request", {
  ...commandTool,
  description:
    "Pending questions (current thread default; no approvals). list: IDs. read/respond: requestId; respond: answers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(PendingRequestAnswers),
    includeQuestions: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Union([
    Schema.Struct({
      requestIds: Schema.Array(RuntimeRequestId),
      requests: Schema.optional(
        Schema.Array(
          Schema.Struct({ requestId: RuntimeRequestId, questions: Schema.Array(question) }),
        ),
      ),
    }),
    Schema.Struct({ requestId: RuntimeRequestId, questions: Schema.Array(question) }),
    OrchestrationV2DispatchCommandResult,
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const ThreadConfigureTool = Tool.make("hobotnica_thread_configure", {
  ...commandTool,
  description:
    "Read provider/model/modes (default: current thread). Update via `modelSelection` from `orchestrator_capabilities`. Modes stay.",
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(McpModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const ThreadTransferTool = Tool.make("hobotnica_thread_transfer", {
  ...commandTool,
  description:
    "Fork ONLY when the user explicitly asks to fork or branch. Default sourcePoint: latest stable run. Parallel work: `delegate_task`, never `fork`. status lists transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "status"]),
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const ThreadSearchTool = Tool.make("hobotnica_thread_search", {
  ...commandTool,
  description:
    "Search threads and history. Terms including OR are literal. Pass nextCursor as cursor even on empty pages.",
  parameters: Schema.Struct({
    ...OrchestrationSearchThreadsInput.fields,
    cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
    projectId: Schema.optional(ProjectId),
    includeArchived: Schema.optional(Schema.Boolean),
    scope: Schema.optional(OrchestratorMcpThreadSearchScope),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    incomplete: Schema.optionalKey(Schema.Boolean),
    nextCursor: Schema.optionalKey(Schema.String),
    backfillIncomplete: Schema.optional(Schema.Boolean),
    matches: Schema.Array(
      Schema.Union([
        Schema.Struct({
          threadId: OrchestrationThreadSearchMatch.fields.threadId,
          projectId: OrchestrationThreadSearchMatch.fields.projectId,
          title: Schema.String,
          branch: Schema.NullOr(Schema.String),
          status: OrchestratorMcpThreadStatus,
          settled: Schema.Boolean,
          updatedAt: IsoDateTime,
          hits: NonNegativeInt,
          messageId: Schema.optional(OrchestrationThreadSearchMatch.fields.messageId),
          link: Schema.optional(Schema.String),
          source: Schema.Literals(["title", "user", "assistant"]),
          snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
          messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
        }),
        OrchestratorMcpActivitySearchHit,
        OrchestratorMcpSubagentSearchHit,
      ]),
    ),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SubmitOutputTool = Tool.make("hobotnica_submit_output", {
  ...commandTool,
  description:
    "Return requested structured output as `json` text matching the message schema. On rejection, fix the mismatch and retry.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({
    json: Schema.String.check(Schema.isMaxLength(200000)).annotate({
      description: `Max ${MAX_DELEGATED_RESULT_BYTES.toLocaleString("en-US")} bytes as compact JSON.`,
    }),
  }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.submitOutputVisible);

export const ThreadToolkit = Toolkit.make(
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  PendingRequestTool,
  QueueTool,
  SubmitOutputTool,
);

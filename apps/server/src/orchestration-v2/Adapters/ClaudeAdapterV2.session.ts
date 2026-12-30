import type {
  OrchestrationV2ProviderSession,
  ProviderInstanceId,
  OrchestrationV2ProviderThread,
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2PendingBackgroundTask,
  ThreadId,
  OrchestrationV2ProviderTurn,
  OrchestrationV2SubagentWorkflow,
  OrchestrationV2WorkflowRunHandles,
  RunId,
  OrchestrationV2PlanStep,
  ProviderApprovalPushHooks,
  ProviderApprovalOption,
  OrchestrationV2UserInputQuestion,
  MessageId,
  OrchestrationV2ProviderFailure,
  ModelSelection,
  OrchestrationV2Subagent,
  OrchestrationV2PlanArtifact,
  ProviderThreadId,
  OrchestrationV2ProviderGoal,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import {
  providerSessionRecord,
  providerThreadRecord,
} from "@hobotnica/provider-core/server/adapterSession";
import { CLAUDE_PROVIDER, ClaudeProviderCapabilitiesV2 } from "./claudeIdentity.ts";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type {
  ActiveClaudeTurnContext,
  ClaudeLiveQueryContext,
  ClaudeMessageUsage,
  ActiveClaudeSubagent,
  ActiveClaudeToolCall,
  ClaudeSubagentProjectionTarget,
  ClaudeAdapterV2Options,
  ActiveClaudeProviderRetry,
  PendingClaudeRuntimeRequest,
  PendingClaudeSubagentLaunch,
} from "./ClaudeAdapterV2.types.ts";
import type { BackgroundWorkReport } from "@hobotnica/provider-core/server/notification";
import type {
  SDKMessage,
  SDKAssistantMessage,
  SDKResultMessage,
  CanUseTool,
  Options as ClaudeQueryOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeAgentSdkQuerySession } from "./claudeQueryRunner.ts";
import * as Ref from "effect/Ref";
import type { ClaudeToolClassification, ClaudeNativeToolInput } from "./ClaudeAdapterV2.tools.ts";
import type {
  ClaudeNativeToolOutput,
  ClaudeToolPresentation,
  ClaudeToolResultContentBlock,
  claudeApprovalPresentation,
} from "./claudeToolProjection.ts";
import type * as Deferred from "effect/Deferred";
import type { ProviderTextDeltaCoalescer } from "@hobotnica/provider-core/server/textDeltaCoalescer";
import type * as Cause from "effect/Cause";
import type {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeSettingsLaunchArgError,
  ClaudeAppendSystemPromptMissingValueError,
  ClaudeAppendSystemPromptFileError,
} from "./claudeQueryErrors.ts";
import type { PlatformError } from "effect/PlatformError";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerSettings from "../../serverSettings.ts";
import {
  type ClaudeModelCatalog,
  BUNDLED_CLAUDE_MODEL_CATALOG,
  scopeClaudeModelCatalog,
  resolveClaudeCatalogContextWindowTokens,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  type CompiledClaudeModelSelection,
  compileClaudeModelSelection,
} from "../../claudeModelOptions.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import * as Path from "effect/Path";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  type ClaudeRuntimeQueryPolicy,
  type ClaudeBypassAvailability,
  resolveClaudeModeAvailability,
} from "./claudeRuntimePolicy.ts";
import type { ClaudeLaunchArgPermissionLimits } from "./claudeQueryOptions.ts";
import { makeClaudeLaunchSettings } from "./ClaudeAdapterV2.launch.ts";
import { discoverClaudeSkills } from "../../provider/Drivers/ClaudeSkills.ts";
import * as FileSystem from "effect/FileSystem";
import { claudeProgramReader } from "../../provider/Drivers/ClaudeExecutable.ts";
import * as Queue from "effect/Queue";
import type * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import type { WorkflowAgentTranscriptCursor } from "../workflowAgentTranscript.ts";
import type { WorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import type { ClaudeLedgerUsage } from "../../provider/ClaudeTurnTokenUsage.ts";
import { makeClaudeAttachmentBudget } from "./claudeUserMessage.ts";
import type { ClaudeTaskList } from "./ClaudeAdapterV2.tasks.ts";
import { makePendingRuntimeRequests } from "@hobotnica/provider-core/server/PendingRuntimeRequests";
import { normalizeClaudeSessionTitle } from "./ClaudeAdapterV2.turn.ts";
import { strongNativeRef } from "@hobotnica/provider-core/server/itemEnvelope";

// These sets live as long as the adapter, which outlives every session.
const RECENT_SET_LIMIT = 1_000;

/** A set that forgets its oldest entry once it holds `limit` of them. */
export function makeRecentSet<A>(limit = RECENT_SET_LIMIT) {
  const entries = new Set<A>();
  return {
    has: (value: A) => entries.has(value),
    delete: (value: A) => entries.delete(value),
    add: (value: A) => {
      entries.add(value);
      if (entries.size <= limit) return;
      for (const oldest of entries) {
        entries.delete(oldest);
        return;
      }
    },
  };
}

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly workingDirectory: string;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  const { workingDirectory, ...session } = input;
  return providerSessionRecord({
    ...session,
    driver: CLAUDE_PROVIDER,
    capabilities: ClaudeProviderCapabilitiesV2,
    cwd: input.cwd ?? workingDirectory,
  });
}

export function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly forkedFrom?: NonNullable<OrchestrationV2ProviderThread["forkedFrom"]>;
  readonly nativeMetadata?: NonNullable<OrchestrationV2ProviderThread["nativeMetadata"]>;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    ...providerThreadRecord({
      ...input,
      id: input.idAllocator.derive.providerThread({
        driver: CLAUDE_PROVIDER,
        nativeThreadId: input.nativeThreadId,
      }),
      driver: CLAUDE_PROVIDER,
      createdAt: input.now,
      updatedAt: input.now,
    }),
    ...(input.nativeMetadata === undefined ? {} : { nativeMetadata: input.nativeMetadata }),
  };
}

type ClaudeApprovalArtifacts = {
  node: OrchestrationV2ExecutionNode;
  request: OrchestrationV2RuntimeRequest;
  turnItem: Extract<OrchestrationV2TurnItem, { type: "approval_request" | "user_input_request" }>;
};

export interface ClaudeOps {
  readonly stopTaskOutputTail: (toolUseId: string) => Effect.Effect<void>;
  readonly queryPolicyForTurn: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<ClaudeRuntimeQueryPolicy>;
  readonly launchArgPermissionLimits: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    queryPolicy: ClaudeRuntimeQueryPolicy,
  ) => Effect.Effect<ClaudeLaunchArgPermissionLimits>;
  readonly observeQuotaPolicy: (
    turn: ActiveClaudeTurnContext,
    live: ClaudeLiveQueryContext,
  ) => void;
  readonly announceAutoFallback: (
    turn: ActiveClaudeTurnContext,
    live: ClaudeLiveQueryContext,
  ) => Effect.Effect<void>;
  readonly isNestedSubagentTask: (taskId: string) => Effect.Effect<boolean>;
  readonly recordWakeReport: (
    nativeThreadId: string,
    taskId: string,
    report: BackgroundWorkReport,
  ) => Effect.Effect<void>;
  readonly startUserTurnForWakeReports: (nativeThreadId: string) => Effect.Effect<void>;
  readonly takeWakeReports: (
    nativeThreadId: string,
  ) => Effect.Effect<
    | ReadonlyMap<string, { readonly report: BackgroundWorkReport; readonly turn: number }>
    | undefined
  >;
  readonly clearWakeReports: (nativeThreadId: string) => Effect.Effect<void>;
  readonly trackClaudeMonitorCalls: (message: SDKMessage) => Effect.Effect<void>;
  readonly trackClaudeScheduledWakeup: (
    nativeThreadId: string,
    message: SDKMessage,
  ) => Effect.Effect<void>;
  readonly publishedPendingBackgroundTasks: (
    nativeThreadId: string | null,
    roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2PendingBackgroundTask>>;
  readonly isClaudeMonitorTask: (input: {
    readonly nativeThreadId: string;
    readonly taskId: string;
    readonly toolUseId: string | undefined;
  }) => Effect.Effect<boolean>;
  readonly endClaudeMonitorTasks: (
    ended: (taskId: string, task: { readonly nativeThreadId: string }) => boolean,
  ) => Effect.Effect<
    ReadonlyMap<string, { readonly toolUseId: string; readonly nativeThreadId: string }>
  >;
  readonly hasRunningClaudeMonitor: (nativeThreadId: string) => Effect.Effect<boolean>;
  readonly isClaudeMonitorEventWake: (messages: ReadonlyArray<SDKMessage>) => boolean;
  readonly claudeTaskOutcome: (
    status: "completed" | "failed" | "stopped",
  ) => "completed" | "failed" | "cancelled";
  readonly opaqueTaskWakeReport: (
    nativeThreadId: string,
    message: Extract<SDKMessage, { type: "system"; subtype: "task_notification" }>,
  ) => Effect.Effect<BackgroundWorkReport>;
  readonly withAdapterNativeMetadata: (
    providerThread: OrchestrationV2ProviderThread,
    nativeThreadId: string,
  ) => OrchestrationV2ProviderThread;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly reportStartupPhase: (phase: string | undefined) => Effect.Effect<void>;
  readonly persistAttachmentBudget: (nativeThreadId: string) => Effect.Effect<void>;
  readonly emitContextUsage: (
    context: ActiveClaudeTurnContext,
    usage: ClaudeMessageUsage | number,
    requestStarted?: boolean,
  ) => Effect.Effect<void>;
  readonly completeProviderRetry: (
    context: ActiveClaudeTurnContext,
    updatedAt: DateTime.Utc,
  ) => Effect.Effect<void>;
  readonly failExpiredProviderRetry: (
    context: ActiveClaudeTurnContext,
    attemptAt: DateTime.Utc,
  ) => Effect.Effect<void>;
  readonly failUnansweredRequest: (
    context: ActiveClaudeTurnContext,
    since: DateTime.Utc,
  ) => Effect.Effect<void>;
  readonly clearUnansweredRequestWatch: (context: ActiveClaudeTurnContext) => Effect.Effect<void>;
  readonly rememberProviderThread: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void>;
  readonly applySessionTitle: (
    query: ClaudeAgentSdkQuerySession,
    nativeThreadId: string,
    title: string,
  ) => Effect.Effect<void>;
  readonly rosterForNativeThread: (
    all: ReadonlyMap<string, Map<string, OrchestrationV2PendingBackgroundTask>>,
    nativeThreadId: string,
  ) => Map<string, OrchestrationV2PendingBackgroundTask>;
  readonly hasPendingBackgroundTaskOnNativeThread: (
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<boolean>;
  readonly taskIdSetForNativeThread: (
    all: ReadonlyMap<string, Set<string>>,
    nativeThreadId: string,
  ) => Set<string>;
  readonly addTaskIdsToNativeThreadSet: (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
    taskIds: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
  readonly clearTaskIdFromNativeThreadSet: (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly clearNativeThreadTaskIdSet: (
    ref: Ref.Ref<Map<string, Set<string>>>,
    nativeThreadId: string,
  ) => Effect.Effect<void>;
  readonly isWakeEligibleOpaqueBackgroundTaskOnNativeThread: (
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<boolean>;
  readonly isKnownOpaqueBackgroundTaskOnNativeThread: (
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<boolean>;
  readonly consumeWakeEligibilityForBufferedNotification: (
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly clearOpaqueBackgroundTaskReplayTombstone: (
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly owedWakeTasksForNativeThread: (
    nativeThreadId: string,
  ) => Effect.Effect<OrchestrationV2PendingBackgroundTask[]>;
  readonly emitProviderThreadRoster: (input: {
    readonly nativeThreadId: string;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly status?: OrchestrationV2ProviderThread["status"];
  }) => Effect.Effect<void>;
  readonly trackClaudeGoal: (input: {
    readonly nativeThreadId: string;
    readonly context: ActiveClaudeTurnContext;
    readonly message: SDKMessage;
  }) => Effect.Effect<void>;
  readonly replacePendingBackgroundTasks: (
    nativeThreadId: string,
    tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  ) => Effect.Effect<void>;
  readonly upsertPendingBackgroundTask: (
    nativeThreadId: string,
    task: OrchestrationV2PendingBackgroundTask,
  ) => Effect.Effect<void>;
  readonly clearPendingBackgroundTask: (
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<boolean>;
  readonly clearPendingBackgroundTasksForNativeThread: (
    nativeThreadId: string,
  ) => Effect.Effect<void>;
  readonly forgetAbsorbedWake: (nativeThreadId: string) => Effect.Effect<void>;
  readonly clearWakeStateForNativeThread: (nativeThreadId: string) => Effect.Effect<void>;
  readonly releaseContinuationLatch: (nativeThreadId: string) => Effect.Effect<void>;
  readonly markAbsorbedWake: (nativeThreadId: string) => Effect.Effect<void>;
  readonly unreportedBackgroundTasks: (
    nativeThreadId: string,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2PendingBackgroundTask>>;
  readonly emitLostBackgroundWork: (
    nativeThreadId: string,
    tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  ) => Effect.Effect<void>;
  readonly resetBackgroundTaskStateForNativeThreadProcess: (
    nativeThreadId: string,
    options?:
      | {
          readonly status?: OrchestrationV2ProviderThread["status"];
          readonly exitedUnexpectedly?: boolean;
        }
      | undefined,
  ) => Effect.Effect<void>;
  readonly claudeSubagentIds: (
    context: ActiveClaudeTurnContext,
    taskId: string,
  ) => {
    nodeId: OrchestrationV2ExecutionNode["id"];
    childRootNodeId: OrchestrationV2ExecutionNode["id"];
    childThreadId: ThreadId;
    turnItemId: OrchestrationV2TurnItem["id"];
  };
  readonly resolveItemOrdinal: (
    context: ActiveClaudeTurnContext,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly providerTurnPayload: (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly status: OrchestrationV2ProviderTurn["status"];
    readonly completedAt: DateTime.Utc | null;
  }) => OrchestrationV2ProviderTurn;
  readonly buildToolCallArtifacts: (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly classification: ClaudeToolClassification;
    readonly toolInput: ClaudeNativeToolInput;
    readonly threadId: ThreadId;
    readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
    readonly ordinal: number;
    readonly output: ClaudeNativeToolOutput;
    readonly status: Extract<
      OrchestrationV2TurnItem["status"],
      "running" | "completed" | "failed" | "interrupted" | "cancelled"
    >;
    readonly startedAt: DateTime.Utc;
    readonly updatedAt: DateTime.Utc;
    readonly presentation: ClaudeToolPresentation | undefined;
    readonly toolNonExecutionKind?: string;
  }) => {
    node: OrchestrationV2ExecutionNode;
    turnItem: Extract<OrchestrationV2TurnItem, { type: ClaudeToolClassification["itemType"] }>;
  };
  readonly emitToolCallArtifacts: (artifacts: {
    readonly node: OrchestrationV2ExecutionNode;
    readonly turnItem: OrchestrationV2TurnItem;
  }) => Effect.Effect<void>;
  readonly transcriptModel: (
    context: ActiveClaudeTurnContext,
    nativeThreadId: string,
    taskId: string,
  ) => Effect.Effect<string | undefined>;
  readonly recoverResumedClaudeSubagent: (resume: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeThreadId: string;
    readonly taskId: string;
    readonly toolUseId: string | undefined;
    readonly title: string;
  }) => Effect.Effect<void>;
  readonly withWorkflowMemberThreadIds: (
    workflow: OrchestrationV2SubagentWorkflow,
    coordinatorChildThreadId: ThreadId,
  ) => OrchestrationV2SubagentWorkflow;
  readonly emitSubagentConversationMessage: (input: {
    readonly nativeItemId: string;
    readonly threadId: ThreadId;
    readonly senderThreadId?: ThreadId;
    readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly workflowScript?: boolean;
    readonly ordinal: number;
    readonly now: DateTime.Utc;
  }) => Effect.Effect<void>;
  readonly projectClaudeWorkflowMembers: (input: {
    readonly coordinator: ActiveClaudeSubagent;
    readonly workflow: OrchestrationV2SubagentWorkflow;
  }) => Effect.Effect<void>;
  readonly discardBufferedSubagentStarts: (
    nativeThreadId: string,
    taskId: string,
    outcome: SDKMessage,
  ) => Effect.Effect<void>;
  readonly findSubagentTranscriptDir: (
    context: ActiveClaudeTurnContext,
    taskId: string,
  ) => Effect.Effect<{ transcriptDir: string; configDir: string | undefined } | undefined>;
  readonly settleTranscripts: (
    live: ClaudeLiveQueryContext,
    message: SDKMessage,
  ) => Effect.Effect<void>;
  readonly finishForkedSkillTranscript: (
    live: ClaudeLiveQueryContext,
    toolUseId: string,
  ) => Effect.Effect<void>;
  readonly updateClaudeSubagentNode: (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly taskId: string;
    readonly toolUseId?: string;
    readonly prompt?: string;
    readonly title?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly owner?: ActiveClaudeSubagent;
    readonly nativeTaskType?: string;
    readonly progress?: string;
    readonly workflowFrame?: unknown;
    readonly workflowName?: string;
    readonly workflowRunHandles?: OrchestrationV2WorkflowRunHandles;
    readonly result?: string;
    readonly status: Extract<
      OrchestrationV2ExecutionNode["status"],
      "running" | "completed" | "failed" | "cancelled"
    >;
    readonly reopen?: boolean;
    readonly nativeRunId?: string;
    readonly nativeOutcome?: Extract<
      SDKMessage,
      { readonly type: "system"; readonly subtype: "task_notification" }
    >;
    readonly processExited?: true;
    readonly onlyIfRunningInRun?: RunId | null;
  }) => Effect.Effect<void>;
  readonly emitClaudePlanProjection: (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly kind: "todo_list" | "proposed_plan";
    readonly steps?: ReadonlyArray<OrchestrationV2PlanStep>;
    readonly markdown?: string;
  }) => Effect.Effect<void, IdAllocator.IdAllocatorV2AllocationError>;
  readonly resolveSubagentByToolUseId: (
    context: ActiveClaudeTurnContext,
    toolUseId: string,
  ) => Effect.Effect<ActiveClaudeSubagent | undefined>;
  readonly findToolCall: (
    context: ActiveClaudeTurnContext,
    nativeItemId: string,
  ) => ActiveClaudeToolCall | undefined;
  readonly toolCallsFor: (
    context: ActiveClaudeTurnContext,
    toolCall: ActiveClaudeToolCall,
  ) => Map<string, ActiveClaudeToolCall>;
  readonly ensureToolCallStarted: (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly toolName: string;
    readonly toolInput: ClaudeNativeToolInput;
    readonly parentToolUseId: string | null;
    readonly presentation?: ClaudeToolPresentation | undefined;
  }) => Effect.Effect<ActiveClaudeToolCall>;
  readonly subagentProjectionTarget: (
    subagent: ActiveClaudeSubagent,
  ) => ClaudeSubagentProjectionTarget;
  readonly startSubagentToolCall: (
    target: ClaudeSubagentProjectionTarget,
    call: {
      readonly nativeItemId: string;
      readonly toolName: string;
      readonly toolInput: ClaudeNativeToolInput;
      readonly presentation: ClaudeToolPresentation | undefined;
      readonly startedAt: DateTime.Utc;
    },
  ) => Effect.Effect<ActiveClaudeToolCall>;
  readonly announceMcpSignIns: (
    liveQuery: ClaudeLiveQueryContext,
    context: ActiveClaudeTurnContext,
  ) => Effect.Effect<void>;
  readonly settleToolCall: (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly toolCall: ActiveClaudeToolCall;
    readonly registry: Map<string, ActiveClaudeToolCall>;
    readonly message: SDKMessage;
    readonly toolResult: ClaudeToolResultContentBlock;
    readonly output: ClaudeNativeToolOutput;
    readonly completedAt: DateTime.Utc;
  }) => Effect.Effect<void>;
  readonly emitSubagentThinking: (
    target: ClaudeSubagentProjectionTarget,
    message: SDKAssistantMessage,
    at: DateTime.Utc,
  ) => Effect.Effect<void>;
  readonly projectSubagentTranscriptLine: (
    target: ClaudeSubagentProjectionTarget,
    line: unknown,
  ) => Effect.Effect<boolean>;
  readonly followForkedSkillTranscript: (
    context: ActiveClaudeTurnContext,
    taskId: string,
    shownUuids: Set<string>,
    finish: Deferred.Deferred<void>,
  ) => Effect.Effect<void>;
  readonly buildApprovalRequestArtifacts: (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly nativeRequestId: string;
    readonly parentNodeId?: OrchestrationV2ExecutionNode["id"];
    readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
    readonly prompt?: string;
    readonly appName?: string;
    readonly pushHooks?: ProviderApprovalPushHooks | undefined;
    readonly options?: ReadonlyArray<ProviderApprovalOption>;
    readonly presentation?: ReturnType<typeof claudeApprovalPresentation>;
    readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  }) => Effect.Effect<
    ClaudeApprovalArtifacts,
    ProviderAdapter.ProviderAdapterProtocolError | IdAllocator.IdAllocatorV2AllocationError
  >;
  readonly cancelWithdrawnRequest: (artifacts: ClaudeApprovalArtifacts) => Effect.Effect<void>;
  readonly ensureReasoningBlock: (
    context: ActiveClaudeTurnContext,
    itemId: string,
  ) => Effect.Effect<void>;
  readonly reasoningDeltas: ProviderTextDeltaCoalescer;
  readonly publishAssistantArtifacts: (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly text: string;
    readonly status: "running" | "completed" | "interrupted";
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc;
    readonly createdAt?: DateTime.Utc;
    readonly finalAnswer?: boolean;
  }) => Effect.Effect<void>;
  readonly assistantDeltas: ProviderTextDeltaCoalescer;
  readonly cutOffStreamedText: (context: ActiveClaudeTurnContext) => Effect.Effect<void>;
  readonly endToolCalls: (input: {
    readonly context: ActiveClaudeTurnContext | null;
    readonly toolCalls: ReadonlyArray<ActiveClaudeToolCall>;
    readonly status: Extract<
      OrchestrationV2ProviderTurn["status"],
      "interrupted" | "failed" | "cancelled"
    >;
    readonly completedAt: DateTime.Utc;
  }) => Effect.Effect<void>;
  readonly endSubagentCallsOfClosedQuery: (
    nativeThreadId: string,
    status: "failed" | "interrupted",
  ) => Effect.Effect<void>;
  readonly emitSteerStatus: (
    context: ActiveClaudeTurnContext,
    messageId: MessageId,
    status: "pending" | "completed" | "cancelled",
  ) => Effect.Effect<void>;
  readonly absorbHeldResult: (context: ActiveClaudeTurnContext) => void;
  readonly markSteersAccepted: (
    context: ActiveClaudeTurnContext,
    message: SDKMessage,
  ) => Effect.Effect<void>;
  readonly finalizeActiveTurn: (requested: {
    readonly context: ActiveClaudeTurnContext;
    readonly status: Extract<
      OrchestrationV2ProviderTurn["status"],
      "completed" | "interrupted" | "failed" | "cancelled"
    >;
    readonly completedAt: DateTime.Utc;
    readonly failure?: OrchestrationV2ProviderFailure;
    readonly threadDisposition?: "reusable" | "broken";
    readonly result?: SDKResultMessage;
  }) => Effect.Effect<void>;
  readonly emitAssistantTextArtifacts: (input: {
    readonly context: ActiveClaudeTurnContext;
    readonly nativeItemId: string;
    readonly text: string;
  }) => Effect.Effect<DateTime.Utc | undefined>;
  readonly endSubagentsOfReplacedQuery: (
    closedQuery: ClaudeLiveQueryContext,
  ) => Effect.Effect<void>;
  readonly finalizeActiveTurnAfterQueryExit: (
    closedQuery: ClaudeLiveQueryContext,
    cause?: Cause.Cause<ClaudeAgentSdkQueryRunnerError> | undefined,
  ) => Effect.Effect<void>;
  readonly applyWorkflowProgressWithoutTurn: (message: SDKMessage) => Effect.Effect<void>;
  readonly bufferWakeMessage: (wakeInput: {
    readonly nativeThreadId: string;
    readonly message: SDKMessage;
  }) => Effect.Effect<void>;
  readonly offerBufferedWake: (nativeThreadId: string) => Effect.Effect<void>;
  readonly holdsBufferedWake: (
    nativeThreadId: string,
    messages: readonly SDKMessage[],
  ) => Effect.Effect<boolean>;
  readonly emitRosterUpdate: (
    nativeThreadId: string,
    activeContext: ActiveClaudeTurnContext | null,
  ) => Effect.Effect<void>;
  readonly awaitCommandsMovedForSteer: (
    nativeThreadId: string,
    activeContext: ActiveClaudeTurnContext | null,
  ) => Effect.Effect<boolean>;
  readonly applyBackgroundTaskRosterMessage: (input: {
    readonly nativeThreadId: string;
    readonly message: SDKMessage;
    readonly activeContext: ActiveClaudeTurnContext | null;
  }) => Effect.Effect<boolean>;
  readonly settledTurnForSubagentFrame: (
    nativeThreadId: string,
    message: SDKMessage,
  ) => Effect.Effect<ActiveClaudeTurnContext | null>;
  readonly heldToolUseIds: (context: ActiveClaudeTurnContext) => ReadonlySet<string>;
  readonly releaseHeldRootFrames: (context: ActiveClaudeTurnContext) => Effect.Effect<void>;
  readonly handleSdkMessage: (input: {
    readonly query: ClaudeAgentSdkQuerySession;
    readonly message: SDKMessage;
  }) => Effect.Effect<void>;
  readonly canUseTool: CanUseTool;
  readonly onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]>;
  readonly onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]>;
  readonly liveProcessRunsBackgroundWork: (
    live: ClaudeLiveQueryContext,
    options?: { readonly forGoalCheck?: boolean } | undefined,
  ) => Effect.Effect<boolean>;
  readonly claudeTranscriptCandidates: (
    nativeThreadId: string,
  ) => Effect.Effect<ReadonlyArray<string>, PlatformError>;
  readonly recordedSteersAtStop: (nativeThreadId: string) => Effect.Effect<ReadonlyArray<string>>;
  readonly routedCatalogFor: (live: ClaudeLiveQueryContext) => Effect.Effect<ClaudeModelCatalog>;
  readonly applySelectionLive: (
    live: ClaudeLiveQueryContext,
    selection: CompiledClaudeModelSelection,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly openQuery: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    nativeThreadId: string,
    queryPolicy: ClaudeRuntimeQueryPolicy,
  ) => Effect.Effect<
    ClaudeLiveQueryContext,
    | ProviderAdapter.ProviderAdapterProtocolError
    | ClaudeAgentSdkQueryRunnerError
    | ClaudeSettingsLaunchArgError
    | ClaudeBackgroundWorkBlocksQueryReplacementError
    | ClaudeAppendSystemPromptMissingValueError
    | ClaudeAppendSystemPromptFileError
  >;
  readonly startTurn: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<undefined, ProviderAdapter.ProviderAdapterTurnStartError>;
  readonly interruptTurn: (
    turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) => Effect.Effect<
    void,
    | ProviderAdapter.ProviderAdapterInterruptError
    | ProviderAdapter.ProviderAdapterInterruptTimeoutError
  >;
  readonly scheduleSteerBackgroundMoves: (
    context: ActiveClaudeTurnContext,
    live: ClaudeLiveQueryContext,
  ) => Effect.Effect<void>;
  readonly steerTurn: (
    turnInput: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<
    undefined,
    ProviderAdapter.ProviderAdapterSteerRunError | ProviderAdapter.ProviderAdapterSteerDeclinedError
  >;
  readonly closeSession: () => Effect.Effect<void>;
  readonly settleExclusively: <A, E>(settle: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly closeLiveQueryForNativeThread: (nativeThreadId: string) => Effect.Effect<void>;
  readonly claudeTranscriptState: (
    nativeThreadId: string,
  ) => Effect.Effect<"missing" | "conversation" | "empty", PlatformError>;
}

export function* makeClaudeSessionAdapter(adapterOptions: ClaudeAdapterV2Options) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  // `onElicitation` shows Hobotnica's own requests and passes on the person's answer to each.
  yield* mcpSessions.showsApprovalRequests(adapterOptions.instanceId);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const { attachmentsDir, fileSystem, path, random, idAllocator, queryRunner } = adapterOptions;
  const loadModelCatalog = (
    adapterOptions.modelCatalog ?? Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG)
  ).pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, adapterOptions.settings.customModels)),
  );
  // Reloaded at each turn and steer so downloaded manifest updates apply without a release.
  let modelCatalog = yield* loadModelCatalog;
  // Results report the window Claude Code compacts against; outside the catalog it is the only source.
  const reportedContextWindows = new Map<string, number>();
  const claudeContextWindow = (modelSelection: ModelSelection): number | null =>
    resolveClaudeCatalogContextWindowTokens(modelCatalog, modelSelection) ??
    reportedContextWindows.get(
      compileClaudeModelSelection(modelSelection, modelCatalog).apiModelId,
    ) ??
    null;
  const continuationRequests = adapterOptions.continuationRequests ?? {
    offer: () => Effect.void,
  };
  const homePath = yield* resolveClaudeHomePath(
    adapterOptions.settings,
    adapterOptions.environment,
  ).pipe(Effect.provideService(Path.Path, path));
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const customHome =
    adapterOptions.settings.homePath.trim().length > 0 ||
    adapterOptions.environment.CLAUDE_CONFIG_DIR !== hostEnvironment.CLAUDE_CONFIG_DIR;
  const announcedBypassDowngrades = makeRecentSet<ThreadId>();
  // Native session ids, so a resumed session does not repeat its notice.
  const announcedAutoFallbacks = makeRecentSet<string>();
  // Sessions Claude Code reported gone on resume; resumeThread fails them into a fresh session.
  // Adapter-wide because an idle provider session closes before the user resends.
  const missingNativeThreads = makeRecentSet<string>();
  const resolveBypassAvailability = (cwd: string | null) =>
    resolveClaudeModeAvailability({
      settings: adapterOptions.settings,
      homePath,
      customHome,
      cwd,
      fileSystem,
      path,
    });
  const routeModelCatalog = adapterOptions.routeModelCatalog ?? Effect.succeed;
  const { resolveSubagentPromptCacheTtl, resolveToolSearchOverride, resolveAutoCompactWindow } =
    makeClaudeLaunchSettings({
      environment: adapterOptions.environment,
      settings: adapterOptions.settings,
      customHome,
      homePath,
      fileSystem,
      path,
    });
  const userInvocableSkills = (cwd: string | null) =>
    discoverClaudeSkills(
      adapterOptions.settings,
      cwd ?? undefined,
      adapterOptions.environment,
    ).pipe(
      Effect.map(
        (skills) =>
          new Map(
            skills
              .filter((skill) => skill.enabled && skill.userInvocable !== false)
              .map((skill) => [skill.name, skill]),
          ),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // Outlives sessions: idle release reopens one every few minutes. A connected server is forgotten,
  // so losing its sign-in later is announced again.
  const announcedMcpSignIns = makeRecentSet<string>();
  const mcpSignInKey = (nativeThreadId: string, server: string) =>
    `${nativeThreadId}\u0000${server}`;
  return {
    mcpSessions,
    spawner,
    serverSettings,
    attachmentsDir,
    fileSystem,
    path,
    random,
    idAllocator,
    queryRunner,
    loadModelCatalog,
    reportedContextWindows,
    claudeContextWindow,
    continuationRequests,
    hostPlatform,
    announcedBypassDowngrades,
    announcedAutoFallbacks,
    missingNativeThreads,
    resolveBypassAvailability,
    routeModelCatalog,
    resolveSubagentPromptCacheTtl,
    resolveToolSearchOverride,
    resolveAutoCompactWindow,
    userInvocableSkills,
    announcedMcpSignIns,
    mcpSignInKey,
    adapterOptions,
    get modelCatalog() {
      return modelCatalog;
    },
    set modelCatalog(catalog) {
      modelCatalog = catalog;
    },
  };
}

export function* makeClaudeSessionState(
  adapter: ClaudeSessionContext["adapter"],
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const { adapterOptions } = adapter;
  const sessionScope = yield* Effect.scope;
  const now = yield* DateTime.now;
  const session = providerSession({
    providerSessionId: input.providerSessionId,
    providerInstanceId: adapterOptions.instanceId,
    cwd: input.runtimePolicy.cwd,
    workingDirectory: yield* HostProcess.WorkingDirectory,
    model: input.modelSelection.model,
    now,
  });
  const readProgram = yield* claudeProgramReader(
    adapterOptions.settings.binaryPath,
    adapterOptions.environment,
  );
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const activeTurn = yield* Ref.make<ActiveClaudeTurnContext | null>(null);
  const taskOutputTails = new Map<
    string,
    { readonly fiber: Fiber.Fiber<void>; readonly stop: Deferred.Deferred<void> }
  >();
  const sdkMessageLock = yield* Semaphore.make(1);
  // Members can finish after the launching turn; retain state to emit each transition once.
  const workflowMemberStates = yield* Ref.make(
    new Map<
      string,
      {
        readonly status: OrchestrationV2Subagent["status"];
        readonly attempt: number;
        readonly transcriptReadAttempts: number;
        readonly finalTranscriptRead: boolean;
        readonly agentId: string | undefined;
        readonly transcriptCursor: WorkflowAgentTranscriptCursor;
        readonly transcriptMetadata: WorkflowAgentMetadata;
        readonly nextItemOrdinal: number;
        readonly toolCalls: Map<string, ActiveClaudeToolCall>;
        readonly textShown: boolean;
        readonly turnEnded: boolean;
        readonly resultShown: boolean;
        readonly result: string | undefined;
        readonly label: string;
        readonly prompt: string;
        readonly model: string;
        readonly createdAt: DateTime.Utc;
        readonly startedAt: DateTime.Utc | null;
        readonly completedAt: DateTime.Utc | null;
      }
    >(),
  );
  const interruptedTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
  const steeredTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
  const queryContext = yield* Ref.make<ClaudeLiveQueryContext | null>(null);
  // Wake buffers replay result frames, so ledger growth is measured once on arrival.
  const resultLedgerUsage = new WeakMap<SDKMessage, ClaudeLedgerUsage>();
  // The process each result came from: a later turn can replay one from a process that has exited.
  const resultSources = new WeakMap<SDKMessage, ClaudeAgentSdkQuerySession>();
  const resultsReportingNewContextWindow = new WeakSet<SDKMessage>();
  const openedNativeThreads = yield* Ref.make(new Set<string>());
  const pdfBudgets = new Map<string, ReturnType<typeof makeClaudeAttachmentBudget>>();
  // Digests of MCP app notes already in each native session's history, by key. Cleared when it
  // compacts; persisted in native metadata so a restarted server does not resend them.
  const deliveredAppContext = new Map<string, ReadonlyMap<string, string>>();
  const latestPlanByKind = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact>());
  // Claude 5 task tools edit one list per native session, across turns.
  const taskListsByNativeThread = yield* Ref.make(new Map<string, ClaudeTaskList | undefined>());
  const providerRetries = yield* Ref.make(
    new Map<OrchestrationV2ProviderTurn["id"], ActiveClaudeProviderRetry>(),
  );
  const pendingRuntimeRequests = yield* makePendingRuntimeRequests<PendingClaudeRuntimeRequest>();
  const mcpElicitationSessionGrants = yield* Ref.make(new Set<string>());
  // Background local_bash tasks can trigger wake turns on the query stream with no active provider turn.
  const lastTurnRouteByNativeThread = yield* Ref.make(
    new Map<string, { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId }>(),
  );
  const pendingBackgroundTasksByNativeThread = yield* Ref.make(
    new Map<string, Map<string, OrchestrationV2PendingBackgroundTask>>(),
  );
  // Survives roster REPLACE levels, which rebuild every entry without the agent's mark.
  const awaitedBackgroundTasksByNativeThread = yield* Ref.make(new Map<string, Set<string>>());
  const userActionBackgroundTasksByNativeThread = yield* Ref.make(new Map<string, Set<string>>());
  // Wake eligibility is separate from the Waiting roster. It survives empty
  // background_tasks_changed levels (SDK: empty level can precede task_notification) and
  // is consumed when the first idle notification is buffered/offered so duplicates cannot
  // re-buffer.
  const wakeEligibleBackgroundTasksByNativeThread = yield* Ref.make(new Map<string, Set<string>>());
  const opaqueBackgroundTaskReplayTombstonesByNativeThread = yield* Ref.make(
    new Map<string, Set<string>>(),
  );
  const lastProviderThreadByNativeThread = yield* Ref.make(
    new Map<string, OrchestrationV2ProviderThread>(),
  );
  const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
  // The title T3 last applied to each native session, so a turn renames it only when the
  // thread title changed. A native `/rename` T3 never applied survives later turns.
  const appliedSessionTitles = new Map<string, string>();
  const goalCheckedTurns = new Set<string>();
  // Background subagents can finish after root settlement; retain their registry for wake evidence and hydration.
  const sessionSubagentsByTaskId = yield* Ref.make(new Map<string, ActiveClaudeSubagent>());
  const sessionSubagentTaskIdsByToolUseId = yield* Ref.make(new Map<string, string>());
  const subagentToolCalls = new Map<string, ActiveClaudeToolCall>();
  const pendingSubagentLaunchesByToolUseId = new Map<string, PendingClaudeSubagentLaunch>();
  const settledTurnByNativeThread = new Map<string, ActiveClaudeTurnContext>();
  const subagentStopOutcomes = new Map<
    string,
    Deferred.Deferred<ProviderAdapter.ProviderAdapterV2SubagentOutcome>
  >();
  // Claude reports a stopped workflow's members as failed; this is the only evidence it was Stop.
  // Buffered idle outcomes must not settle a resumed child again.
  const appliedSubagentOutcomes = new WeakSet<SDKMessage>();
  // Subagent frames can precede the task_started that registers their owner.
  const pendingSubagentFramesByToolUseId = yield* Ref.make(
    new Map<string, ReadonlyArray<SDKMessage>>(),
  );
  // A gateway's relative reset counts from the result's arrival, not its replay.
  const bufferedResultArrivals = new WeakMap<SDKMessage, DateTime.Utc>();
  const wakeBuffers = yield* Ref.make(
    new Map<string, { readonly messages: Array<SDKMessage>; readonly detail: string | null }>(),
  );
  // Wake results lack task ids and can follow queued prompts; retain reports for one user turn.
  // Keep report stamps atomic with turn changes.
  const wakeReportsByNativeThread = yield* Ref.make<{
    readonly userTurns: ReadonlyMap<string, number>;
    readonly reports: ReadonlyMap<
      string,
      ReadonlyMap<string, { readonly report: BackgroundWorkReport; readonly turn: number }>
    >;
  }>({ userTurns: new Map(), reports: new Map() });
  const backgroundedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // By launch: Claude Code stops these subagents' tasks when they end, even after a later move
  // to the background.
  const foregroundLaunchedSubagentTaskIds = new Set<string>();
  // Nested subagent completions notify their owner and never wake the root.
  const nestedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Empty roster levels can precede notifications; retain tasks for wake attribution.
  const lastKnownOpaqueTasks = yield* Ref.make(
    new Map<string, OrchestrationV2PendingBackgroundTask>(),
  );
  // Roster entries carry only Claude's task id; the timeline item is keyed by the tool call.
  const toolUseIdsByTaskId = yield* Ref.make(new Map<string, string>());
  const claudeMonitors = yield* Ref.make<{
    readonly calls: ReadonlySet<string>;
    readonly tasks: ReadonlyMap<
      string,
      { readonly toolUseId: string; readonly nativeThreadId: string }
    >;
  }>({ calls: new Set(), tasks: new Map() });
  // ScheduleWakeup reports no background task: its tool result is the only sign that Claude
  // will start a turn by itself, and Claude keeps one pending wakeup per session. It stays
  // out of pendingBackgroundTasksByNativeThread because a wakeup must not refuse a model or
  // mode change; replacing the process cancels it, and that clears this record too.
  const scheduleWakeupCalls = new Set<string>();
  const scheduledWakeupsByNativeThread = new Map<string, number>();
  // Native threads whose current turn Claude started by itself inside the early-fire margin.
  const possibleEarlyWakeNativeThreads = new Set<string>();
  // Turn starts a due or nearly due ScheduleWakeup may have caused.
  const possibleScheduledWakeStarts = new WeakSet<SDKMessage>();
  // A Monitor event wakes Claude with a bare turn and no task_notification frame, so the
  // only evidence is a turn start while a Monitor runs that no ScheduleWakeup explains.
  const monitorEventWakeStarts = new WeakSet<SDKMessage>();
  // `end` is the offered wake's last frame once known: its result, or the last frame a user turn absorbed.
  // A retired latch belongs to a cancelled wake that has not ended; its root frames are dropped until it does.
  // Claude may never open an "unopened" one, so a later task's notification releases it instead.
  const requestedContinuations = yield* Ref.make(
    new Map<
      string,
      {
        readonly token: symbol;
        readonly end: SDKMessage | undefined;
        readonly retired: "unopened" | "opened" | null;
        // Offered as Monitor progress, which starts no delegated follow-up.
        readonly monitorEvent: boolean;
      }
    >(),
  );
  const absorbedWakes = yield* Ref.make(new Set<string>());
  const heldProposedPlansByToolUseId = new Map<string, string>();
  // /clear moves a live process to a new native session; persist that one so a reopen resumes it.
  const clearedNativeSessions = new Map<string, string>();
  const runtimeContext = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(runtimeContext);
  // Only a process's first API request is startup; a reused process is already connected.
  const requestedQueries = new WeakSet<ClaudeAgentSdkQuerySession>();
  return {
    sessionScope,
    session,
    readProgram,
    events,
    activeTurn,
    taskOutputTails,
    sdkMessageLock,
    workflowMemberStates,
    interruptedTurns,
    steeredTurns,
    queryContext,
    resultLedgerUsage,
    resultSources,
    resultsReportingNewContextWindow,
    openedNativeThreads,
    pdfBudgets,
    deliveredAppContext,
    latestPlanByKind,
    taskListsByNativeThread,
    providerRetries,
    pendingRuntimeRequests,
    mcpElicitationSessionGrants,
    lastTurnRouteByNativeThread,
    pendingBackgroundTasksByNativeThread,
    awaitedBackgroundTasksByNativeThread,
    userActionBackgroundTasksByNativeThread,
    wakeEligibleBackgroundTasksByNativeThread,
    opaqueBackgroundTaskReplayTombstonesByNativeThread,
    lastProviderThreadByNativeThread,
    goalsByNativeThread,
    appliedSessionTitles,
    goalCheckedTurns,
    sessionSubagentsByTaskId,
    sessionSubagentTaskIdsByToolUseId,
    subagentToolCalls,
    pendingSubagentLaunchesByToolUseId,
    settledTurnByNativeThread,
    subagentStopOutcomes,
    appliedSubagentOutcomes,
    pendingSubagentFramesByToolUseId,
    bufferedResultArrivals,
    wakeBuffers,
    wakeReportsByNativeThread,
    backgroundedSubagentTaskIds,
    foregroundLaunchedSubagentTaskIds,
    nestedSubagentTaskIds,
    lastKnownOpaqueTasks,
    toolUseIdsByTaskId,
    claudeMonitors,
    scheduleWakeupCalls,
    scheduledWakeupsByNativeThread,
    possibleEarlyWakeNativeThreads,
    possibleScheduledWakeStarts,
    monitorEventWakeStarts,
    requestedContinuations,
    absorbedWakes,
    heldProposedPlansByToolUseId,
    clearedNativeSessions,
    runPromise,
    requestedQueries,
  };
}

type GeneratorResult<T> =
  T extends Generator<infer _Yield, infer Result, infer _Next> ? Result : never;

export interface ClaudeSessionContext {
  readonly adapter: GeneratorResult<ReturnType<typeof makeClaudeSessionAdapter>>;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly state: GeneratorResult<ReturnType<typeof makeClaudeSessionState>>;
  readonly cell: {
    // A worktree handoff changes the project settings even within one session.
    bypassCache: { cwd: string | null; availability: ClaudeBypassAvailability } | null;
    reportedStartupPhase: string | undefined;
    connectingTurn: ActiveClaudeTurnContext | undefined;
    // Held from a start's checks until its turn is attached, so two starts cannot both pass them.
    startingTurn: symbol | undefined;
    // A replay holds the message lock across transcript reads, which a query exit must not wait for.
    replaying: boolean;
  };
  readonly ops: ClaudeOps;
}

export function makeClaudeOps() {
  // Factories can close over later operations. Resolve them only when they are used.
  const registered: Partial<ClaudeOps> = {};
  const ops = new Proxy(registered, {
    get(target, name) {
      if (typeof name === "string" && !Object.hasOwn(target, name)) {
        throw new Error(`Claude session operation not registered: ${name}`);
      }
      return Reflect.get(target, name);
    },
  }) as ClaudeOps;
  const registerOps = (domain: Partial<ClaudeOps>) => {
    Object.assign(registered, domain);
  };
  return { ops, registerOps };
}

export function makeClaudeSessionEvents(ctx: ClaudeSessionContext) {
  const {
    pdfBudgets,
    appliedSessionTitles,
    deliveredAppContext,
    clearedNativeSessions,
    events,
    session,
    lastProviderThreadByNativeThread,
    activeTurn,
  } = ctx.state;

  // Overlays state the adapter owns per native session onto persisted provider metadata.
  const withAdapterNativeMetadata = (
    providerThread: OrchestrationV2ProviderThread,
    nativeThreadId: string,
  ): OrchestrationV2ProviderThread => {
    const budget = pdfBudgets.get(nativeThreadId);
    const hasAppliedTitle = appliedSessionTitles.has(nativeThreadId);
    const recordedTitle = providerThread.nativeMetadata?.title;
    const delivered = deliveredAppContext.get(nativeThreadId);
    if (
      budget === undefined &&
      !hasAppliedTitle &&
      recordedTitle === undefined &&
      delivered === undefined
    ) {
      return providerThread;
    }
    const { claudeDeliveredAppContext: _recorded, ...nativeMetadata } =
      providerThread.nativeMetadata ?? {};
    return {
      ...providerThread,
      nativeMetadata: {
        ...(delivered === undefined ? providerThread.nativeMetadata : nativeMetadata),
        ...(delivered === undefined || delivered.size === 0
          ? {}
          : { claudeDeliveredAppContext: Object.fromEntries(delivered) }),
        ...(budget === undefined
          ? {}
          : {
              claudeAttachmentBudget: {
                bytesUsed: budget.committed.bytes,
                pagesUsed: budget.committed.pages,
              },
            }),
        // A cleared title makes the next turn after a restart retry a rename that failed.
        ...(hasAppliedTitle
          ? { title: normalizeClaudeSessionTitle(appliedSessionTitles.get(nativeThreadId)) }
          : recordedTitle === undefined
            ? {}
            : { title: null }),
      },
    };
  };

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) => {
    if (event.type === "provider_thread.updated") {
      const nativeThreadId = event.providerThread.nativeThreadRef?.nativeId ?? "";
      event = {
        ...event,
        providerThread: withAdapterNativeMetadata(event.providerThread, nativeThreadId),
      };
      const nativeSessionId = clearedNativeSessions.get(nativeThreadId);
      if (nativeSessionId !== undefined) {
        event = {
          ...event,
          providerThread: {
            ...event.providerThread,
            nativeThreadRef: strongNativeRef(CLAUDE_PROVIDER, nativeSessionId),
            nativeConversationHeadRef: null,
          },
        };
      }
    }
    return Queue.offer(events, event).pipe(Effect.asVoid);
  };

  const reportStartupPhase = Effect.fn("ClaudeAdapterV2.reportStartupPhase")(function* (
    phase: string | undefined,
  ) {
    if (phase === ctx.cell.reportedStartupPhase) return;
    ctx.cell.reportedStartupPhase = phase;
    yield* emitProviderEvent({
      type: "provider_session.updated",
      driver: CLAUDE_PROVIDER,
      providerSession: {
        ...session,
        ...(phase === undefined ? {} : { startupPhase: phase }),
        updatedAt: yield* DateTime.now,
      },
    });
  });

  const persistAttachmentBudget = Effect.fnUntraced(function* (nativeThreadId: string) {
    const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
    if (providerThread === undefined) return;
    const active = yield* Ref.get(activeTurn);
    yield* emitProviderEvent({
      type: "provider_thread.updated",
      driver: CLAUDE_PROVIDER,
      providerThread: {
        ...providerThread,
        status: active?.nativeThreadId === nativeThreadId ? "active" : providerThread.status,
        updatedAt: yield* DateTime.now,
      },
    });
  });

  return {
    withAdapterNativeMetadata,
    emitProviderEvent,
    reportStartupPhase,
    persistAttachmentBudget,
  } satisfies Pick<
    ClaudeOps,
    | "withAdapterNativeMetadata"
    | "emitProviderEvent"
    | "reportStartupPhase"
    | "persistAttachmentBudget"
  >;
}

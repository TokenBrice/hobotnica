import type { planArtifacts } from "@hobotnica/provider-core/server/itemEnvelope";
import type { assistantMessageArtifacts } from "@hobotnica/provider-core/server/itemEnvelope";
import { makePendingRuntimeRequests } from "@hobotnica/provider-core/server/PendingRuntimeRequests";
import type { CodexTurnTokenUsageState } from "../../provider/CodexTurnTokenUsage.ts";
import type { CodexRateLimitSnapshot } from "../../provider/codexUsageLimits.ts";
import type {
  OrchestrationV2GoalCommand,
  OrchestrationV2ProviderGoal,
  ThreadId,
  OrchestrationV2ExecutionNode,
  ModelSelection,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProviderRequestKind,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeMode,
  ProviderSetupError,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import type * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type { CodexWebSearchItem, CodexDynamicToolItem } from "./codexItemProjection.ts";
import type { CodexErrorInfo } from "./codexTurnOutcome.ts";
import type {
  CodexAdapterV2Options,
  StoredCodexAdditionalContext,
  ActiveCodexTurnContext,
  CodexMcpStartupFailure,
  PendingCodexRootTurn,
  CodexSubagentThreadContext,
  PendingCodexSubagentTurnStarted,
  ActiveCodexProviderRetry,
  PendingCodexRuntimeRequest,
  TrackedRunningCommandItem,
  LateCommandRoute,
  DeferredCodexRootTerminal,
  CodexGoalHold,
  CodexCollabAgentToolCallItem,
  CodexSubAgentActivityItem,
  CodexRootTerminalEvent,
} from "./CodexAdapterV2.types.ts";
import type {
  CodexAppServerRetiredError,
  CodexAppServerUnresponsiveError,
} from "./CodexAdapterV2.failures.ts";
import { providerSession } from "./CodexAdapterV2.threads.ts";
import type { CodexAppServerClient } from "effect-codex-app-server/client";
import type { ProviderTextDeltaCoalescer } from "@hobotnica/provider-core/server/textDeltaCoalescer";

type ItemArtifacts<T extends OrchestrationV2TurnItem["type"]> = {
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: Extract<OrchestrationV2TurnItem, { readonly type: T }>;
};
type CodexImageTurn = {
  readonly running: Map<
    string,
    {
      readonly revisedPrompt: string | null;
      readonly transparentBackground: boolean | null;
    }
  >;
  readonly saved: Map<string, string>;
  pending: boolean;
  answer?: { readonly id: string; readonly text: string };
};
type CodexFinalizeInput = {
  readonly context: ActiveCodexTurnContext;
  readonly nativeTurnId: string;
  readonly status: OrchestrationV2ProviderTurn["status"];
  readonly completedAt: DateTime.Utc;
  readonly promptDropped?: true;
  readonly failureMessage?: string;
  readonly failureErrorInfo?: CodexErrorInfo;
  readonly continueRun?: boolean;
  readonly replayingChild?: true;
  readonly holdingPermit?: true;
  readonly stalledRetry?: {
    readonly state: ActiveCodexProviderRetry;
    readonly failure: NonNullable<ActiveCodexTurnContext["latestProviderFailure"]>;
  };
};

export interface CodexOps {
  readonly ensureInitialized: Effect.Effect<
    void,
    | ProviderAdapter.ProviderAdapterEventStreamError
    | ProviderSetupError
    | CodexErrors.CodexAppServerError
  >;
  readonly retireAppServer: (cause: unknown, clean?: boolean) => Effect.Effect<boolean>;
  readonly rejectIfRetired: Effect.Effect<void, CodexAppServerRetiredError>;
  readonly withAppServerDeadline: (
    method: string,
  ) => <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | CodexAppServerUnresponsiveError, R>;
  readonly readThreadConfig: (
    cwd: string | null | undefined,
  ) => Effect.Effect<
    CodexSchema.V2ConfigReadResponse__Config | undefined,
    CodexAppServerUnresponsiveError
  >;

  readonly registerRootTurn: (input: {
    readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
    readonly hasPrompt?: boolean;
    readonly nativeTurnId: string;
    readonly startedAt: DateTime.Utc;
    readonly waitForNativeStart?: boolean;
  }) => Effect.Effect<ActiveCodexTurnContext>;
  readonly findActiveTurnByNativeThreadId: (
    nativeThreadId: string,
  ) => Effect.Effect<ActiveCodexTurnContext | undefined>;
  readonly awaitRegisteredTurn: (
    lookup: Effect.Effect<ActiveCodexTurnContext | undefined>,
  ) => Effect.Effect<ActiveCodexTurnContext | undefined>;
  readonly bufferEarlyTurnEvent: (
    nativeThreadId: string,
    nativeTurnId: string,
    replay: () => Effect.Effect<void>,
  ) => Effect.Effect<boolean>;
  readonly awaitActiveTurn: (
    nativeTurnId: string,
  ) => Effect.Effect<ActiveCodexTurnContext | undefined>;
  readonly resolveItemEventContext: (
    nativeTurnId: string,
  ) => Effect.Effect<
    | { readonly context: ActiveCodexTurnContext; readonly settled: true }
    | { readonly context: ActiveCodexTurnContext; readonly settled: false }
    | undefined
  >;
  readonly resolveItemPosition: (
    context: ActiveCodexTurnContext,
    nativeItemId: string,
    startedAt?: DateTime.Utc | undefined,
  ) => Effect.Effect<{ readonly ordinal: number; readonly startedAt: DateTime.Utc }>;
  readonly resolveItemOrdinal: (
    context: ActiveCodexTurnContext,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly nextProviderTurnOrdinal: (
    providerThreadId: OrchestrationV2ProviderThread["id"],
    minimum: number,
  ) => Effect.Effect<number>;
  readonly reservePendingRootTurn: (
    threadId: string,
    pending: PendingCodexRootTurn,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly clearPendingRootTurn: (
    threadId: string,
    pending: PendingCodexRootTurn,
  ) => Effect.Effect<void>;
  readonly admitPendingRootTurn: (
    threadId: string,
    pending: PendingCodexRootTurn,
    turn: { readonly id: string; readonly startedAt?: number | null },
    waitForNativeStart?: boolean,
  ) => Effect.Effect<void>;

  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly withStartupPhase: (
    record: OrchestrationV2ProviderSession,
  ) => OrchestrationV2ProviderSession;
  readonly reportStartupPhase: () => Effect.Effect<void>;
  readonly reportingResume: <A, E, R>(
    threadId: ThreadId,
    resume: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly emitMcpStartupFailures: (context: ActiveCodexTurnContext) => Effect.Effect<void>;

  readonly applyThreadName: (threadId: string, name: string) => Effect.Effect<void>;
  readonly unsubscribeNativeThread: (
    threadId: string,
  ) => Effect.Effect<void, CodexErrors.CodexAppServerError | CodexAppServerUnresponsiveError>;
  readonly evictNativeThreadState: (nativeThreadId: string) => Effect.Effect<void>;
  readonly requestThreadResume: CodexOps["resumeNativeThread"];
  readonly resumeNativeThread: (
    threadId: string,
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, CodexErrors.CodexAppServerError>;
  readonly applyServiceTier: (
    threadId: string,
    modelSelection: ModelSelection | undefined,
  ) => Effect.Effect<void>;

  readonly restoreAdditionalContext: (threadId: string) => Effect.Effect<void>;
  readonly toCodexInput: (
    turnInput: Pick<
      ProviderAdapter.ProviderAdapterV2TurnInput | ProviderAdapter.ProviderAdapterV2SteerInput,
      "message"
    >,
  ) => Effect.Effect<
    CodexSchema.V2TurnStartParams__UserInput[],
    ProviderAdapter.ProviderAdapterProtocolError
  >;

  readonly usageStateForThread: (nativeThreadId: string) => CodexTurnTokenUsageState;
  readonly beginTurnTokenUsage: (context: ActiveCodexTurnContext) => void;
  readonly markSubagentUsage: (context: ActiveCodexTurnContext) => void;
  readonly reportedTurnModel: (nativeThreadId: string, nativeTurnId: string) => string | undefined;
  readonly completeProviderRetry: (
    context: ActiveCodexTurnContext,
    updatedAt: DateTime.Utc,
  ) => Effect.Effect<void>;
  readonly readUsageLimitReset: Effect.Effect<
    void,
    CodexErrors.CodexAppServerError | Cause.TimeoutError
  >;

  readonly trackRunningCommandItem: (
    nativeTurnId: string,
    item: TrackedRunningCommandItem,
  ) => Effect.Effect<void>;
  readonly clearRunningCommandItem: (
    nativeTurnId: string,
    nativeItemId: string,
  ) => Effect.Effect<boolean>;
  readonly trackRunningDynamicTool: (
    nativeTurnId: string,
    item: CodexDynamicToolItem,
  ) => Effect.Effect<void>;
  readonly clearRunningDynamicTool: (
    nativeTurnId: string,
    nativeItemId: string,
  ) => Effect.Effect<void>;
  readonly turnHasRetainedBackgroundWork: (nativeTurnId: string) => Effect.Effect<boolean>;
  readonly releaseSettledTurnIfIdle: (nativeTurnId: string) => Effect.Effect<void>;
  readonly terminalizeRunningCommandItems: (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    status: "failed" | "interrupted" | "cancelled",
    completedAt: DateTime.Utc,
    only?: ReadonlySet<string> | undefined,
  ) => Effect.Effect<void>;
  readonly terminateBackgroundTerminal: (
    nativeThreadId: string,
    processId: string,
  ) => Effect.Effect<
    void,
    | Schema.SchemaError
    | ProviderAdapter.ProviderAdapterProtocolError
    | CodexErrors.CodexAppServerError
    | Cause.TimeoutError
  >;
  readonly settleExitedCommandItems: (
    nativeThreadId: string,
    nativeTurnId: string,
  ) => Effect.Effect<void>;
  readonly terminalizeRunningDynamicTools: (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    status: "failed" | "interrupted" | "cancelled",
    completedAt: DateTime.Utc,
    includePersistent: boolean,
  ) => Effect.Effect<void>;
  readonly buildCommandExecutionArtifacts: (
    context: ActiveCodexTurnContext | LateCommandRoute,
    item: Extract<
      | CodexSchema.V2ItemStartedNotification__ThreadItem
      | CodexSchema.V2ItemCompletedNotification__ThreadItem,
      { type: "commandExecution" }
    >,
  ) => Effect.Effect<ItemArtifacts<"command_execution">>;

  readonly emitSubagentTaskUpdate: (input: {
    readonly subagent: CodexSubagentThreadContext;
    readonly status: OrchestrationV2Subagent["status"];
    readonly result?: string | null;
    readonly completedAt?: DateTime.Utc | null;
    readonly startedAt?: DateTime.Utc;
    readonly reopen?: boolean;
    readonly progress?: string;
  }) => Effect.Effect<void>;
  readonly reportSubagentProgress: (
    context: ActiveCodexTurnContext,
    progress: string | null,
  ) => Effect.Effect<void>;
  readonly rememberSubagentTurnStarted: (input: {
    readonly nativeThreadId: string;
    readonly nativeTurnId: string;
    readonly startedAt: DateTime.Utc;
  }) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly updateSubagentSelection: (
    nativeThreadId: string,
    value: string | null,
    effort?: string | null | undefined,
    tier?: string | null | undefined,
  ) => Effect.Effect<void>;
  readonly registerSubagentThreads: (input: {
    readonly context: ActiveCodexTurnContext;
    readonly item: CodexCollabAgentToolCallItem;
  }) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly registerSubagentActivity: (input: {
    readonly context?: ActiveCodexTurnContext;
    readonly item: CodexSubAgentActivityItem;
  }) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly updateSubagentStates: (input: {
    readonly item: CodexCollabAgentToolCallItem;
  }) => Effect.Effect<void>;
  readonly emitSubagentUserMessage: (
    context: ActiveCodexTurnContext,
    item: Extract<CodexSchema.V2ItemCompletedNotification__ThreadItem, { type: "userMessage" }>,
    nativeStartedAt?: DateTime.Utc,
  ) => Effect.Effect<boolean>;

  readonly buildAgentMessageArtifacts: (
    context: ActiveCodexTurnContext,
    item: { readonly id: string; readonly text: string },
    completed: boolean,
  ) => Effect.Effect<ReturnType<typeof assistantMessageArtifacts>>;
  readonly reasoningDeltas: ProviderTextDeltaCoalescer;
  readonly appendReasoning: (
    payload: { turnId: string; itemId: string; delta: string },
    stream: "summary" | "content",
    index: number,
  ) => Effect.Effect<void>;
  readonly completeReasoning: (
    turnId: string,
    item: { id: string; summary?: ReadonlyArray<string>; content?: ReadonlyArray<string> },
  ) => Effect.Effect<void>;
  readonly agentMessageDeltas: ProviderTextDeltaCoalescer;

  readonly imageTurn: (nativeTurnId: string) => CodexImageTurn;
  readonly emitImageWorkState: (
    context: ActiveCodexTurnContext,
    pending: boolean,
  ) => Effect.Effect<void>;
  readonly clearImageWork: (context: ActiveCodexTurnContext) => Effect.Effect<void>;
  readonly emitImageGenerationItem: (
    context: ActiveCodexTurnContext,
    item: Extract<CodexSchema.V2ItemCompletedNotification__ThreadItem, { type: "imageGeneration" }>,
    completed: boolean,
  ) => Effect.Effect<void>;
  readonly projectGeneratedImages: (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
  ) => Effect.Effect<void>;

  readonly captureMcpApp: (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
    item: Extract<CodexDynamicToolItem, { type: "mcpToolCall" }>,
    resourceUri: string,
  ) => Effect.Effect<void>;
  readonly terminalizeMcpAppCaptures: (
    context: ActiveCodexTurnContext,
    nativeTurnId: string,
  ) => Effect.Effect<void>;
  readonly buildFileChangeArtifacts: (
    context: ActiveCodexTurnContext,
    item: Extract<CodexSchema.V2ItemCompletedNotification__ThreadItem, { type: "fileChange" }>,
  ) => Effect.Effect<ItemArtifacts<"file_change"> | null>;
  readonly buildWebSearchArtifacts: (input: {
    readonly context: ActiveCodexTurnContext;
    readonly item: CodexWebSearchItem;
    readonly status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
    readonly updatedAt?: DateTime.Utc;
  }) => Effect.Effect<ItemArtifacts<"web_search">>;
  readonly buildDynamicToolArtifacts: (
    context: ActiveCodexTurnContext,
    item: CodexDynamicToolItem,
  ) => Effect.Effect<ItemArtifacts<"dynamic_tool">>;
  readonly emitCompactionItem: (
    context: ActiveCodexTurnContext,
    nativeItemId: string,
    status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
    updatedAt: DateTime.Utc,
  ) => Effect.Effect<void>;

  readonly planDeltas: ProviderTextDeltaCoalescer;
  readonly buildPlanArtifacts: (input: {
    readonly context: ActiveCodexTurnContext;
    readonly nativeItemId: string;
    readonly completed: boolean;
    readonly content: Parameters<typeof planArtifacts>[0]["content"];
  }) => Effect.Effect<ReturnType<typeof planArtifacts>, IdAllocator.IdAllocatorV2AllocationError>;

  readonly endSessionApprovalsOnModeChange: (context: ActiveCodexTurnContext) => void;
  readonly buildUserInputRequestArtifacts: (input: {
    readonly context: ActiveCodexTurnContext;
    readonly nativeItemId: string;
    readonly nativeRequestId: string;
    readonly questions: ReadonlyArray<CodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion>;
    readonly responseMode?: "message";
  }) => Effect.Effect<
    ItemArtifacts<"user_input_request"> & {
      readonly request: OrchestrationV2RuntimeRequest;
      readonly nativeQuestionIds: Map<string, string>;
    },
    ProviderAdapter.ProviderAdapterProtocolError | IdAllocator.IdAllocatorV2AllocationError
  >;
  readonly onCommandApproval: (
    payload: CodexSchema.CommandExecutionRequestApprovalParams,
  ) => Effect.Effect<{ decision: "accept" | "acceptForSession" | "decline" | "cancel" }>;
  readonly onFileChangeApproval: (
    payload: CodexSchema.FileChangeRequestApprovalParams,
  ) => Effect.Effect<{ decision: "accept" | "acceptForSession" | "decline" | "cancel" }>;
  readonly onPermissionsApproval: (
    payload: CodexSchema.PermissionsRequestApprovalParams,
  ) => Effect.Effect<CodexSchema.PermissionsRequestApprovalResponse>;
  readonly onMcpElicitation: (
    payload: CodexSchema.McpServerElicitationRequestParams,
  ) => Effect.Effect<CodexSchema.McpServerElicitationRequestResponse>;
  readonly onLegacyCommandApproval: (
    payload: CodexSchema.ExecCommandApprovalParams,
  ) => Effect.Effect<{ decision: CodexSchema.ExecCommandApprovalResponse__ReviewDecision }>;
  readonly onLegacyPatchApproval: (
    payload: CodexSchema.ApplyPatchApprovalParams,
  ) => Effect.Effect<{ decision: CodexSchema.ExecCommandApprovalResponse__ReviewDecision }>;
  readonly onUserInputRequest: (payload: CodexSchema.ToolRequestUserInputParams) => Effect.Effect<{
    answers: {
      readonly [x: string]: CodexSchema.ToolRequestUserInputResponse__ToolRequestUserInputAnswer;
    };
  }>;
  readonly respondToRuntimeRequest: (
    requestInput: ProviderAdapter.ProviderAdapterV2RuntimeRequestResponseInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterRuntimeRequestResponseError>;

  readonly latestRunTurnId: (providerTurnId: ProviderTurnId) => ProviderTurnId;
  readonly emitGoalUpdate: (nativeThreadId: string) => Effect.Effect<void>;
  readonly rememberRootProviderThread: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void>;
  readonly releaseGoalUpdates: (nativeThreadId: string) => Effect.Effect<void>;
  readonly emitRootTerminal: (
    context: ActiveCodexTurnContext,
    event: CodexRootTerminalEvent,
  ) => Effect.Effect<void>;
  readonly emitOrDeferRootTerminal: (input: {
    readonly context: ActiveCodexTurnContext;
    readonly nativeTurnId: string;
    readonly status: OrchestrationV2ProviderTurn["status"];
    readonly completedAt: DateTime.Utc;
    readonly promptDropped?: true;
    readonly failureMessage?: string;
    readonly failureErrorInfo?: CodexErrorInfo;
    readonly providerRetry?: ActiveCodexProviderRetry;
    readonly goalHoldTurn?: OrchestrationV2ProviderTurn;
  }) => Effect.Effect<void>;
  readonly settleGoalHold: (
    hold: CodexGoalHold,
    status: "completed" | "interrupted",
  ) => Effect.Effect<void>;
  readonly releaseGoalHold: (
    nativeThreadId: string,
    expected?: CodexRootTerminalEvent | undefined,
  ) => Effect.Effect<void>;
  readonly flushReadyRootTerminals: () => Effect.Effect<void>;

  readonly finalizeCodexTurn: (input: CodexFinalizeInput) => Effect.Effect<boolean>;
  readonly failStalledProviderRetry: (
    context: ActiveCodexTurnContext,
    state: ActiveCodexProviderRetry,
    errorInfo: CodexSchema.ServerNotification__CodexErrorInfo | null | undefined,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly retryCapacityFailure: (
    terminal: CodexFinalizeInput,
    holdingPermit?: boolean,
  ) => Effect.Effect<boolean>;

  readonly heldGoalTurn: (
    providerThread: OrchestrationV2ProviderThread,
    providerTurnId: ProviderTurnId,
  ) => { nativeThreadId: string; hold: CodexGoalHold } | undefined;
  readonly resolveGoalStopTarget: (
    turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) => Effect.Effect<{
    turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput;
    goalTurns: ReadonlyArray<ActiveCodexTurnContext>;
  }>;
  readonly activateGoal: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    threadId: string,
    codexInput: Effect.Effect<
      CodexSchema.V2TurnStartParams__UserInput[],
      ProviderAdapter.ProviderAdapterProtocolError
    >,
  ) => Effect.Effect<
    void,
    | Schema.SchemaError
    | ProviderAdapter.ProviderAdapterProtocolError
    | CodexErrors.CodexAppServerError
    | CodexAppServerUnresponsiveError
  >;
  readonly runGoalCommand: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    command: OrchestrationV2GoalCommand,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterTurnStartError>;

  readonly startNativeTurn: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    codexInput: readonly CodexSchema.V2TurnStartParams__UserInput[],
  ) => Effect.Effect<
    void,
    | Schema.SchemaError
    | ProviderAdapter.ProviderAdapterProtocolError
    | CodexErrors.CodexAppServerError
    | CodexAppServerUnresponsiveError
  >;
  readonly interruptTurn: (
    requestedInput: ProviderAdapter.ProviderAdapterV2InterruptInput,
  ) => Effect.Effect<
    void,
    | ProviderAdapter.ProviderAdapterInterruptError
    | ProviderAdapter.ProviderAdapterInterruptTimeoutError
  >;

  readonly onAgentMessageDelta: (
    payload: CodexSchema.V2AgentMessageDeltaNotification,
  ) => Effect.Effect<void>;
  readonly onCommandOutputDelta: (
    payload: CodexSchema.V2CommandExecutionOutputDeltaNotification,
  ) => Effect.Effect<void>;
  readonly onReasoningSummaryDelta: (
    payload: CodexSchema.V2ReasoningSummaryTextDeltaNotification,
  ) => Effect.Effect<void>;
  readonly onReasoningTextDelta: (
    payload: CodexSchema.V2ReasoningTextDeltaNotification,
  ) => Effect.Effect<void>;
  readonly onPlanDelta: (payload: CodexSchema.V2PlanDeltaNotification) => Effect.Effect<void>;
  readonly onPlanUpdated: (
    payload: CodexSchema.V2TurnPlanUpdatedNotification,
  ) => Effect.Effect<void>;
  readonly onRateLimitsUpdated: (
    payload: CodexSchema.V2AccountRateLimitsUpdatedNotification,
  ) => Effect.Effect<void>;
  readonly onTokenUsageUpdated: (
    payload: CodexSchema.V2ThreadTokenUsageUpdatedNotification,
  ) => Effect.Effect<void>;
  readonly onThreadSettingsUpdated: (
    payload: CodexSchema.V2ThreadSettingsUpdatedNotification,
  ) => Effect.Effect<void>;
  readonly onModelRerouted: (
    payload: CodexSchema.V2ModelReroutedNotification,
  ) => Effect.Effect<void>;
  readonly onMcpStartupStatusUpdated: (
    payload: CodexSchema.V2McpServerStatusUpdatedNotification,
  ) => Effect.Effect<void>;
  readonly onHookCompleted: (
    payload: CodexSchema.V2HookCompletedNotification,
  ) => Effect.Effect<void>;
  readonly onTurnStarted: (payload: CodexSchema.V2TurnStartedNotification) => Effect.Effect<void>;
  readonly onGoalUpdated: (
    payload: CodexSchema.V2ThreadGoalUpdatedNotification,
  ) => Effect.Effect<void>;
  readonly onGoalCleared: (
    payload: CodexSchema.V2ThreadGoalClearedNotification,
  ) => Effect.Effect<void>;
  readonly onError: (payload: CodexSchema.V2ErrorNotification) => Effect.Effect<void>;
  readonly onThreadClosed: (payload: CodexSchema.V2ThreadClosedNotification) => Effect.Effect<void>;
  readonly onItemStarted: (payload: CodexSchema.V2ItemStartedNotification) => Effect.Effect<void>;
  readonly onItemCompleted: (
    payload: CodexSchema.V2ItemCompletedNotification,
  ) => Effect.Effect<void>;
  readonly onTurnCompleted: (
    payload: CodexSchema.V2TurnCompletedNotification,
  ) => Effect.Effect<void>;
}

export function makeCodexOps() {
  // Factories can close over later operations. Resolve them only when they are used.
  const registered: Partial<CodexOps> = {};
  const ops = new Proxy(registered, {
    get(target, name) {
      if (typeof name === "string" && !Object.hasOwn(target, name)) {
        throw new Error(`Codex session operation not registered: ${String(name)}`);
      }
      return Reflect.get(target, name);
    },
  }) as CodexOps;
  const registerOps = (domain: Partial<CodexOps>) => {
    Object.assign(registered, domain);
  };
  return { ops, registerOps };
}

interface CodexSessionAdapter {
  readonly adapterOptions: CodexAdapterV2Options;
  readonly client: CodexAppServerClient["Service"];
  readonly codexZone: DateTime.TimeZone;
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly readMcpSession: (
    threadId: ThreadId | null,
  ) => ReturnType<McpProviderSessions.McpProviderSessions["Service"]["read"]>;
  readonly scope: Scope.Scope;
}

interface CodexSessionCell {
  // Buffered events drain before the session manager drops the runtime. Refuse work meanwhile.
  retired: boolean;
  compactionKeepsAdditionalContext: boolean;
  supportsCompactionThreshold: boolean;
  echoesSteerClientId: boolean;
  reportedStartupPhase: { readonly phase: string; readonly threadId: ThreadId } | undefined;
}

export type CodexStartupContext = Effect.Success<ReturnType<typeof makeCodexStartupContext>>;

export function makeCodexStartupContext(
  adapter: CodexSessionAdapter,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const cell: CodexSessionCell = {
    retired: false,
    compactionKeepsAdditionalContext: false,
    supportsCompactionThreshold: false,
    echoesSteerClientId: false,
    reportedStartupPhase: undefined,
  };
  return Effect.gen(function* () {
    const additionalContextByThread = yield* Ref.make(
      new Map<string, StoredCodexAdditionalContext>(),
    );
    const threadsAwaitingContextRestore = yield* Ref.make(new Set<string>());
    const events = yield* Queue.unbounded<
      ProviderAdapter.ProviderAdapterV2Event,
      ProviderAdapter.ProviderAdapterEventStreamError | Cause.Done
    >();
    const initialized = yield* Ref.make(false);
    // After a timeout the session is retiring; waiters must not re-send to the hung app-server.
    const initializeTimeout = yield* Ref.make<
      ProviderAdapter.ProviderAdapterEventStreamError | undefined
    >(undefined);
    // Codex rejects a second initialize on the shared app-server.
    const initializePermit = yield* Semaphore.make(1);
    return {
      adapter,
      input,
      cell,
      state: {
        additionalContextByThread,
        threadsAwaitingContextRestore,
        events,
        initialized,
        initializeTimeout,
        initializePermit,
      },
    };
  });
}

interface PendingMcpAppCapture {
  readonly item: Extract<CodexDynamicToolItem, { readonly type: "mcpToolCall" }>;
  readonly fiber: Fiber.Fiber<void>;
}

export function makeCodexSessionState(ctx: CodexStartupContext) {
  const {
    adapter: { adapterOptions },
    input,
  } = ctx;
  return Effect.gen(function* () {
    const now = yield* DateTime.now;
    const cwd = input.runtimePolicy.cwd ?? (yield* HostProcess.WorkingDirectory);
    const session = providerSession({
      providerSessionId: input.providerSessionId,
      providerInstanceId: adapterOptions.instanceId,
      cwd,
      model: input.modelSelection.model,
      now,
    });
    const rateLimitSnapshot = yield* Ref.make<CodexRateLimitSnapshot | undefined>(undefined);
    const limitedTurnItems = yield* Ref.make(
      new Map<ProviderThreadId, Extract<OrchestrationV2TurnItem, { type: "error" }>>(),
    );
    const activeTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
    // Codex reports MCP startup on thread start, usually before the turn context exists.
    const mcpStartupFailures = new Map<string, Map<string, CodexMcpStartupFailure>>();
    // By server name: the shared app-server signs a server in for every thread at once.
    const turnTokenUsageByThread = new Map<string, CodexTurnTokenUsageState>();
    const pendingRootTurns = yield* Ref.make(new Map<string, PendingCodexRootTurn>());
    const turnWaiters = yield* Ref.make(new Map<string, Deferred.Deferred<void, never>>());
    const subagentThreads = yield* Ref.make(new Map<string, CodexSubagentThreadContext>());
    const subagentSelections = new Map<string, Omit<ModelSelection, "instanceId">>();
    // A reroute names one turn; until new settings arrive, the thread's model is unknown.
    const reroutedTurnModels = new Map<string, string>();
    const reroutedThreads = new Set<string>();
    const pendingSubagentTurns = yield* Ref.make(
      new Map<string, ReadonlyArray<PendingCodexSubagentTurnStarted>>(),
    );
    const nextProviderTurnOrdinals = yield* Ref.make(new Map<string, number>());
    const providerRetries = yield* Ref.make(new Map<ProviderTurnId, ActiveCodexProviderRetry>());
    const planIds = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());
    const pendingRuntimeRequests = yield* makePendingRuntimeRequests<PendingCodexRuntimeRequest>();
    /** Completed by thread/closed after this connection unsubscribes from the native thread. */
    const threadClosings = new Map<string, Deferred.Deferred<void>>();
    /** Codex acceptForSession covers only the exact command or patch, not future commands. */
    const sessionApprovals = new Map<
      string,
      { readonly runtimeMode: RuntimeMode; readonly kinds: Set<ProviderRequestKind> }
    >();
    // `codex resume` and the Codex app list the native name. A failed rename, including on a
    // Codex without thread/name/set, is forgotten so the next turn sends it again.
    const appliedThreadNames = new Map<string, string>();
    const deferredThreadNames = new Map<string, string>();
    /** Retain settled contexts while background commands run so late item events still project. */
    const settledTurns = yield* Ref.make(new Map<string, ActiveCodexTurnContext>());
    const runningCommandItemsByTurn = yield* Ref.make(
      new Map<string, Map<string, TrackedRunningCommandItem>>(),
    );
    const runningDynamicToolsByTurn = yield* Ref.make(
      new Map<string, Map<string, CodexDynamicToolItem>>(),
    );
    const interruptingNativeTurns = yield* Ref.make(new Set<string>());
    // Commands settled as cancelled, by turn, while their item/completed may still arrive.
    const unknownOutcomeCommandItemsByTurn = new Map<string, Map<string, LateCommandRoute>>();
    const terminalizedNonCompletedNativeTurns = yield* Ref.make(new Set<string>());
    // Keep the stream open until descendants settle to avoid stranding child projections.
    const deferredRootTerminals = yield* Ref.make(new Map<string, DeferredCodexRootTerminal>());
    const offeredContinuationItemsByTurn = yield* Ref.make(new Map<string, Set<string>>());
    const finalAnswerItemIdsByTurn = yield* Ref.make(new Map<string, Set<string>>());
    const completedFinalAnswerTextsByTurn = yield* Ref.make(new Map<string, Set<string>>());
    const imageTurns = new Map<string, CodexImageTurn>();
    // Serialize native completion and interrupt timeout so only one publishes terminal events.
    const turnTerminalizationPermit = yield* Semaphore.make(1);
    const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
    const rootProviderThreads = new Map<string, OrchestrationV2ProviderThread>();
    const goalHolds = new Map<string, CodexGoalHold>();
    const continuedRuns = new Map<ProviderTurnId, Array<ActiveCodexTurnContext>>();
    const capacityContinuations = new Map<
      string,
      { readonly context: ActiveCodexTurnContext; readonly retry: ActiveCodexProviderRetry }
    >();
    const goalActivations = new Map<string, { stopped: boolean }>();
    // Held runs must not complete while Stop resolves its target.
    const goalStops = new Map<string, number>();
    // Goals paused because a delegated task will wake the thread; the next ordinary turn resumes them.
    const goalsPausedForWake = new Set<string>();
    // Every Codex thread shares this session, so a phase names the one thread it describes.
    // Once a turn opens Codex may answer without its servers, so only a thread still
    // starting counts its MCP servers.
    const appThreadByNativeThread = new Map<string, ThreadId>();
    const startingMcpServers = new Map<string, Set<string>>();
    const resumingThreads = new Set<ThreadId>();
    // Setting a goal passes through cleared and paused states; publish only the result.
    const goalUpdatesHeld = new Set<string>();
    const pendingMcpAppCaptures = yield* Ref.make(
      new Map<string, ReadonlyMap<string, PendingMcpAppCapture>>(),
    );
    // Coalesce token bursts to avoid a database write per token.
    const reasoningParts = new Map<
      string,
      { turnId: string; nativeItemId: string; stream: "summary" | "content"; index: number }
    >();
    return {
      ...ctx.state,
      session,
      rateLimitSnapshot,
      limitedTurnItems,
      activeTurns,
      mcpStartupFailures,
      turnTokenUsageByThread,
      pendingRootTurns,
      turnWaiters,
      subagentThreads,
      subagentSelections,
      reroutedTurnModels,
      reroutedThreads,
      pendingSubagentTurns,
      nextProviderTurnOrdinals,
      providerRetries,
      planIds,
      pendingRuntimeRequests,
      threadClosings,
      loadedBackgroundCompaction: new Map<string, boolean | "unloaded">(),
      sessionApprovals,
      appliedThreadNames,
      deferredThreadNames,
      settledTurns,
      runningCommandItemsByTurn,
      runningDynamicToolsByTurn,
      interruptingNativeTurns,
      unknownOutcomeCommandItemsByTurn,
      terminalizedNonCompletedNativeTurns,
      deferredRootTerminals,
      offeredContinuationItemsByTurn,
      finalAnswerItemIdsByTurn,
      completedFinalAnswerTextsByTurn,
      imageTurns,
      turnTerminalizationPermit,
      goalsByNativeThread,
      rootProviderThreads,
      goalHolds,
      continuedRuns,
      capacityContinuations,
      goalActivations,
      goalStops,
      goalsPausedForWake,
      appThreadByNativeThread,
      startingMcpServers,
      resumingThreads,
      goalUpdatesHeld,
      pendingMcpAppCaptures,
      reasoningParts,
    };
  });
}

export interface CodexSessionContext extends CodexStartupContext {
  readonly state: Effect.Success<ReturnType<typeof makeCodexSessionState>>;
  readonly ops: CodexOps;
}

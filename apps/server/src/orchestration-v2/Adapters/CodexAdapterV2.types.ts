import type { ProviderItemPlacement } from "@hobotnica/provider-core/server/itemEnvelope";
import type { ManagedServerProvider } from "@hobotnica/provider-core/server/snapshot";
import type { CodexEffectiveRuntime } from "../../provider/CodexManagedRuntime.ts";
import type {
  CodexSettings,
  ModelSelection,
  ProviderSetupError,
  ServerProviderCompatibilityAdvisory,
  ServerProviderModel,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProviderUserInputAnswers,
  ProviderApprovalDecision,
  ProviderRequestKind,
  ProviderTurnId,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";
import type * as Digest from "effect/crypto/Digest";
import type * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import type * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type { ServerConfig } from "../../config.ts";
import type * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type { CodexAppServerClientFactoryShape } from "./codexAppServer.ts";
import type { CodexFileChangeKinds, CodexWebSearchItem } from "./codexItemProjection.ts";
import type { CodexErrorInfo } from "./codexTurnOutcome.ts";

export type CodexTurnStartParams = typeof CodexClient.V2TurnStartParams.Type;

export type StoredCodexAdditionalContext = Readonly<
  Record<
    string,
    {
      readonly kind: "application" | "untrusted";
      readonly value: string;
      readonly updatedAt?: string;
    }
  >
>;

export interface CodexMcpStartupFailure {
  readonly message: string;
}

export type CodexSteerUpdate = Extract<
  ProviderAdapter.ProviderAdapterV2Event,
  { readonly type: "steer.updated" }
>;

export interface ActiveCodexTurnContext {
  // Stop can drop an acknowledged steer before Codex records its user message.
  pendingSteers?: Map<string, CodexSteerUpdate>;
  promptPending?: boolean;
  hookStopReason?: string;
  appliedServiceTier?: string;
  capacityRetryAttempt?: number;
  capacityRetryPending?: Deferred.Deferred<ActiveCodexTurnContext | undefined>;
  closedCommandItemIds?: ReadonlySet<string>;
  recoveredProviderRetries?: number;
  mcpElicitationSequence?: number;
  latestProviderFailure?: {
    readonly nativeMessage: string;
    readonly nativeCode: string | null;
    readonly errorInfo?: CodexErrorInfo | null;
    readonly failure: OrchestrationV2ProviderFailure;
  };
  readonly nativeStartReady?: Deferred.Deferred<void>;
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly projectionAppThread: OrchestrationV2AppThread;
  readonly projectionThreadId: ThreadId;
  readonly projectionRunId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
  readonly nativeTurnId: string;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly providerTurnOrdinal: number;
  readonly providerNodeId: OrchestrationV2ExecutionNode["id"];
  readonly providerNodeStartedAt: DateTime.Utc | null;
  readonly itemParentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly subagent: CodexSubagentThreadContext | null;
  readonly startedAt: DateTime.Utc;
  readonly runningCompactionItemIds: Set<string>;
  readonly runningWebSearchItems: Map<string, CodexWebSearchItem>;
  // Modern approval requests omit paths; keep the kinds without retaining patch bodies.
  readonly fileChangeKindsByItem: Map<string, CodexFileChangeKinds>;
  readonly messagePhases: Map<string, "commentary" | "partial_answer" | "final_answer">;
  readonly asyncMessageIds: Set<string>;
  readonly itemPositions: Map<
    string,
    { readonly ordinal: number; readonly startedAt: DateTime.Utc }
  >;
}

export interface ActiveCodexProviderRetry {
  readonly context?: ActiveCodexTurnContext;
  readonly nativeMessage: string;
  readonly nativeCode: string | null;
  readonly nativeDetails?: string;
  readonly errorInfo?: CodexErrorInfo | null;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
  readonly id: TurnItemId | undefined;
  expiryWatch?: Fiber.Fiber<void, ProviderAdapter.ProviderAdapterProtocolError>;
}

export interface LateCommandRoute {
  readonly nativeThreadId: string;
  readonly placement: ProviderItemPlacement & {
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
  };
  readonly root: boolean;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
}

export interface TrackedRunningCommandItem {
  readonly id: string;
  readonly command: string;
  readonly aggregatedOutput?: string;
  readonly processId?: string;
}

export type CodexRootTerminalEvent = Extract<
  ProviderAdapter.ProviderAdapterV2Event,
  { readonly type: "turn.terminal" }
>;

export interface CodexGoalHold {
  readonly context: ActiveCodexTurnContext;
  readonly event: Extract<CodexRootTerminalEvent, { readonly failure: null }>;
  readonly completedTurn: OrchestrationV2ProviderTurn;
  readonly next: Deferred.Deferred<ActiveCodexTurnContext | undefined>;
}

export interface DeferredCodexRootTerminal {
  readonly context: ActiveCodexTurnContext;
  readonly event: CodexRootTerminalEvent;
}

export interface CodexSubagentThreadContext {
  parentContext: ActiveCodexTurnContext;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly childThread: OrchestrationV2AppThread;
  readonly subagentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  readonly nativeTurnIds: Set<string>;
  startedAt: DateTime.Utc;
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  task: OrchestrationV2Subagent;
}

export interface PendingCodexEarlyTurnEvent {
  readonly nativeTurnId: string;
  readonly replay: () => Effect.Effect<void>;
}

export interface PendingCodexRootTurnTerminal {
  readonly nativeTurnId: string;
  readonly status: OrchestrationV2ProviderTurn["status"];
  readonly completedAt: DateTime.Utc;
  readonly promptDroppedCandidate: boolean;
  readonly failureMessage?: string;
  readonly failureErrorInfo?: CodexErrorInfo;
}

export interface PendingCodexSubagentTurnStarted {
  readonly earlyEvents?: Array<PendingCodexEarlyTurnEvent>;
  readonly terminal?: {
    readonly status: OrchestrationV2ProviderTurn["status"];
    readonly completedAt: DateTime.Utc;
    readonly failureMessage?: string;
    readonly failureErrorInfo?: CodexErrorInfo;
  };
  readonly nativeTurnId: string;
  readonly startedAt: DateTime.Utc;
}

export type PendingCodexRuntimeRequest = {
  readonly written: Deferred.Deferred<void, CodexErrors.CodexAppServerError>;
} & (
  | {
      readonly type: "approval";
      readonly requestKind: ProviderRequestKind;
      readonly decision: Deferred.Deferred<ProviderApprovalDecision, never>;
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers, never>;
    }
);

export interface PendingCodexRootTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly hasPrompt?: boolean;
  readonly admitted: Deferred.Deferred<ActiveCodexTurnContext | undefined>;
  readonly earlyEvents?: Array<PendingCodexEarlyTurnEvent>;
  requestRuntimeRestart?: boolean;
  stop?: Fiber.Fiber<void, ProviderAdapter.ProviderAdapterV2Error>;
}

export type CodexCollabAgentToolCallItem = Extract<
  CodexSchema.V2ItemCompletedNotification__ThreadItem,
  { readonly type: "collabAgentToolCall" }
>;

export type CodexSubAgentActivityItem = Extract<
  | CodexSchema.V2ItemStartedNotification__ThreadItem
  | CodexSchema.V2ItemCompletedNotification__ThreadItem,
  { readonly type: "subAgentActivity" }
>;

export interface CodexAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly clientFactory: CodexAppServerClientFactoryShape;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  /** The provider's published models, read per turn for catalog defaults. */
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly backgroundCompaction?: Effect.Effect<boolean>;
  readonly resolveRuntime?: Effect.Effect<CodexEffectiveRuntime, ProviderSetupError, Scope.Scope>;
  readonly compatibility?: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
  readonly digest: Digest.Digest["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly endEventsOnCleanExit?: boolean;
  readonly serverConfig: Pick<ServerConfig["Service"], "attachmentsDir">;
  /** Omitting this leaves late completions projection-only. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

// Parameterized because the deadline error lives in CodexAdapterV2.failures.ts, which imports this file.
export interface CodexThreadOps<DeadlineError> {
  readonly withAppServerDeadline: (
    method: string,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | DeadlineError, R>;
  readonly applyThreadName: (threadId: string, name: string) => Effect.Effect<void>;
  readonly unsubscribeNativeThread: (
    threadId: string,
  ) => Effect.Effect<void, CodexErrors.CodexAppServerError | DeadlineError>;
  readonly requestThreadResume: CodexThreadOps<DeadlineError>["resumeNativeThread"];
  readonly resumeNativeThread: (
    threadId: string,
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, CodexErrors.CodexAppServerError>;
  readonly applyServiceTier: (
    threadId: string,
    modelSelection: ModelSelection | undefined,
  ) => Effect.Effect<void>;
}

/** The part of the session context that thread operations use. */
export interface CodexThreadsContext<DeadlineError> {
  readonly adapter: {
    readonly adapterOptions: CodexAdapterV2Options;
    readonly client: CodexClient.CodexAppServerClient["Service"];
    readonly scope: Scope.Scope;
  };
  readonly state: {
    readonly activeTurns: Ref.Ref<Map<string, ActiveCodexTurnContext>>;
    readonly appliedThreadNames: Map<string, string>;
    readonly deferredThreadNames: Map<string, string>;
    readonly loadedBackgroundCompaction: Map<string, boolean | "unloaded">;
    readonly threadClosings: Map<string, Deferred.Deferred<void>>;
  };
  readonly ops: Pick<CodexThreadOps<DeadlineError>, "withAppServerDeadline">;
}

import type { ClaudeLedgerUsage, ClaudeModelLedger } from "../../provider/ClaudeTurnTokenUsage.ts";
import type {
  PermissionMode,
  Settings as ClaudeSdkSettings,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ClaudeSettings,
  MessageId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderFailure,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Subagent,
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderInstanceId,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  ThreadId,
} from "@hobotnica/contracts";
import type * as Cause from "effect/Cause";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import type * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as Ref from "effect/Ref";
import type * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import type { CompiledClaudeModelSelection } from "../../claudeModelOptions.ts";
import type { ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import type { ClaudeScopedLimitNames } from "../../provider/claudeUsageLimits.ts";
import type { ManagedServerProvider } from "@hobotnica/provider-core/server/snapshot";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import type { ClaudeAgentSdkQueryRunnerError } from "./claudeQueryErrors.ts";
import type {
  ClaudeAgentSdkQuerySession,
  ClaudeAgentSdkQueryRunnerShape,
} from "./claudeQueryRunner.ts";
import type { ClaudeRuntimeQueryPolicy } from "./claudeRuntimePolicy.ts";
import type { reserveClaudePdfBudget } from "./claudeUserMessage.ts";
import type { ClaudeToolPresentation } from "./claudeToolProjection.ts";
import type { claudeProviderTurnTokenUsage } from "./claudeTurnResult.ts";
import type { ClaudeToolClassification, ClaudeNativeToolInput } from "./ClaudeAdapterV2.tools.ts";

export type ClaudeMessageUsage = Parameters<typeof claudeProviderTurnTokenUsage>[0];

export interface ActiveClaudeTurnContext {
  maintenancePromptPending?: boolean;
  finalizing?: boolean;
  // Stops that were sent, or are being sent, to end this turn.
  stopAttempts?: number;
  retryBudgetFailure?: OrchestrationV2ProviderFailure;
  // Set when the prompt starts or a request goes out; cleared by the turn's next frame.
  unansweredRequestSince?: DateTime.Utc | undefined;
  // Interrupted once the silence clears, so the session scope stops holding this context.
  unansweredRequestWatch?: Fiber.Fiber<unknown> | undefined;
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly autoCompactWindow: string;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  nativeMessageCursor: string | null;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly providerTurnOrdinal: number;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  readonly planIds: Map<string, OrchestrationV2PlanArtifact["id"]>;
  readonly assistant: {
    fallbackText: string;
    // Result-only replies of steered segments that ended before the current one.
    earlierFallbackText: string;
    fallbackNativeItemId: string;
    emittedNativeItemIds: Set<string>;
    // Text blocks stream as `${message.id}:text:${n}`; the block's snapshot has its own uuid.
    readonly streamBlocks: Map<number, string>;
    readonly nextBlockIndex: Map<string, number>;
    readonly snapshotBlockIndex: Map<string, number>;
    readonly streamItems: Map<
      string,
      {
        readonly startedAt: DateTime.Utc;
        status: "completed" | "interrupted";
        // Set when the block stops; the snapshot only corrects it.
        text: string | null;
      }
    >;
    // The root reply the latest assistant frame carried; a steer's aborted_streaming cuts it off.
    lastReply: {
      readonly nativeItemId: string;
      readonly text: string;
      readonly startedAt: DateTime.Utc;
    } | null;
    // The CLI repeats a notice that ends a prompt as the turn's result text.
    noticeTexts: Set<string>;
  };
  readonly reasoning: {
    messageId: string | null;
    readonly streamBlocks: Map<number, string>;
    readonly nextBlockIndex: Map<string, number>;
    readonly snapshotBlockIndex: Map<string, number>;
    readonly snapshots: Set<string>;
    lastThinking: {
      readonly messageId: string;
      readonly itemId: string;
      readonly text: string;
      readonly followsThinking: boolean;
    } | null;
    readonly blocks: Map<
      string,
      { readonly startedAt: DateTime.Utc; readonly ordinal: number; text: string }
    >;
  };
  // Snapshots repeat message_start input, sometimes as zeros, so only fill gaps in streamed usage.
  // Compaction clears usage without forgetting the root request.
  // `requestedAt` starts the request's prompt cache lifetime.
  streamUsage: {
    readonly messageId: string;
    requestedAt?: DateTime.Utc;
    usage: ClaudeMessageUsage | null;
  } | null;
  compactionTokens: number | undefined;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  // A successful status can precede the boundary that supplies its token counts.
  compaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> | null;
  readonly ignoredTaskIds: Set<string>;
  readonly announcedUsageLimits: Set<string>;
  authenticationFailureMessage: string | undefined;
  readonly rejectedRateLimitTypes: Set<string>;
  readonly rateLimitResetTimes: Map<string, string | null>;
  latestAssistantRateLimit: {
    readonly type: string | null;
    readonly resetAt: string | null;
  } | null;
  // Set while this turn's latest compaction status reports a failure, with
  // Claude's error text when it sent one.
  compactionFailure: { readonly message: string | undefined } | null;
  // The title a `session_title_changed` frame reported; a `/rename` result applies it to the thread.
  nativeSessionTitle: string | null;
  // Steers end segments whose usage is excluded from the final result; bill them too, oldest first.
  readonly steeredSegmentUsage: Array<SDKResultMessage["usage"]>;
  // Set as finalization starts: a steer admitted later would stay pending
  // forever, so it fails and the orchestrator follows up instead.
  steersClosed: boolean;
  // Ledger growth of the steered segments; undefined once any segment's growth is unknown.
  steeredLedgerUsage: ClaudeLedgerUsage | undefined;
  readonly rootModels: Set<string>;
  readonly subagentsByTaskId: Map<string, ActiveClaudeSubagent>;
  readonly subagentsByToolUseId: Map<string, ActiveClaudeSubagent>;
  readonly promptUuid: string | null;
  promptEcho: "pending" | "confirmed";
  // MCP app notes this turn's prompt carries, recorded as delivered only if the turn completes.
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  promptStarted: boolean;
  nativeWakeStarted: boolean;
  gatedFramesBeforeEcho: number;
  readonly heldRootFrames: Array<SDKMessage>;
  // Steers Claude has not started or echoed yet, by prompt uuid. Claude holds
  // a steer behind a running foreground tool call without saying so, and Stop
  // drops it unread.
  readonly pendingSteers: Map<
    string,
    {
      readonly messageId: MessageId;
      readonly text: string;
      /** The user sent it themselves, so tools move to the background without a grace period. */
      readonly direct: boolean;
      readonly liveQuery: ClaudeLiveQueryContext;
      readonly pdfReservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>;
      readonly appContextOffered: ReadonlyMap<string, string> | undefined;
      readonly appContextBefore: ReadonlyMap<string, string> | undefined;
    }
  >;
  // Claude may settle a turn with a result that echoes only a steer's uuid.
  readonly steerUuids: Set<string>;
  // Scheduled moves by tool use id; completing one's deferred skips its grace period.
  readonly steerBackgroundMoves: Map<string, Deferred.Deferred<void>>;
  /** Calls Hobotnica asked Claude to move for a steer, until their tasks are marked awaited. */
  readonly movedForSteer: Set<string>;
  // Top-level tool uses without a result yet, in arrival order, keyed to their assistant message id.
  readonly unresolvedToolUseBatches: Map<string, string>;
  // A completed result whose turn stays open while Claude still holds a steer; it settles the
  // turn if Claude drops that steer instead of starting it.
  heldResult: SDKResultMessage | undefined;
  quotaPolicyConfirmed?: boolean;
  // Claude can run another model than requested, such as when an organization disallows it.
  executedModel: string | undefined;
}

export interface ActiveClaudeProviderRetry {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly lastAttemptAt: DateTime.Utc;
  readonly expiryWatch: Fiber.Fiber<unknown>;
  readonly itemOrdinal: number;
}

export interface ActiveClaudeSubagent {
  task: OrchestrationV2Subagent;
  readonly nativeTaskType: string | undefined;
  readonly confirmedOutcome: ProviderAdapter.ProviderAdapterV2SubagentOutcome | undefined;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  childThread: OrchestrationV2AppThread | null;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  // Clients group cards by launching turn; later updates can arrive during another turn.
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly runToolUseId: string | null;
  readonly effort: string | undefined;
  nextChildItemOrdinal: number;
  // Keyed on Claude's per-run id so a resumed run's result never replaces an earlier one.
  resultNativeItemId: string;
  resultItemOrdinal: number | null;
  lastAssistantText: string | null;
  lastAssistantMessageId: string | null;
}

export interface ClaudeLiveQueryContext {
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  readonly nativeThreadId: string;
  readonly settingsCwd: string | null;
  readonly launchArgSettings: ClaudeSdkSettings | undefined;
  readonly query: ClaudeAgentSdkQuerySession;
  readonly queryPolicyKey: string;
  readonly toolSearchOverride: "true" | undefined;
  selection: CompiledClaudeModelSelection;
  readonly program: string | undefined;
  readonly startedWithApiModelId: string;
  readonly closed: Deferred.Deferred<void, never>;
  // The process is gone, but handling its exit can still wait for a replay to finish.
  streamEnded: boolean;
  lastTurn: ActiveClaudeTurnContext | null;
  // "early" echoes on the first frame; "acknowledged" confirms uuid acceptance, but resume turns can still precede the prompt.
  promptEchoMode: "unknown" | "acknowledged" | "early" | "result_only";
  // What the CLI was asked for; launch arguments can make it differ from the thread's mode.
  readonly requestedPermissionMode: PermissionMode;
  // The CLI may fall back from the requested mode on its first init frame.
  openedPermissionMode: PermissionMode;
  openedPermissionModeReported: boolean;
  receivedInit: boolean;
  // Init listed a server still connecting or needing a sign-in; a result checks which it was.
  checkMcpSignIns: boolean;
  claudeCodeVersion: string | undefined;
  permissionMode: PermissionMode;
  stopping: boolean;
  // A turn that had not attached when the CLI exited fails its start with this cause.
  exitCause: Cause.Cause<ClaudeAgentSdkQueryRunnerError> | undefined;
  readonly subagentsFromEarlierProcesses: ReadonlySet<ActiveClaudeSubagent>;
  // Subagents this process still ran when a replacement took over; only its exit can end them.
  handedOffSubagents: ReadonlySet<ActiveClaudeSubagent>;
  // The SDK's per-process model ledger at the last result; a new process starts at zero.
  modelLedger: ClaudeModelLedger | undefined;
  // Per process, not per session: a relative temp dir follows the cwd this CLI
  // was launched in, and a later turn's cwd can differ.
  readonly taskOutputRoot: string | undefined;
  // Root messages this process streamed; what it holds beyond the history it resumed.
  readonly emittedMessageUuids: Set<string>;
  transcriptPath: string | undefined;
  // Owned by the process that ran the forks, so a replacement never settles them from old frames.
  readonly forkedSkills: ClaudeForkedSkills;
  // Transcript outcomes read before their frame took the message lock, by task id.
  readonly settledTranscripts: {
    readonly efforts: Map<string, string | undefined>;
    // Workflows whose members' flush window was already waited out.
    readonly flushedWorkflows: Set<string>;
  };
}

export type ClaudeTaskNotification = Extract<
  SDKMessage,
  { readonly type: "system"; readonly subtype: "task_notification" }
>;

export interface ClaudeForkedSkillTranscript {
  readonly fiber: Fiber.Fiber<void>;
  readonly shownUuids: Set<string>;
  readonly finish: Deferred.Deferred<void>;
  // Its last read was waited for once; later frames must not wait again.
  finished: boolean;
}

export interface ClaudeForkedSkills {
  readonly toolUseIdsByTaskId: Map<string, string>;
  // A forked skill's frames arrive only after its task_notification; hold that until they are in.
  readonly heldNotifications: Map<string, ClaudeTaskNotification>;
  // The stream withholds a fork's frames until it ends, so its transcript is shown while it runs.
  // Frames whose uuid the transcript already showed are skipped when they arrive.
  readonly transcripts: Map<string, ClaudeForkedSkillTranscript>;
}

export interface ActiveClaudeToolCall {
  readonly nativeItemId: string;
  readonly toolName: string;
  readonly classification: ClaudeToolClassification;
  readonly input: ClaudeNativeToolInput;
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly presentation?: ClaudeToolPresentation;
  backgrounded?: boolean;
}

export interface ClaudeSubagentProjectionTarget {
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly nextOrdinal: () => number;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
}

export interface PendingClaudeSubagentLaunch {
  readonly model?: string;
  readonly effort?: string;
  readonly ownerToolUseId?: string;
}

export type ClaudeApprovalResponse = {
  readonly decision: ProviderApprovalDecision;
  readonly feedback?: string;
};

export type PendingClaudeRuntimeRequest =
  | {
      readonly type: "approval";
      readonly requestKind: ProviderRequestKind;
      readonly decision: Deferred.Deferred<ClaudeApprovalResponse, never>;
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers, never>;
    };

export interface ClaudeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ClaudeSettings;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly environment: NodeJS.ProcessEnv;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly queryRunner: ClaudeAgentSdkQueryRunnerShape;
  readonly scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  /**
   * Called with the requested cwd on a process's first init message, after its synchronous
   * SessionStart hooks have run, so cwd-keyed workspace scans can be refreshed.
   */
  readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
  /**
   * Applies Claude Code's reported model ids for a turn's cwd, so turns send ids its backend
   * accepts. Defaults to the catalog unchanged.
   */
  readonly routeModelCatalog?: (
    catalog: ClaudeModelCatalog,
    cwd: string | null,
    launchSettings?: ClaudeSdkSettings,
  ) => Effect.Effect<ClaudeModelCatalog>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
}

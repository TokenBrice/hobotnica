import type { ProviderItemPlacement } from "@hobotnica/provider-core/server/itemEnvelope";
import { makePendingRuntimeRequests } from "@hobotnica/provider-core/server/PendingRuntimeRequests";
import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ChiefOfStaffScope,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderThreadId,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadTokenUsageSnapshot,
  ThreadId,
} from "@hobotnica/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import type * as Fiber from "effect/Fiber";
import type * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { AcpNegotiatedSession } from "./acpCapabilities.ts";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import type { AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import type * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import {
  makeAcpUnreadToolCalls,
  type AcpPlanUpdate,
  type AcpAgentTerminalState,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { makeAcpEventQueue } from "./acpEventQueue.ts";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import type { BackgroundWorkReport } from "@hobotnica/provider-core/server/notification";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import type { ProjectedToolStatus } from "./acpToolProjection.ts";
import type { AcpMcpContext } from "./acpMcpLauncher.ts";
import type { AcpAppContextEntry, AcpModelSelectionError } from "./acpAdapterHelpers.ts";
import type {
  AcpAdapterV2Flavor,
  PromptOutcomeCheck,
  AcpSubagentTranscriptEntry,
  AcpSubagentExecutedModel,
  AcpAdapterV2Options,
  AcpAdapterV2RuntimeInput,
  AcpAdapterV2SubagentUpdate,
  AcpAdapterV2UserInputRequest,
  SnapshotMessageState,
} from "./acpAdapter.types.ts";
import type { AgentScopeShape } from "@hobotnica/shared/AgentScope";
import type {
  ProviderDriverKind,
  NodeId,
  MessageId,
  TurnItemId,
  ProviderTurnId,
} from "@hobotnica/contracts";

export interface ActiveTextSegment {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
  sourceMessageId: string | null;
  text: string;
  // The running node and first text have been emitted.
  emitted: boolean;
  // Text changed since the last emission; a delayed flush is scheduled.
  dirty: boolean;
}

export interface ActiveTextStream {
  current: ActiveTextSegment | null;
  nextSegment: number;
  readonly closedNamedSegments: Map<string, ActiveTextSegment>;
  /** The turn's latest text on this stream, across segments, cut to `ACP_TEXT_TAIL_MAX_CHARS`. */
  tail: string;
}

export const ACP_TEXT_TAIL_MAX_CHARS = 1_024;

export interface AcpNativeBuildConfiguration {
  readonly modeId?: string;
  readonly configOptions: ReadonlyArray<{ readonly id: string; readonly value: string }>;
}

/** One prompt's copy of an instruction block. The latest prompt to carry a block owns its record. */
interface AcpInstructionDelivery {
  readonly digest: string;
  landed: boolean;
}

export interface AcpDeliveredInstructions {
  readonly instructions?: AcpInstructionDelivery;
  readonly runtimeInstructions?: AcpInstructionDelivery;
}

export interface ActiveAcpTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void, never>;
  readonly itemOrdinals: Map<string, number>;
  readonly outgoingPrompt?: ReadonlyArray<EffectAcpSchema.ContentBlock> | undefined;
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  readonly appContextCommittedSequence: Map<string, number>;
  appContextSequence: number;
  consumedPromptMessageId?: string;
  readonly user: ActiveTextStream;
  readonly assistant: ActiveTextStream;
  readonly reasoning: ActiveTextStream;
  providerRetry?:
    | {
        readonly failure: OrchestrationV2ProviderFailure;
        readonly retry: OrchestrationV2ProviderRetry;
        readonly startedAt: DateTime.Utc;
        readonly itemOrdinal: number;
      }
    | undefined;
  contextUsage: ThreadTokenUsageSnapshot | null;
  nativeMetadata: OrchestrationV2ProviderThreadNativeMetadata | null;
  readonly tools: Map<string, AcpToolCallState & { readonly backgroundCommandTaskId?: string }>;
  /** Confirmed T3 MCP tool outputs keyed by `${toolCallId}\0${tool}\0${inputHash}`. */
  readonly claimedToolResults: Map<string, unknown>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that already drained a recorded MCP result. */
  readonly drainedToolResultKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that reached terminal failure and must never do input-only recovery. */
  readonly blockedInputRecoveryKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys already tried for input-only recovery. */
  readonly attemptedInputRecoveryKeys: Set<string>;
  readonly toolUpdatesSkipped: Map<string, number>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  /** Running command rows. `streaming` ones hold output the stored row does not have yet. */
  readonly liveCommandRows: Map<string, "stored" | "streaming">;
  /** Characters of tool output that arrived since the tool's row was stored; see `holdsOutput`. */
  readonly heldOutput: Map<string, number>;
  /**
   * What each command row's live output was last taken from: a terminal, content chunks or the
   * stored row. Viewers may hold a live tail of every row listed here.
   */
  readonly liveOutputSources: Map<string, string>;
  readonly subagents: Map<string, ActiveAcpSubagent>;
  readonly subagentsBySessionId: Map<string, ActiveAcpSubagent>;
  readonly pendingSubagentNotifications: Map<string, Array<EffectAcpSchema.SessionNotification>>;
  readonly toolCallIdsByBackgroundTaskId: Map<string, string>;
  /** Command ACKs register null; terminal results wait here for prompt settlement. */
  readonly backgroundCommands: Map<
    string,
    { readonly status: "completed" | "failed"; readonly output?: string } | null
  >;
  readonly persistentBackgroundTaskIds: Set<string>;
  /** Monitor end notices lack output; wait for hydration or the safety timeout. */
  readonly awaitingBackgroundHydration: Set<string>;
  readonly pendingInjectedReport: Set<string>;
  /** Reports can precede monitor end notices; consume their completion marker without re-arming. */
  earlyInjectedReportObserved: boolean;
  readonly plans: Map<
    string,
    {
      readonly id: OrchestrationV2PlanArtifact["id"];
      readonly startedAt: DateTime.Utc;
      /** The turn that first reported the plan; later turns update its rows. */
      readonly origin: {
        readonly runId: ActiveAcpTurn["input"]["runId"];
        readonly rootNodeId: ActiveAcpTurn["input"]["rootNodeId"];
        readonly providerThreadId: ActiveAcpTurn["input"]["providerThread"]["id"];
        readonly providerTurnId: ActiveAcpTurn["providerTurnId"];
        readonly nativeItemId: string;
        readonly ordinal: number;
      };
      latest: OrchestrationV2PlanArtifact | null;
    }
  >;
  interrupted: boolean;
  finalized: boolean;
  finalizedStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  promptSettled: boolean;
  promptSettledStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  workAccepted: boolean;
  /** Settles with the turn's latest prompt; a prompt-steer replaces a settled one. */
  promptWireSettled: Deferred.Deferred<void, never>;
  /** Completed once `session/prompt` is the runtime's active prompt. */
  readonly promptDispatched: Deferred.Deferred<void, never>;
  /**
   * Completed when a Stop, a session close or the runtime's exit ends the turn, so a prompt still
   * waiting for `awaitPromptAdmission` is never sent.
   */
  readonly promptAdmissionAborted: Deferred.Deferred<void, never>;
  /** True while the turn's first prompt waits for `awaitPromptAdmission`. */
  awaitingPromptAdmission: boolean;
  /** Frees the runtime for the next prompt while the agent still holds this one's response. */
  foregroundIdle: Deferred.Deferred<void>;
  /** Counts the turn's prompts; only the latest one settles the turn. */
  promptSequence: number;
  /** What the opening prompt carried, until the agent rejects that prompt. */
  openingInstructions: AcpDeliveredInstructions | undefined;
  /** The turn already resent a prompt after a resumable outcome failure. */
  outcomeResumed: boolean;
  turnOutcomeCheck: PromptOutcomeCheck | undefined;
  /** Clock millis just before `session/prompt` was handed to the runtime. */
  promptSentAt: number | null;
  promptUsage: EffectAcpSchema.Usage | undefined;
  reportedPromptUsageSegments: number;
  backgroundFinalizeGeneration: number;
  /** `replyEndsWithUsageUpdate`: output arrived and its closing `usage_update` has not. */
  replyOpen: boolean;
  /** Clock millis of the prompt's last progress, for `promptInactivityTimeout`. */
  lastProgressAt: number;
  inactivityWatchdog: Fiber.Fiber<void> | undefined;
}

/** Where an ACP turn's provider items sit in the projection. */
export function acpItemPlacement(context: ActiveAcpTurn): ProviderItemPlacement {
  return {
    threadId: context.input.threadId,
    runId: context.input.runId,
    parentNodeId: context.input.rootNodeId,
    rootNodeId: context.input.rootNodeId,
    providerThreadId: context.input.providerThread.id,
    providerTurnId: context.providerTurnId,
  };
}

export type AcpRuntimeTeardownState =
  | { readonly _tag: "Idle" }
  | {
      readonly _tag: "InProgress";
      readonly completed: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
    }
  | { readonly _tag: "Failed"; readonly error: ProviderAdapter.ProviderAdapterProtocolError };

export interface ActiveAcpSubagent {
  task: OrchestrationV2Subagent;
  readonly rootSessionId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  turnItemOrdinal: number;
  providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly parentProviderThreadId: ProviderThreadId;
  childSessionId: string | null;
  assistantText: string;
  readonly assistantMessages: Map<string, string>;
  // Messages whose latest text waits for a delayed flush.
  readonly pendingAssistantMessages: Set<string>;
  readonly childItemOrdinals: Map<string, number>;
  nextChildOrdinal: number;
  terminalStatusProjected: boolean;
  /** Child tools are never command rows, so their output is only held, not streamed. */
  readonly toolState: Pick<
    ActiveAcpTurn,
    "tools" | "toolUpdatesSkipped" | "toolStartedAt" | "heldOutput"
  >;
  // ACP has no interrupted tool status; keep forced interruption across late updates.
  readonly interruptedToolIds: Set<string>;
  readonly toolSessionIds: Map<string, string>;
  readonly transcriptEntryFingerprints: Map<string, string>;
  readonly transcriptStartedAt: Map<string, DateTime.Utc>;
  readonly transcriptOpenEntries: Map<string, AcpSubagentTranscriptEntry>;
  readonly lastTranscriptEntryKinds: Map<string, AcpSubagentTranscriptEntry["kind"]>;
  transcriptExecutedModels: ReadonlyMap<string, AcpSubagentExecutedModel>;
  readonly launchModelSelection: ModelSelection;
  readonly transcriptDrainPermit: Semaphore.Semaphore;
  transcriptFollowerStop: Deferred.Deferred<void> | undefined;
  transcriptTrailingDrainStop: Deferred.Deferred<void> | undefined;
}

export type AcpCarryoverSubagents = {
  readonly sessionId: string;
  /** The root's subscriber keeps ingesting, so late child terminals can still project. */
  readonly projectsLateTerminals: boolean;
  readonly subagents: ReadonlyArray<ActiveAcpSubagent>;
};

export type PendingRuntimeRequest = {
  readonly generation: number;
  readonly nativeResponseAcknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
  readonly transportRequestId: string;
  readonly requestId: RuntimeRequestId;
  readonly runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
} & (
  | {
      readonly type: "approval";
      readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers | null>;
    }
);

/** Writers update `order` and `messages` in place; readers copy them out. */
export const emptySnapshotState = (): SnapshotMessageState => ({
  order: [],
  messages: new Map(),
  reasoningIds: new Set(),
  loadingRole: null,
  loadingMessageId: null,
  loadingIndex: 0,
});

type AcpRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type AcpStartResult = AcpSessionRuntime.AcpSessionRuntimeStartResult;
type AcpTerminalTurnStatus = NonNullable<ActiveAcpTurn["finalizedStatus"]>;

export interface AcpPromptParts {
  readonly prompt: Array<EffectAcpSchema.ContentBlock>;
  readonly sentInstructions: AcpDeliveredInstructions;
  readonly appContextEntries: ReadonlyArray<AcpAppContextEntry>;
  readonly compactionMarker: symbol | undefined;
}

export interface AcpOps {
  readonly providerNodeId: (nativeItemId: string) => NodeId;
  readonly providerMessageId: (nativeItemId: string) => MessageId;
  readonly providerTurnItemId: (nativeItemId: string) => TurnItemId;
  readonly deriveProviderTurnId: (nativeTurnId: string) => ProviderTurnId;
  readonly useProviderThreadIdentity: (thread: OrchestrationV2ProviderThread) => void;
  readonly sessionScopedId: (sessionId: string, nativeId: string) => string;
  readonly rememberEmbeddedTerminals: (input: {
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly terminalIds: ReadonlyArray<string>;
  }) => void;
  readonly embeddedTerminalCommands: (
    sessionId: string,
    toolCallId: string,
  ) => ReadonlyArray<string>;
  /** Drops an ended terminal's output, keeping its command and exit status. */
  readonly releaseAgentTerminalOutput: (terminalKey: string) => void;
  readonly releaseEndedTerminalOutput: () => void;
  readonly steerInjection: (steerId: string) => Deferred.Deferred<void>;
  readonly extractSubagentUpdate: (
    tool: AcpToolCallState,
  ) => AcpAdapterV2SubagentUpdate | undefined;
  readonly resetPublishedCatalogKey: Effect.Effect<void>;
  readonly publishSessionConfiguration: (targetRuntime: AcpRuntime) => Effect.Effect<void>;
  readonly setActiveSessionSetup: (setup: AcpStartResult) => Effect.Effect<void>;
  readonly readModes: Effect.Effect<Map<string, string>>;
  readonly markSessionCompacted: (
    sessionId: string,
    compactionId?: string | undefined,
  ) => Effect.Effect<void>;
  /** Marks the compaction and stores the lost instructions: no turn may follow to store them. */
  readonly reportSessionCompacted: (
    sessionId: string,
    compactionId?: string | undefined,
  ) => Effect.Effect<void>;
  readonly restoreDeliveredInstructions: (
    sessionId: string,
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void>;
  /** Overlays the live delivery record, so a reopened session knows what its history holds. */
  readonly withDeliveredInstructions: (
    providerThread: OrchestrationV2ProviderThread,
  ) => OrchestrationV2ProviderThread;
  readonly rejectOpeningInstructions: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly allocateRuntimeCallbackGeneration: Effect.Effect<number>;
  readonly advanceRuntimeCallbackGeneration: Effect.Effect<number>;
  readonly awaitRuntimeTeardown: () => Effect.Effect<
    undefined,
    ProviderAdapter.ProviderAdapterProtocolError
  >;
  readonly runRuntimeCallbackAtGeneration: <A, E, R>(
    generation: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  readonly registerNativeResponseAcknowledgement: (
    generation: number,
    transportRequestId: string,
    acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<void>;
  readonly acknowledgeNativeResponse: (
    generation: number,
    transportRequestId: string,
  ) => Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
  readonly awaitNativeResponseAcknowledgements: (
    acknowledgements: readonly (readonly [
      string | undefined,
      Deferred.Deferred<void, EffectAcpErrors.AcpError>,
    ])[],
  ) => Effect.Effect<boolean>;
  readonly awaitAdmittedNativeResponses: Effect.Effect<boolean>;
  readonly quarantineNativeTransportAtGeneration: (generation: number) => Effect.Effect<void>;
  readonly closeNativeTransport: Effect.Effect<boolean>;
  readonly recordWakeReport: (key: string, report: BackgroundWorkReport) => Effect.Effect<void>;
  readonly detachedBackgroundCommandTurn: (
    taskId: string,
  ) => Effect.Effect<ActiveAcpTurn | undefined>;
  readonly backgroundCommandTurn: (taskId: string) => Effect.Effect<ActiveAcpTurn | undefined>;
  readonly detachBackgroundCommands: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly setBackgroundTaskRunning: (taskId: string, running: boolean) => Effect.Effect<void>;
  readonly applyBackgroundTaskMutationRunning: (mutation: {
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
  }) => Effect.Effect<void>;
  readonly trackRunningBackgroundTools: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void>;
  readonly emitProviderEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
  ) => Effect.Effect<void>;
  readonly withModelContextWindow: (
    sessionId: string,
    usage: ThreadTokenUsageSnapshot,
  ) => Effect.Effect<ThreadTokenUsageSnapshot>;
  readonly publishProviderThreadState: (
    sessionId: string,
    context: ActiveAcpTurn | null,
  ) => Effect.Effect<void>;
  readonly projectExtractedContextUsage: (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) => Effect.Effect<void>;
  readonly resolveItemOrdinal: (
    context: ActiveAcpTurn,
    nativeItemId: string,
  ) => Effect.Effect<number>;
  readonly notePromptProgress: (
    notification?: EffectAcpSchema.SessionNotification | undefined,
  ) => Effect.Effect<void>;
  readonly handleRuntimeTerminationAtGeneration: (
    runtimeGeneration: number,
    error?: EffectAcpErrors.AcpError,
  ) => Effect.Effect<void>;
  readonly makeRuntimeInput: (
    runtimeGeneration: number,
    agentRequests: Set<string>,
    mcpContext: AcpMcpContext,
    mcpBridge: AcpMcpOverAcpBridge | undefined,
    resumeSessionId?: string,
    onTermination?: AcpAdapterV2RuntimeInput["onTermination"],
  ) => AcpAdapterV2RuntimeInput;
  readonly terminateInterruptRuntime: () =>
    | Effect.Effect<
        void,
        AcpSessionRuntime.AcpProcessGroupTerminationError | EffectAcpErrors.AcpError
      >
    | undefined;
  readonly emitProviderRetry: (
    context: ActiveAcpTurn,
    status: "completed" | "running" | "interrupted" | "cancelled",
  ) => Effect.Effect<void>;
  readonly reportProviderRetry: (notice: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) => Effect.Effect<void>;
  readonly captureProposedPlan: (input: { readonly planMarkdown: string }) => Effect.Effect<void>;
  readonly lastProposedPlanMarkdown: Effect.Effect<string | undefined>;
  readonly rememberSnapshotMessage: (
    message: OrchestrationV2ConversationMessage,
  ) => Effect.Effect<void>;
  readonly closeTextStream: (
    context: ActiveAcpTurn,
    kind: "user" | "reasoning" | "assistant",
  ) => Effect.Effect<void>;
  readonly closeTextStreams: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly appendText: (
    context: ActiveAcpTurn,
    kind: "user" | "reasoning" | "assistant",
    text: string,
    messageId?: string | null | undefined,
  ) => Effect.Effect<void>;
  readonly replaceText: (
    context: ActiveAcpTurn,
    kind: "user" | "reasoning" | "assistant",
    text: string,
    messageId: string,
  ) => Effect.Effect<void>;
  readonly flushPendingSubagentAssistant: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly flushSubagentAssistant: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly projectSubagentNotification: (
    subagent: ActiveAcpSubagent,
    notification: EffectAcpSchema.SessionNotification,
    owner: ActiveAcpTurn,
  ) => Effect.Effect<void>;
  readonly projectSubagentTool: (
    subagent: ActiveAcpSubagent,
    sessionId: string,
    toolCall:
      | AcpToolCallState
      | Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "tool_call_content_chunk" }>,
    projectedStatus?: ProjectedToolStatus,
    owner?: ActiveAcpTurn,
  ) => Effect.Effect<void>;
  /** Closes the child's open tools, by default as interrupted. */
  readonly terminalizeSubagentTools: (
    subagent: ActiveAcpSubagent,
    status?: "completed" | "failed" | "interrupted",
  ) => Effect.Effect<void>;
  /** Stores the child tool output that `holdsOutput` kept back. */
  readonly flushSubagentTools: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly drainSubagentTranscript: (
    subagent: ActiveAcpSubagent,
    finalize: boolean,
  ) => Effect.Effect<{ readonly changed: boolean; readonly settled: boolean }>;
  readonly stopSubagentTranscriptFollower: (subagent: ActiveAcpSubagent) => Effect.Effect<void>;
  readonly startSubagentTrailingTranscriptDrain: (
    subagent: ActiveAcpSubagent,
    status: OrchestrationV2Subagent["status"],
  ) => Effect.Effect<void>;
  readonly emitSubagent: (
    context: ActiveAcpTurn,
    reported: AcpAdapterV2SubagentUpdate,
    source?: "activity",
  ) => Effect.Effect<void>;
  readonly toolOutputText: (toolCall: AcpToolCallState) => string;
  readonly setToolOutputText: (toolCall: AcpToolCallState, text: string) => AcpToolCallState;
  readonly appendToolOutputText: (
    toolCall: AcpToolCallState,
    appendOutput: string,
  ) => AcpToolCallState;
  readonly isMonitorEndNoticeText: (text: string) => boolean;
  /**
   * Sends a chunk to viewers of a running command row without storing the row again. `toolCall`
   * holds the output so far. False when the row is not live, so the caller must store it.
   * `source` names what printed the chunk; output from another source replaces the live tail.
   */
  readonly streamCommandOutput: (
    context: ActiveAcpTurn,
    toolCall: AcpToolCallState,
    chunk: string,
    source: string,
  ) => Effect.Effect<boolean>;
  /** Stores all output of the turn and its children that was only streamed or held. */
  readonly flushToolOutput: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly hasDeferredBackgroundWork: (
    context: ActiveAcpTurn,
    ignoreTool?: (tool: AcpToolCallState) => boolean,
  ) => boolean;
  readonly reconcileSubagents: (
    context: ActiveAcpTurn,
    mode?: "wake" | "settlement",
  ) => Effect.Effect<void>;
  readonly hasSurvivingBackgroundWork: (context: ActiveAcpTurn) => boolean;
  readonly sessionHasPendingBackgroundWork: Effect.Effect<boolean>;
  readonly rearmDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly markAwaitingBackgroundHydration: (
    context: ActiveAcpTurn,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly markPendingInjectedReport: (
    context: ActiveAcpTurn,
    taskId: string,
  ) => Effect.Effect<void>;
  readonly clearMidTurnUnreportedTaskIds: (taskIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly emitNotice: (
    context: ActiveAcpTurn,
    notice: { readonly title: string; readonly description?: string },
  ) => Effect.Effect<void>;
  readonly emitPlan: (
    context: ActiveAcpTurn,
    update: AcpPlanUpdate,
    sessionScoped: boolean,
  ) => Effect.Effect<void, IdAllocator.IdAllocatorV2AllocationError>;
  readonly recordLoadedHistory: (
    notification: EffectAcpSchema.SessionNotification,
    live: boolean,
  ) => Effect.Effect<void>;
  readonly offerContinuationRun: (_sessionId: string) => Effect.Effect<boolean>;
  readonly applyLateBackgroundMutation: (
    sessionId: string,
    mutation: { readonly taskId: string; readonly status: "running" | "completed" | "failed" },
  ) => Effect.Effect<void>;
  readonly finishRegisteredBackgroundTool: (mutation: {
    readonly taskId: string;
    readonly status: "completed" | "failed";
    readonly output?: string;
  }) => Effect.Effect<void>;
  readonly projectDetachedBackgroundCommand: (
    notification: EffectAcpSchema.SessionNotification,
    active: ActiveAcpTurn | null,
  ) => Effect.Effect<boolean>;
  readonly bufferPostSettleWake: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<{ buffered: boolean; offerContinuation: boolean; stopProcessing: boolean }>;
  readonly projectAgentTerminalUpdate: (
    notification: EffectAcpSchema.SessionNotification,
    context: ActiveAcpTurn | null,
  ) => Effect.Effect<boolean>;
  readonly turnLimitFailure: (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    errorData: unknown,
    meta?: unknown,
  ) => OrchestrationV2ProviderFailure | undefined;
  readonly stopReasonFailure: (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
    error: EffectAcpSchema.PromptResponse["error"],
    meta?: unknown,
  ) => OrchestrationV2ProviderFailure | undefined;
  readonly awaitRequestTurn: (generation: number) => Effect.Effect<boolean>;
  readonly holdingAgentRequest: (
    generation: number,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly handleSessionUpdate: (
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, IdAllocator.IdAllocatorV2AllocationError>;
  readonly projectAcpRuntimeSessionUpdateEffect: (
    rawNotification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
  readonly projectAcpRuntimeSessionUpdate: (
    handlerGeneration: number,
    rawNotification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
  readonly activeContext: Effect.Effect<ActiveAcpTurn, EffectAcpErrors.AcpTransportError>;
  readonly beginApprovalRequest: (
    context: ActiveAcpTurn,
    params: EffectAcpSchema.RequestPermissionRequest,
    generation: number,
    transportRequestId: string,
  ) => Effect.Effect<
    {
      readonly context: ActiveAcpTurn;
      readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
      readonly nativeResponseAcknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
      readonly requestId: RuntimeRequestId;
      readonly transportRequestId: string;
    },
    IdAllocator.IdAllocatorV2AllocationError
  >;
  readonly requestUserInputWithAdmission: (
    generation: number,
    request: Effect.Effect<AcpAdapterV2UserInputRequest>,
    transportRequestId: string,
  ) => Effect.Effect<
    {
      acknowledgeNativeResponse: Effect.Effect<void, EffectAcpErrors.AcpTransportError>;
      answers: ProviderUserInputAnswers | null;
    },
    EffectAcpErrors.AcpTransportError
  >;
  readonly cancelPendingRuntimeRequests: (
    options?: { readonly stopMcpCalls: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly updateCarryoverSubagentStatus: (
    nativeIdOrChildSessionId: string,
    status: OrchestrationV2Subagent["status"],
    result?: string | null | undefined,
    options?: { readonly project?: boolean } | undefined,
  ) => Effect.Effect<boolean>;
  readonly finishSubagentFromNotice: (notice: {
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) => Effect.Effect<void>;
  readonly projectDeferredCarryoverTerminals: (
    subagents: readonly ActiveAcpSubagent[],
  ) => Effect.Effect<void>;
  readonly terminalizeCarryoverSubagents: (
    carryover: AcpCarryoverSubagents | null,
  ) => Effect.Effect<void>;
  readonly wireAcpRuntimeMcpHandlers: (
    targetRuntime: AcpRuntime,
    mcpBridge: AcpMcpOverAcpBridge | undefined,
  ) => Effect.Effect<void>;
  readonly wireAcpRuntimeHandlers: (
    targetRuntime: AcpRuntime,
    handlerGeneration: number,
    handlerOptions?: {
      readonly sessionUpdates?: boolean;
      readonly mcp?: boolean;
      readonly scope?: Scope.Scope;
    },
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly activateMcpContext: (mcpContext: AcpMcpContext) => Effect.Effect<{
    mcpServers: readonly EffectAcpSchema.McpServer[];
    acpMcpServers: readonly EffectAcpSchema.McpServer[];
    httpMcpServers: readonly EffectAcpSchema.McpServer[];
  }>;
  readonly withHttpMcpFallback: <A>(
    threadId: ThreadId | null,
    setup: (mcpContext: AcpMcpContext) => Effect.Effect<A, EffectAcpErrors.AcpError>,
    options?: { readonly respawnRuntime?: boolean },
  ) => Effect.Effect<A, EffectAcpErrors.AcpError>;
  readonly startAcpRuntime: (
    threadId: ThreadId | null,
    resumeSessionId?: string | undefined,
  ) => Effect.Effect<AcpStartResult, EffectAcpErrors.AcpError>;
  readonly startReplacementAcpRuntime: (
    threadId: ThreadId | null,
    commitSessionState: (replacement: AcpStartResult) => Effect.Effect<void>,
  ) => Effect.Effect<AcpStartResult, EffectAcpErrors.AcpError>;
  readonly commitReplacementSession: (
    threadId: ThreadId | null,
    candidate: AcpStartResult,
  ) => Effect.Effect<void>;
  readonly retireRuntimeForToolRole: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void>;
  readonly restartRuntimeAfterTeardownIfRequired: (
    threadId: ThreadId | null,
  ) => Effect.Effect<boolean, EffectAcpErrors.AcpError>;
  readonly providerTurnPayload: (
    context: ActiveAcpTurn,
    status: OrchestrationV2ProviderTurn["status"],
    completedAt: DateTime.Utc | null,
  ) => OrchestrationV2ProviderTurn;
  readonly terminalizeOpenForegroundTools: (
    context: ActiveAcpTurn,
    status?: "completed" | "failed" | undefined,
    options?: { readonly unstartedOnly?: boolean } | undefined,
  ) => Effect.Effect<void>;
  readonly quarantineStoppedRun: () => Effect.Effect<void>;
  readonly finalizeTurn: (
    context: ActiveAcpTurn,
    status: AcpTerminalTurnStatus,
    failure?: OrchestrationV2ProviderFailure,
    options?: {
      readonly childTurnsContinue?: boolean;
      readonly threadDisposition?: "reusable" | "broken";
      readonly keepsBackgroundWork?: boolean;
    },
  ) => Effect.Effect<void>;
  readonly activateSession: (
    sessionId: string,
    threadId: ThreadId | null,
  ) => Effect.Effect<
    AcpStartResult,
    ProviderAdapter.ProviderAdapterProtocolError | EffectAcpErrors.AcpError
  >;
  readonly validateModelSelection: (
    modelSelection: ModelSelection,
  ) => Effect.Effect<undefined, AcpModelSelectionError>;
  readonly resolvePolicySessionMode: (
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) => Effect.Effect<string | undefined>;
  readonly assertPolicyModePermitted: (
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly configureSession: (
    startResult: AcpStartResult,
    modelSelection: ModelSelection,
    runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) => Effect.Effect<
    void,
    EffectAcpErrors.AcpError | AcpModelSelectionError | ProviderAdapter.ProviderAdapterProtocolError
  >;
  readonly scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly schedulePostSettleHoldExpiry: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly scheduleUnrequestedCancelFinalize: (context: ActiveAcpTurn) => Effect.Effect<void>;
  readonly watchPromptInactivity: (
    context: ActiveAcpTurn,
    generation: number,
    timeoutMillis: number,
    checkPromptOutcome: PromptOutcomeCheck | undefined,
  ) => Effect.Effect<void>;
  readonly imageAttachmentBlocks: (
    attachments: ReadonlyArray<ChatAttachment>,
  ) => Effect.Effect<
    Array<EffectAcpSchema.ContentBlock>,
    ProviderAdapter.ProviderAdapterProtocolError
  >;
  readonly promptAttachmentBlocks: (
    messageText: string,
    attachments: ReadonlyArray<ChatAttachment>,
  ) => Effect.Effect<
    ReadonlyArray<EffectAcpSchema.ContentBlock>,
    ProviderAdapter.ProviderAdapterProtocolError
  >;
  readonly resolvePromptParts: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
    sessionId: string,
  ) => Effect.Effect<AcpPromptParts, ProviderAdapter.ProviderAdapterProtocolError>;
  readonly commitAcpAppContext: (input: {
    readonly context: ActiveAcpTurn;
    readonly entries: ReadonlyArray<AcpAppContextEntry>;
    readonly compactionMarker: symbol | undefined;
    readonly sequence: number;
  }) => Effect.Effect<void>;
  readonly startTurn: (
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<undefined, ProviderAdapter.ProviderAdapterTurnStartError>;
  readonly steerWithPrompt: (
    turnInput: ProviderAdapter.ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
}

class AcpSessionCell {
  itemIdentityVersion: 2 | undefined;
  // A compaction before the first prompt has no published thread to update.
  resumedProviderThread: OrchestrationV2ProviderThread | undefined;
  latestRuntimePolicy!: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  postSettleContinuationEnabled = false;
  defersFinalizeForBackgroundWork = false;
  // Undefined until the root reports its foreground work state.
  rootForegroundWork: "running" | "idle" | undefined;
  turnAttached!: Deferred.Deferred<boolean>;
  // Startup callbacks can run before the configured provider session and turn hooks exist.
  scheduleDeferredFinalize: AcpOps["scheduleDeferredFinalize"] = () => Effect.void;
  refreshModelSwitchCapability: Effect.Effect<void> = Effect.void;
  reportStartupPhase: (phase: string | undefined) => Effect.Effect<void> = () => Effect.void;
  // A dead transport's unanswered requests must not reach its replacement.
  openAgentRequests = new Set<string>();
  runtimeScope: Scope.Closeable | undefined;
  runtime!: AcpRuntime;
  runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
  // Set once an HTTP MCP session setup failed; every later setup attaches stdio MCP instead.
  httpMcpDisabled = false;
  emitTool: (
    context: ActiveAcpTurn,
    incoming: AcpToolCallState,
    projectedStatus?: ProjectedToolStatus,
  ) => Effect.Effect<void> = () => Effect.void;
  applyFinalizedActiveTurnSubagentTerminal: (
    context: ActiveAcpTurn,
    notification: EffectAcpSchema.SessionNotification,
  ) => Effect.Effect<boolean> = () => Effect.succeed(false);
  canContinueCappedSession = false;
  // Negotiated once the session opens; every later committed session setup renegotiates it.
  negotiated!: AcpNegotiatedSession;
  renegotiateSession: (setup: AcpStartResult) => Effect.Effect<void> = () => Effect.void;
  /**
   * The Chief of Staff role the running agent listed Hobotnica's tools with, null for none.
   * Undefined until a turn runs on this runtime.
   */
  listedToolsRole: OrchestrationV2ChiefOfStaffScope | null | undefined;
  // A failed session/set_model may still land late; the next configuration resends it.
  sessionModelWriteUnconfirmed = false;
  providerSession!: OrchestrationV2ProviderSession;
}

function* allocateAcpSessionState(
  adapter: AcpAdapterContext,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  cell: AcpSessionCell,
) {
  const { options, flavor } = adapter;

  const sessionScope = yield* Effect.scope;
  cell.itemIdentityVersion =
    input.initialProviderItemIdentityVersion ??
    (input.initialNativeThreadId === undefined ? 2 : undefined);
  const embeddedTerminalsByToolCallId = new Map<
    string,
    {
      readonly sessionId: string;
      readonly terminalIds: ReadonlyArray<string>;
      readonly toolCallId: string;
    }
  >();
  const toolCallIdsByAgentTerminalId = new Map<string, Set<string>>();
  const agentTerminalsById = new Map<string, AcpAgentTerminalState>();
  cell.latestRuntimePolicy = input.runtimePolicy;
  const events = yield* makeAcpEventQueue;
  const activeTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
  // Keyed by the agent's steer id; an injection can arrive before its send returns.
  const steerInjections = new Map<string, Deferred.Deferred<void>>();

  const agentRequests = new Set<object>();
  cell.turnAttached = yield* Deferred.make<boolean>();
  const activeSessionId = yield* Ref.make<string | null>(null);
  // Reported through hasPendingBackgroundWorkForThread so the run keeps ingesting their replies.
  const trailingTranscriptDrains = new Set<ActiveAcpSubagent>();
  const unreadToolCalls = makeAcpUnreadToolCalls();
  // session/load replays history before activeSessionId names the loaded session.
  const loadingSessionId = yield* Ref.make<string | null>(null);
  const contextUsageBySessionId = yield* Ref.make(new Map<string, ThreadTokenUsageSnapshot>());
  const nativeMetadataBySessionId = yield* Ref.make(
    new Map<string, OrchestrationV2ProviderThreadNativeMetadata>(),
  );
  const providerThreadByNativeSessionId = yield* Ref.make(
    new Map<string, OrchestrationV2ProviderThread>(),
  );
  const nativeBuildConfigurationBySessionId = new Map<string, AcpNativeBuildConfiguration>();
  const plansBySessionId = new Map<string, ActiveAcpTurn["plans"]>();
  const initialSessionActivationFailure = yield* Ref.make<{
    readonly sessionId: string;
    readonly error: EffectAcpErrors.AcpError;
  } | null>(null);
  const activeSessionSetup = yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>(
    null,
  );
  const lastPublishedCatalogKey = yield* Ref.make<{
    readonly epoch: number;
    readonly key: string | null;
  }>({ epoch: 0, key: null });
  const sessionConfigurationPublishPermit = yield* Semaphore.make(1);
  const activeSelection = yield* Ref.make<ModelSelection | null>(null);
  const activeInteractionMode = yield* Ref.make<ProviderInteractionMode | null>(null);
  // Mode values configureSession left the agent in; a later difference is the agent's own change.
  const configuredModes = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const configuredRuntimeMode = yield* Ref.make<
    ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"] | null
  >(null);
  const deliveredInstructions = yield* Ref.make(new Map<string, AcpDeliveredInstructions>());
  // Sessions whose persisted record was read. After that only this adapter's own record counts.
  const restoredInstructionSessions = new Set<string>();
  const deliveredAppContext = yield* Ref.make(new Map<string, ReadonlyMap<string, string>>());
  // Unique markers keep delayed prompt completions from clearing later compactions.
  const compactionMarkers = yield* Ref.make(new Map<string, symbol>());
  // ACP may patch a completed compaction again; each compaction id marks its session once.
  const completedCompactionIds = yield* Ref.make(new Set<string>());
  const advertisedCommandNames = yield* SubscriptionRef.make(
    new Map<string, ReadonlySet<string>>(),
  );
  const compactsContext =
    flavor.supportsCompaction === true || flavor.compactViaAdvertisedCommand === true;
  const runtimeRestartRequired = yield* Ref.make(false);
  const runtimeTeardownState = yield* Ref.make<AcpRuntimeTeardownState>({ _tag: "Idle" });
  const runtimeCallbackGeneration = yield* Ref.make(0);
  const runtimeCallbackGenerationCounter = yield* Ref.make(0);
  const runtimeCallbackPermit = yield* Semaphore.make(1);
  const runtimeTransitionPermit = yield* Semaphore.make(1);
  const nativeResponseAcknowledgements = yield* Ref.make(
    new Map<
      string,
      {
        readonly acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
        readonly generation: number;
      }
    >(),
  );
  const pendingRuntimeRequests = yield* makePendingRuntimeRequests<PendingRuntimeRequest>();
  const emitNativeResponseLifecycle =
    options.testHooks?.onNativeResponseLifecycle ?? (() => Effect.void);
  const nextElicitationOrdinal = yield* Ref.make(0);
  const onSnapshotState = options.testHooks?.onSnapshotState;
  const snapshot =
    onSnapshotState === undefined ? undefined : yield* Ref.make(emptySnapshotState());
  if (snapshot !== undefined) onSnapshotState?.(Ref.get(snapshot));
  const lastTurnRoute = yield* Ref.make<{
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  } | null>(null);
  const wakeBuffer = yield* Ref.make<Array<EffectAcpSchema.SessionNotification>>([]);
  const noWakeReports = {
    reports: new Map<string, BackgroundWorkReport>(),
    offered: new Set<string>(),
  };
  const wakeReports = yield* Ref.make<{
    readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
    readonly offered: ReadonlySet<string>;
  }>(noWakeReports);
  const continuationRequested = yield* Ref.make(false);
  const continuationGeneration = yield* Ref.make(0);
  const continuationPermit = yield* Semaphore.make(1);
  const continuationClosed = yield* Ref.make(false);
  // Quarantine stopped-run events so they cannot wake or attach to later runs.
  const stoppedRunQuarantine = yield* Ref.make(false);
  // Tools of interrupted turns, kept for the whole native session: their late or repeated end must
  // neither wake the thread nor project into a later run.
  const interruptedToolCallIds = yield* Ref.make<{
    readonly sessionId: string;
    readonly ids: ReadonlySet<string>;
  } | null>(null);
  // Native subagents can outlive interrupts; carry lineage forward to finish their original turn items.
  const carryoverSubagents = yield* Ref.make<AcpCarryoverSubagents | null>(null);
  const handledBackgroundTaskIdsInActiveTurn = yield* Ref.make<ReadonlySet<string>>(new Set());
  const midTurnUnreportedCompletedTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Grok re-prompts on stale monitor notices; suppress output until a genuine terminal or app turn.
  const suppressPostSettleMonitorPrompt = yield* Ref.make(false);
  const runningBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Background command task id → the completed turn that owns its row. Ended commands stay,
  // bounded, so a later authoritative terminal still corrects the row on its run.
  const detachedBackgroundCommands = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(new Map());
  // Tombstones prevent mid-stream exit_code 0 and stale monitor events from resurrecting ended tasks.
  const endedBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
  // openSession configures the session itself; a late setup that lands
  // first waits here and is adopted once that configuration is in place.
  const lateSessionSetup: {
    openSessionConfigured: boolean;
    pending: Effect.Effect<void> | null;
  } = { openSessionConfigured: false, pending: null };

  const nativeLogging = options.nativeLogging?.(input.threadId);
  const promptInactivityTimeoutMillis =
    flavor.promptInactivityTimeout === undefined
      ? undefined
      : Duration.toMillis(flavor.promptInactivityTimeout);

  // Own failed startup too, before the facade can register protocol-level shutdown.
  yield* Effect.addFinalizer(() =>
    cell.runtimeScope === undefined
      ? Effect.void
      : Scope.close(cell.runtimeScope, Exit.void).pipe(Effect.ignore),
  );

  const lastCapturedProposedPlan = yield* Ref.make<{
    readonly nativeTurnId: string;
    readonly markdown: string;
    readonly planId: OrchestrationV2PlanArtifact["id"];
  } | null>(null);

  const textEmissionPermit = yield* Semaphore.make(1);

  return {
    embeddedTerminalsByToolCallId,
    toolCallIdsByAgentTerminalId,
    agentTerminalsById,
    steerInjections,
    lastPublishedCatalogKey,
    sessionConfigurationPublishPermit,
    activeSessionSetup,
    agentRequests,
    completedCompactionIds,
    compactionMarkers,
    deliveredAppContext,
    activeTurn,
    runtimeCallbackGenerationCounter,
    runtimeCallbackGeneration,
    runtimeTeardownState,
    runtimeCallbackPermit,
    nativeResponseAcknowledgements,
    emitNativeResponseLifecycle,
    wakeReports,
    detachedBackgroundCommands,
    endedBackgroundTaskIds,
    runningBackgroundTaskIds,
    events,
    activeSessionId,
    activeSelection,
    providerThreadByNativeSessionId,
    contextUsageBySessionId,
    nativeMetadataBySessionId,
    promptInactivityTimeoutMillis,
    runtimeRestartRequired,
    unreadToolCalls,
    nativeLogging,
    stoppedRunQuarantine,
    interruptedToolCallIds,
    lastCapturedProposedPlan,
    snapshot,
    textEmissionPermit,
    sessionScope,
    carryoverSubagents,
    trailingTranscriptDrains,
    midTurnUnreportedCompletedTaskIds,
    handledBackgroundTaskIdsInActiveTurn,
    plansBySessionId,
    loadingSessionId,
    continuationPermit,
    continuationClosed,
    continuationRequested,
    lastTurnRoute,
    continuationGeneration,
    suppressPostSettleMonitorPrompt,
    wakeBuffer,
    advertisedCommandNames,
    pendingRuntimeRequests,
    activeInteractionMode,
    nativeBuildConfigurationBySessionId,
    lateSessionSetup,
    nextElicitationOrdinal,
    deliveredInstructions,
    restoredInstructionSessions,
    noWakeReports,
    configuredModes,
    compactsContext,
    initialSessionActivationFailure,
    configuredRuntimeMode,
    runtimeTransitionPermit,
  };
}

interface AcpAdapterContext {
  readonly options: AcpAdapterV2Options;
  readonly flavor: AcpAdapterV2Flavor;
  readonly driver: ProviderDriverKind;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly agentScope: AgentScopeShape;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
  readonly isWindows: boolean;
  readonly workingDirectory: string;
  readonly pooled: boolean;
  readonly continuationRequests: AcpAdapterV2Options["continuationRequests"];
  readonly readMcpContext: (threadId: ThreadId | null) => Effect.Effect<AcpMcpContext>;
}

export interface AcpSessionContext {
  readonly adapter: AcpAdapterContext;
  readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  readonly state: ReturnType<typeof allocateAcpSessionState> extends Generator<
    unknown,
    infer State,
    unknown
  >
    ? State
    : never;
  readonly cell: AcpSessionCell;
  readonly ops: AcpOps;
  readonly register: (operations: Partial<AcpOps>) => void;
}

export function* makeAcpSessionContext(
  adapter: AcpAdapterContext,
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
) {
  const cell = new AcpSessionCell();
  const sessionAdapter: AcpAdapterContext = {
    ...adapter,
    readMcpContext: (threadId) =>
      adapter
        .readMcpContext(threadId)
        .pipe(
          Effect.map((context) =>
            cell.httpMcpDisabled && context.httpServers.length > 0
              ? { ...context, httpServers: [] }
              : context,
          ),
        ),
  };
  const state = yield* allocateAcpSessionState(sessionAdapter, input, cell);
  const registered: Partial<AcpOps> = {};
  const ops = new Proxy(registered, {
    get(target, name: string | symbol) {
      if (!Object.hasOwn(target, name)) {
        throw new Error(`ACP session operation "${String(name)}" has not been registered`);
      }
      return Reflect.get(target, name);
    },
  }) as AcpOps;
  return {
    adapter: sessionAdapter,
    input,
    state,
    cell,
    ops,
    register(operations) {
      Object.assign(registered, operations);
    },
  } satisfies AcpSessionContext;
}

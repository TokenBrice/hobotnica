import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalOption,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderUserInputAnswers,
  RuntimeMode,
  ThreadTokenUsageSnapshot,
  ThreadId,
} from "@hobotnica/contracts";
import type { SelfInvocation } from "@hobotnica/shared/nodeRuntime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { AcpSessionModeState, AcpToolCallState } from "./runtimeModel.ts";
import type { AcpPermissionDisposition } from "./clientPolicy.ts";
import type { ElicitationQuestionForm } from "./elicitationForm.ts";
import type {
  AcpSessionRuntimeEvent,
  AcpSessionRuntimeOptions,
  AcpSessionRuntimeShape,
  AcpSessionRuntimeStartResult,
  AcpSharedPoolConnection,
} from "./acpRuntimeTypes.ts";
import type * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import type { BackgroundWork } from "@hobotnica/provider-core/server/notification";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";

export interface AcpAdapterV2RuntimeInput {
  readonly sharedPool?: AcpSharedPoolConnection;
  readonly cwd: string;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly resumeSessionId?: string;
  readonly interruptPromptOnCancel?: boolean;
  readonly sessionMeta?: NonNullable<AcpSessionRuntimeOptions["sessionMeta"]>;
  readonly clientCapabilities: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: AcpSessionRuntimeOptions["clientInfo"];
  readonly requestLogger?: NonNullable<AcpSessionRuntimeOptions["requestLogger"]>;
  readonly stderrLogger?: NonNullable<AcpSessionRuntimeOptions["stderrLogger"]>;
  readonly protocolLogging: NonNullable<AcpSessionRuntimeOptions["protocolLogging"]>;
  readonly onTermination: NonNullable<AcpSessionRuntimeOptions["onTermination"]>;
  readonly onOutgoingResponseFailure?: AcpSessionRuntimeOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: AcpSessionRuntimeOptions["onOutgoingResponse"];
  readonly onIncomingRequest?: AcpSessionRuntimeOptions["onIncomingRequest"];
  readonly onUndecodableNotification?: AcpSessionRuntimeOptions["onUndecodableNotification"];
  readonly toolOutlivesPrompt?: NonNullable<AcpSessionRuntimeOptions["toolOutlivesPrompt"]>;
}

export type AcpAdapterV2NativeLogging = Pick<
  AcpSessionRuntimeOptions,
  "requestLogger" | "protocolLogging" | "stderrLogger"
>;

export interface AcpAdapterV2UserInputRequest {
  readonly nativeItemId: string;
  readonly nativeRequestId: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}

export interface AcpAdapterV2ExtensionContext {
  readonly runtime: AcpSessionRuntimeShape;
  readonly reportProviderRetry: (input: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) => Effect.Effect<void>;
  readonly finishSubagent: (notice: {
    readonly sessionId: string;
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) => Effect.Effect<void>;
  readonly applyBackgroundTaskMutation: (mutation: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly output?: string;
    readonly report?: BackgroundWork;
  }) => Effect.Effect<void>;
  /** For compactions reported outside ACP `compaction_update`. */
  readonly markSessionCompacted: (sessionId: string) => Effect.Effect<void>;
  /**
   * For agents that hold `session/prompt` past their foreground work on ACP v1. An idle settles
   * the run only after a `running` report during it, so an earlier prompt's idle cannot.
   */
  readonly reportForegroundWork: (notice: {
    readonly sessionId: string;
    readonly state: "running" | "idle";
  }) => Effect.Effect<void>;
  readonly requestUserInput: (
    input: AcpAdapterV2UserInputRequest,
    requestContext: EffectAcpProtocol.AcpRequestContext,
  ) => Effect.Effect<
    {
      readonly acknowledgeNativeResponse: Effect.Effect<void, EffectAcpErrors.AcpError>;
      readonly answers: ProviderUserInputAnswers | null;
    },
    EffectAcpErrors.AcpError
  >;
  readonly captureProposedPlan: (input: { readonly planMarkdown: string }) => Effect.Effect<void>;
  readonly lastProposedPlanMarkdown: Effect.Effect<string | undefined>;
}

export interface AcpAdapterV2Flavor {
  readonly buildAttachmentPrompt?: (input: {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
  }) => Effect.Effect<ReadonlyArray<EffectAcpSchema.ContentBlock>, EffectAcpErrors.AcpError>;
  readonly promptFailure?: (cause: unknown) => OrchestrationV2ProviderFailure;
  /** Overrides the failure message for an unfinished stop reason such as `max_tokens`. */
  readonly unfinishedStopMessage?: (
    stopReason: EffectAcpSchema.StopReason | null | undefined,
  ) => string | undefined;
  /**
   * Fails a `cancelled` stop the user did not ask for, from the reply text the turn streamed.
   * Returning undefined keeps it a plain cancellation.
   */
  readonly unsolicitedCancelFailure?: (
    assistantText: string,
  ) => OrchestrationV2ProviderFailure | undefined;
  /**
   * Waits before a turn's first `session/prompt`. A Stop or session close during the wait ends the
   * turn as interrupted, and a runtime exit fails it, without sending the prompt. Not compatible
   * with `steersWithPrompt`: a steer would be sent while the turn's own prompt is still held.
   */
  readonly awaitPromptAdmission?: Effect.Effect<void>;
  /** The flavor's runtime refuses a version the policy rates broken when it starts. */
  readonly checksVersionAtHandshake?: boolean;
  /** Prefer session/resume when the agent also offers session/load. */
  readonly preferResumeSession?: boolean;
  /**
   * Detects hidden failures and completed replies on silent prompts. Steers pass the first
   * prompt's check so the provider can consider evidence from the whole turn.
   */
  readonly watchPromptOutcome?: (
    sessionId: string,
    turnStart?: PromptOutcomeCheck,
  ) => Effect.Effect<PromptOutcomeCheck>;
  readonly requiresSignIn?: (cause: unknown) => boolean;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly mcpOverHttp?: boolean;
  /**
   * The agent lists only core Hobotnica tools and reaches the rest through `tool_search` and
   * `tool_call`. Unset lists every tool, for agents that defer or trim tools themselves.
   */
  readonly mcpToolExposure?: "deferred-proxy";
  readonly sharedPool?: (
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) => AcpSharedPoolConnection;
  /** Extract provider-specific context usage while preserving the original session update. */
  readonly extractContextUsage?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => ThreadTokenUsageSnapshot | undefined;
  readonly onAvailableCommandsUpdate?: (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
  ) => Effect.Effect<void>;
  readonly onSessionConfigurationUpdate?: (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    modeState: AcpSessionModeState | undefined,
    modelState: EffectAcpSchema.SessionModelState | null | undefined,
    options?: { readonly lastCatalogKey?: string | null },
  ) => Effect.Effect<string | null | void>;
  readonly onUrlElicitation?: (input: {
    readonly elicitationId: string;
    readonly url: string;
    readonly message: string;
  }) => Effect.Effect<boolean>;
  /**
   * The adapter applies the schema's `required` list to the returned form, so `respond` gets no
   * entry for a single choice the user skipped and leaves that field out of its content.
   */
  readonly extractElicitationForm?: (
    request: EffectAcpSchema.CreateElicitationRequest,
  ) => ElicitationQuestionForm | undefined;
  readonly retryWithoutHttpMcpOnStartupError?: (error: EffectAcpErrors.AcpError) => boolean;
  readonly withRuntimeStartup?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly makeRuntime: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntimeShape,
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly customModels?: ReadonlyArray<string>;
  readonly resolveModelId?: (selection: ModelSelection) => string | undefined;
  readonly getModelContextWindow?: (
    selection: ModelSelection,
    session: AcpSessionRuntimeStartResult,
    reportedMaxTokens?: number,
  ) => number | undefined;
  readonly applyModelSelection?: (input: {
    readonly runtime: AcpSessionRuntimeShape;
    readonly startResult: AcpSessionRuntimeStartResult;
    readonly modelSelection: ModelSelection;
    /**
     * The last model write failed and may still land late, so a model that looks current
     * is sent again.
     */
    readonly modelWriteUnconfirmed: boolean;
  }) => Effect.Effect<string | undefined, EffectAcpErrors.AcpError>;
  /**
   * Model-selection option ids `applyModelSelection` sets itself under a
   * native id, which the generic option loop then skips (Kiro's
   * `reasoningEffort` is its `effortLevel`).
   */
  readonly ownedModelOptionIds?: ReadonlyArray<string>;
  readonly sessionModeForPolicy?: (
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) => string | undefined;
  /**
   * The mode the agent runs when asked for `modeId`, for flavors whose runtime maps a mode
   * on write (Antigravity runs `yolo` in `default`). The policy mode is written and verified
   * as this native mode.
   */
  readonly nativeSessionMode?: (
    modeId: string,
    modeState: AcpSessionModeState | undefined,
  ) => string;
  /**
   * The runtime mode a native session mode grants, for flavors whose modes are permission levels.
   * A picked mode this does not place within the thread's runtime mode is not applied.
   */
  readonly runtimeModeForSessionMode?: (modeId: string) => RuntimeMode | undefined;
  readonly clientFileSystem?: {
    /** `extraRoots` are the thread's other folders, which the agent may read and write like `cwd`. */
    readonly readTextFile: (
      request: EffectAcpSchema.ReadTextFileRequest,
      cwd: string | null,
      extraRoots: ReadonlyArray<string>,
    ) => Effect.Effect<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError>;
    readonly writeTextFile?: (
      request: EffectAcpSchema.WriteTextFileRequest,
      cwd: string | null,
      extraRoots: ReadonlyArray<string>,
    ) => Effect.Effect<EffectAcpSchema.WriteTextFileResponse, EffectAcpErrors.AcpError>;
  };
  readonly extractPermissionQuestion?: (request: EffectAcpSchema.RequestPermissionRequest) =>
    | {
        readonly question: OrchestrationV2UserInputQuestion;
        readonly respond: (
          answers: ProviderUserInputAnswers,
        ) => EffectAcpSchema.RequestPermissionResponse | undefined;
      }
    | undefined;
  /** Grok Auto asks only about classifier refusals; T3 policy must not auto-approve them. */
  readonly permissionDisposition?: (
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => AcpPermissionDisposition;
  readonly approvalOptions?: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => ReadonlyArray<ProviderApprovalOption>;
  /** Options T3 may answer with; the rest (e.g. Devin's bypass-permissions plan exit) are never sent. */
  readonly answerablePermissionOptions?: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => ReadonlyArray<EffectAcpSchema.PermissionOption>;
  readonly onSessionEvent?: (event: AcpSessionRuntimeEvent, cwd: string) => Effect.Effect<void>;
  readonly subagentsIdleOnTurnCompletion?: boolean;
  /**
   * Reports active native launches, including idle children that woke again. Settlement checks
   * also idle running launches absent from the result. Wake checks only reopen proven activity.
   */
  readonly subagentsOutlivingPrompt?: (input: {
    readonly sessionId: string;
    readonly nativeTaskIds: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlyArray<string>>;
  /**
   * Reads projected timeline entries for a subagent whose provider writes child work to a local
   * transcript instead of streaming child ACP notifications. Called periodically while active and
   * once more with `finalize: true` before transitioning the subagent to a terminal or idle state.
   */
  readonly readSubagentTranscript?: (input: {
    readonly sessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId: string | null;
    readonly launch: { readonly title: string | null; readonly prompt: string };
    readonly siblings: ReadonlyArray<{
      readonly nativeTaskId: string;
      readonly title: string | null;
      readonly prompt: string;
    }>;
    readonly finalize: boolean;
    /** The root session's options, for mapping a reported model onto an offered one. */
    readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
    /** What the previous read returned as `executedModels`. */
    readonly executedModels: ReadonlyMap<string, AcpSubagentExecutedModel>;
  }) => Effect.Effect<AcpSubagentTranscript>;
  readonly supportsCompaction?: boolean;
  /** Sends `/compact` as a prompt, only to sessions whose advertised commands include `compact`. */
  readonly compactViaAdvertisedCommand?: boolean;
  /**
   * Native steering: `send` queues a message into the running turn and returns the
   * agent's id for it, which `injectedSteerId` reads from the update that delivers it.
   * No id means the running turn reads the message once the agent accepts it.
   */
  readonly steering?: {
    readonly send: (
      runtime: AcpSessionRuntimeShape,
      sessionId: string,
      text: string,
      images: ReadonlyArray<EffectAcpSchema.ContentBlock>,
    ) => Effect.Effect<string | undefined, EffectAcpErrors.AcpError>;
    readonly injectedSteerId?: (
      notification: EffectAcpSchema.SessionNotification,
    ) => string | undefined;
  };
  /**
   * Steers with another `session/prompt` while one runs: the agent answers the running prompt
   * `end_turn` and carries the turn on under the new one, leaving its tools and subagents alone.
   */
  readonly steersWithPrompt?: (
    initializeResult: AcpSessionRuntimeStartResult["initializeResult"],
  ) => boolean;
  readonly runtimeHarness?: string;
  /** The agent's name in user-facing failure text; defaults to `runtimeHarness`, then the driver. */
  readonly displayName?: string;
  readonly registerExtensions?: (
    context: AcpAdapterV2ExtensionContext,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly extractSubagentUpdate?: (
    toolCall: AcpToolCallState,
  ) => AcpAdapterV2SubagentUpdate | undefined;
  readonly normalizeToolCall?: (toolCall: AcpToolCallState) => AcpToolCallState;
  readonly extractProposedPlanMarkdown?: (toolCall: AcpToolCallState) => string | undefined;
  readonly extractBackgroundTaskId?: (toolCall: AcpToolCallState) => string | undefined;
  /** Distinguishes commands from monitors when lifecycle notifications omit their kind. */
  readonly isBackgroundCommandTool?: (toolCall: AcpToolCallState) => boolean;
  readonly extractBackgroundToolMutation?: (text: string) => ReadonlyArray<{
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly appendOutput: string;
  }>;
  readonly extractSubagentEndNotice?: (text: string) =>
    | {
        readonly childSessionId: string;
        readonly status: "completed" | "failed";
      }
    | undefined;
  readonly extractBackgroundTaskCompletion?: (toolCall: AcpToolCallState) => ReadonlyArray<{
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly appendOutput: string;
  }>;
  readonly isPersistentBackgroundTool?: (toolCall: AcpToolCallState) => boolean;
  /**
   * A tool the agent goes on running after its prompt ends, and reports on by itself when the
   * tool ends. With `deferFinalizeForBackgroundWork`, the turn stays open until then.
   */
  readonly toolOutlivesPrompt?: (toolCall: AcpToolCallState) => boolean;
  /**
   * Finalize a settled turn held only by running commands once the session has been silent for
   * `timeout`, so a command that never reports back cannot leave the thread in Working forever.
   * Other holds (questions, schedules, subagents) keep the turn open as before.
   */
  readonly postSettleCommandHold?: {
    readonly timeout: Duration.Input;
    readonly isCommand: (toolCall: AcpToolCallState) => boolean;
  };
  readonly isProviderWakeNotification?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => boolean;
  readonly deferFinalizeForBackgroundWork?: AcpNegotiatedFlag;
  /**
   * Every model reply ends with `usage_update`, also the ones the agent starts with no prompt
   * open. A turn that ends on the deferred finalize waits for it instead of the short debounce.
   */
  readonly replyEndsWithUsageUpdate?: boolean;
  /**
   * True when the agent has a queued wake or in-flight reply that has not streamed yet (for
   * example, a second background task finished while the first wake's reply was running).
   * Checked before finalizing a settled prompt or its deferred debounce, so the turn waits
   * through `ACP_OPEN_REPLY_QUIET_LIMIT` instead of closing early.
   */
  readonly hasPendingReply?: (sessionId: string) => Effect.Effect<boolean>;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Interrupt the local prompt fiber before `session/cancel` (Grok wedged prompts). */
  readonly interruptPromptOnCancel?: boolean;
  /**
   * The agent's PromptResponse.usage counters read per-turn. The ACP spec
   * leaves usage semantics open, so this stays unset until proven live.
   */
  readonly reportsPerTurnPromptUsage?: boolean;
  /** Antigravity 1.5+ usage: inputTokens leaves out cachedReadTokens, while outputTokens already includes thoughtTokens. */
  readonly geminiPromptUsage?: boolean;
  /**
   * Fails a dispatched prompt after this long with no update for its session while no
   * agent request, tool or subagent is open, and replaces the agent before the next turn.
   */
  readonly promptInactivityTimeout?: Duration.Input;
  /** Grok can retain task_already_running until process exit. */
  readonly restartRuntimeAfterInterrupt?: boolean;
  readonly terminateRuntimeProcessGroupOnInterrupt?: boolean;
  readonly preserveRuntimeOnSettledInterrupt?: boolean;
  readonly enablePostSettleContinuation?: AcpNegotiatedFlag;
  /** Set only if every background task and tool call ends with the agent process, so idle release waits for them. */
  readonly backgroundTasksEndWithProcess?: true;
  /** A native request after prompt settlement starts a continuation before it is handled. */
  readonly wakeOnDetachedRequest?: boolean;
  /**
   * Grok CLI currently accepts and vision-processes image blocks while still
   * reporting the capability as false; without this override, screenshot turns
   * fail before `session/prompt`.
   */
  readonly supportsImagePrompts?: boolean;
  readonly sessionInstructions?: {
    readonly text: string;
    readonly appendsSystemPrompt: (initializeResult: EffectAcpSchema.InitializeResponse) => boolean;
  };
}

/**
 * A flavor flag that is either fixed, or read from the agent's `initialize` result for
 * agents identified only there, such as one launched through a wrapper command.
 */
export type AcpNegotiatedFlag =
  | boolean
  | ((initializeResult: EffectAcpSchema.InitializeResponse) => boolean);

export interface AcpAdapterV2SubagentUpdate {
  readonly nativeTaskId: string;
  readonly prompt: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly status:
    | "pending"
    | "running"
    | "idle"
    | "completed"
    | "failed"
    | "interrupted"
    | "cancelled";
  readonly childSessionId: string | null;
  readonly result: string | null;
  readonly suppressNormalTool?: boolean;
}

/** The model and options the agent reported a subagent step ran on. */
export interface AcpSubagentExecutedModel {
  readonly model: string;
  readonly options?: ModelSelection["options"];
}

export interface AcpSubagentTranscript {
  readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
  /** What each child last ran on, by child key; a later read sees it even once its steps scroll out. */
  readonly executedModels?: ReadonlyMap<string, AcpSubagentExecutedModel> | undefined;
  /**
   * What the whole subagent ran on, when the flavor can name one model for all its children;
   * null once its children are known to disagree, which returns it to its launch selection.
   */
  readonly executedModel?: AcpSubagentExecutedModel | null | undefined;
  /**
   * True when local records positively prove every detached child launched by this subagent has
   * finished (reported to its parent, been killed, or parked), so it can go `idle` mid-turn.
   */
  readonly settled?: boolean | undefined;
}

export type AcpSubagentTranscriptEntry = (
  | {
      readonly kind: "reasoning";
      readonly itemId: string;
      readonly text: string;
      readonly status: "running" | "completed";
      readonly title?: string | null | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "tool";
      readonly itemId: string;
      readonly toolCall: AcpToolCallState;
      readonly projectedStatus?: "interrupted" | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "assistant_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "user_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "error";
      readonly itemId: string;
      readonly message: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
) & {
  /** Names the transcript an entry came from when one subagent call runs several children. */
  readonly childKey?: string | undefined;
};

export interface SnapshotMessageState {
  readonly order: Array<string>;
  readonly messages: Map<string, OrchestrationV2ConversationMessage>;
  /** Messages loaded from thought chunks; `messages` stores them as assistant text. */
  readonly reasoningIds: ReadonlySet<OrchestrationV2ConversationMessage["id"]>;
  loadingRole: "user" | "assistant" | "thought" | null;
  loadingMessageId: string | null;
  loadingIndex: number;
}

export interface AcpAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly flavor: AcpAdapterV2Flavor;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: (threadId: ThreadId) => AcpAdapterV2NativeLogging;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly testHooks?: {
    readonly onSnapshotState?: (read: Effect.Effect<SnapshotMessageState>) => void;
    readonly onDeferredFinalizeScheduled?: (debounce: Duration.Input) => Effect.Effect<void>;
    readonly afterPromptWireSettled?: () => Effect.Effect<void>;
    readonly afterPromptSettledWithBackgroundWork?: () => Effect.Effect<void>;
    readonly onNativeResponseLifecycle?: (event: {
      readonly generation?: number;
      readonly requestId?: string;
      readonly type:
        | "admission_rejected"
        | "failed"
        | "late_noop"
        | "registered"
        | "removed"
        | "timer_exited"
        | "timer_started"
        | "watcher_exited"
        | "watcher_started";
    }) => Effect.Effect<void>;
  };
}

export interface AcpPromptOutcomeFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
  /** The native session can carry on: the turn resends this prompt once before failing. */
  readonly resumeWith?: string;
}

export type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: { readonly retired?: boolean; readonly streamedReply?: string },
) => Effect.Effect<AcpPromptOutcomeFailure | "completed" | undefined>;

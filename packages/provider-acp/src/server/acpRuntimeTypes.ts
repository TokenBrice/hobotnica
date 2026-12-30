import type * as Cause from "effect/Cause";
import type * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type * as EffectAcpClient from "effect-acp/client";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type {
  AcpLinuxCgroupController,
  AcpPosixProcessTreeController,
  AcpProcessGroupTerminationError,
} from "./acpProcessTree.ts";
import type {
  AcpParsedSessionEvent,
  AcpSessionModeState,
  AcpToolCallState,
} from "./runtimeModel.ts";

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
  readonly shell?: false;
}

export type AcpMcpTransport = "acp" | "http" | "stdio";
/** How the latest session setup attached MCP servers; `none` when it passed none. */
export type AcpSessionMcpTransport = AcpMcpTransport | "none";

export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
}

export type AcpSessionRuntimeEvent =
  | AcpParsedSessionEvent
  | AcpSessionEventStreamBarrier
  | {
      readonly _tag: "ConnectionTerminated";
      readonly error: EffectAcpErrors.AcpError;
    }
  | {
      // A session/load response that arrived after replay idle replaced the
      // provisional setup; its config/mode events were emitted just before.
      readonly _tag: "SessionSetupAdopted";
      readonly result: AcpSessionRuntimeStartResult;
    };

interface AcpSessionOptions {
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly resumeMethod?: "load" | "resume";
  readonly sessionLoadTimeout?: Duration.Input;
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  // Treat replay going quiet as loaded, for agents whose session/load may never reply.
  readonly sessionLoadReplayIdleReadiness?: boolean;
  readonly interruptPromptOnCancel?: boolean;
  readonly cancelMeta?: EffectAcpSchema.CancelNotification["_meta"];
  readonly initializeMeta?: EffectAcpSchema.InitializeRequest["_meta"];
  readonly ownDetachedProcessGroup?: boolean;
  readonly ownDescendantProcessGroups?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly windowsProcessTreeTerminator?: (
    pid: number,
  ) => Effect.Effect<void, AcpProcessGroupTerminationError>;
  readonly posixProcessTreeController?: AcpPosixProcessTreeController;
  readonly linuxCgroupController?: AcpLinuxCgroupController | null;
  readonly cancelBehavior?: "interrupt" | "wait-for-prompt";
  readonly cancelTimeout?: Duration.Input;
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
  readonly authMethodId?: string;
  /** Authenticate before opening: Antigravity selects its credential source from the method. */
  readonly authenticateEagerly?: boolean;
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Sent on every session/new, load, resume and fork; omitting them clears an agent's stored roots. */
  readonly additionalDirectories?: ReadonlyArray<string>;
  /** The thread's other folders, sent the same way when the agent advertises the capability. */
  readonly extraRoots?: ReadonlyArray<string>;
  /** Session `_meta`, chosen from the negotiated agent before each session setup or activation. */
  readonly sessionMeta?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
  ) => EffectAcpSchema.NewSessionRequest["_meta"] | undefined;
  readonly transformStdout?: EffectAcpClient.AcpClientOptions["transformStdout"];
  readonly transformSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
  /** Literal secrets from the spawn environment, redacted from stderr excerpts. */
  readonly sensitiveValues?: ReadonlyArray<string>;
  /** Receives each non-empty stderr line after `sensitiveValues` and home paths are redacted. */
  readonly stderrLogger?: (line: string) => Effect.Effect<void, never>;
  /** Redact secrets before logging. Failure closes the runtime. */
  readonly onStderr?: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Disable only for non-interactive discovery that must surface auth-required immediately. */
  readonly authenticateOnAuthRequired?: boolean;
  readonly onInitialized?: (
    result: EffectAcpSchema.InitializeResponse,
  ) => Effect.Effect<void, never>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
  readonly onIncomingRequest?: EffectAcpClient.AcpClientOptions["onIncomingRequest"];
  readonly onTermination?: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly onOutgoingResponseFailure?: EffectAcpClient.AcpClientOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: EffectAcpClient.AcpClientOptions["onOutgoingResponse"];
  readonly onUndecodableNotification?: EffectAcpClient.AcpClientOptions["onUndecodableNotification"];
  /** Unadvertised model IDs accepted by the config option; the agent validates them. */
  readonly customModels?: ReadonlyArray<string>;
  /** A call the agent goes on reporting after its prompt ends; others are forgotten with it. */
  readonly toolOutlivesPrompt?: (toolCall: AcpToolCallState) => boolean;
}

export interface AcpSessionRuntimeOptions extends AcpSessionOptions {
  readonly spawn: AcpSpawnInput;
  readonly sharedPool?: AcpSharedPoolConnection;
}

export type AcpSessionRuntimeMakeOptions =
  | AcpSessionRuntimeOptions
  | (AcpSessionOptions & {
      readonly sharedPool: AcpSharedPoolConnection;
      readonly spawn?: AcpSpawnInput;
    });

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
}

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly sessionSetupResult:
    | EffectAcpSchema.ForkSessionResponse
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse;
  readonly modelConfigId: string | undefined;
}

export interface AcpSessionActivationOptions {
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
}

export interface AcpSessionRuntimeShape {
  readonly handleRequestPermission: EffectAcpClient.AcpClient["Service"]["handleRequestPermission"];
  readonly handleElicitation: EffectAcpClient.AcpClient["Service"]["handleElicitation"];
  readonly handleMcpConnect: EffectAcpClient.AcpClient["Service"]["handleMcpConnect"];
  readonly handleMcpMessage: EffectAcpClient.AcpClient["Service"]["handleMcpMessage"];
  readonly handleMcpDisconnect: EffectAcpClient.AcpClient["Service"]["handleMcpDisconnect"];
  /** Absent before the first session setup and on runtimes that do not track it. */
  readonly mcpTransport?: Effect.Effect<AcpSessionMcpTransport | undefined>;
  readonly handleMcpNotification: EffectAcpClient.AcpClient["Service"]["handleMcpNotification"];
  readonly handleReadTextFile: EffectAcpClient.AcpClient["Service"]["handleReadTextFile"];
  readonly handleWriteTextFile: EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"];
  readonly handleCreateTerminal: EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"];
  readonly handleTerminalOutput: EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"];
  readonly handleTerminalWaitForExit: EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"];
  readonly handleTerminalKill: EffectAcpClient.AcpClient["Service"]["handleTerminalKill"];
  readonly handleTerminalRelease: EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"];
  readonly handleSessionUpdate: EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"];
  readonly handleElicitationComplete: EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"];
  readonly handleUnknownExtRequest: EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"];
  readonly handleUnknownExtNotification: EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"];
  readonly handleExtRequest: EffectAcpClient.AcpClient["Service"]["handleExtRequest"];
  readonly handleExtNotification: EffectAcpClient.AcpClient["Service"]["handleExtNotification"];
  /** Reads capabilities without authentication, session creation, or MCP startup. */
  readonly initialize: () => Effect.Effect<
    EffectAcpSchema.InitializeResponse,
    EffectAcpErrors.AcpError
  >;
  readonly authenticate?: (methodId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly start: () => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly getEvents: () => Stream.Stream<AcpSessionRuntimeEvent, never>;
  readonly drainEvents: Effect.Effect<void>;
  readonly getModeState: Effect.Effect<AcpSessionModeState | undefined>;
  readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly loadSession: (
    sessionId: string,
    options?: AcpSessionActivationOptions,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly resumeSession: (
    sessionId: string,
    options?: AcpSessionActivationOptions,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly forkSession: (
    sessionId: string,
    options?: AcpSessionActivationOptions,
    meta?: NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]>,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly closeSession: (
    sessionId?: string,
  ) => Effect.Effect<EffectAcpSchema.CloseSessionResponse, EffectAcpErrors.AcpError>;
  readonly deleteSession: (
    sessionId: string,
  ) => Effect.Effect<EffectAcpSchema.DeleteSessionResponse, EffectAcpErrors.AcpError>;
  readonly listProviders: Effect.Effect<
    EffectAcpSchema.ListProvidersResponse,
    EffectAcpErrors.AcpError
  >;
  readonly setProvider: (
    provider: EffectAcpSchema.SetProviderRequest,
  ) => Effect.Effect<EffectAcpSchema.SetProviderResponse, EffectAcpErrors.AcpError>;
  readonly disableProvider: (
    providerId: string,
  ) => Effect.Effect<EffectAcpSchema.DisableProviderResponse, EffectAcpErrors.AcpError>;
  readonly logout: Effect.Effect<EffectAcpSchema.LogoutResponse, EffectAcpErrors.AcpError>;
  /**
   * options.dispatched settles when cancel can target this prompt. options.released lets the
   * next prompt go out while this one's response is still held; it still resolves this call.
   */
  readonly prompt: (
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    options?: {
      readonly dispatched?: Deferred.Deferred<void>;
      readonly released?: Deferred.Deferred<void>;
      /** This prompt steers the running turn instead of starting a new one. */
      readonly steer?: boolean;
      readonly onUsage?: (sample: AcpSidebandPromptUsage) => void;
    },
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly flushPromptUsage?: () => void;
  readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly terminateProcessGroup?: Effect.Effect<void, AcpProcessGroupTerminationError>;
  readonly setMode: (
    modeId: string,
  ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
  readonly setSessionModel: (
    modelId: string,
    meta?: EffectAcpSchema.SetSessionModelRequest["_meta"],
  ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
  /**
   * Writes a session configuration option. A select value the option does
   * not list is refused unless `allowUnlistedValue` is set, for agents that
   * take any value and judge it themselves (a custom model id the agent
   * does not list).
   */
  readonly setConfigOption: (
    configId: string,
    value: string | boolean,
    options?: {
      readonly allowUnlistedValue?: boolean;
      /** Sends the write even when the cached value already matches it. */
      readonly resendCurrentValue?: boolean;
    },
  ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
  readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly request: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
  readonly notify: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
}

export interface AcpSidebandPromptUsage {
  readonly usage: EffectAcpSchema.Usage;
  readonly complete: boolean;
}

export interface AcpPromptUsageTracker {
  readonly awaitEnd: Effect.Effect<boolean>;
  readonly finish: (joined: boolean) => AcpSidebandPromptUsage | undefined;
}

export interface AcpPoolSideband {
  readonly onFrame: (frame: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** A dropped frame cannot satisfy readiness or admission. */
  readonly skipMalformedFrames?: boolean;
  readonly beginPromptUsage?: (
    sessionId: string,
    promptId: string,
  ) => AcpPromptUsageTracker | undefined;
  readonly awaitSlotReady?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly awaitSessionAdmitted?: (
    sessionId: string,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly canResume?: (sessionId: string) => boolean;
  /** True when the slot must stop taking new leases. */
  readonly abandon?: (sessionId: string) => Effect.Effect<boolean>;
}

export interface AcpSharedPoolKey {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly neutralSpawnCwd: string;
  readonly stateHome: string;
  readonly instanceOnlyEnv: Readonly<NodeJS.ProcessEnv>;
  readonly credentialsGeneration: string | number;
  readonly permissionPolicyKey: string;
  readonly overlayHash: string;
  readonly sideband?: {
    /** Change this when the FD 3 protocol or admission rules change. */
    readonly compatibilityKey: string;
    readonly make: () => AcpPoolSideband;
  };
}

type AcpPoolLeaseCallbacks = Pick<
  AcpSessionRuntimeOptions,
  | "onIncomingRequest"
  | "onOutgoingResponse"
  | "onOutgoingResponseFailure"
  | "onUndecodableNotification"
  | "protocolLogging"
  | "transformSessionUpdate"
>;

export interface AcpPoolLeaseInput {
  readonly initialize: EffectAcpSchema.InitializeRequest;
  readonly resumeSessionId?: string;
  readonly options: AcpPoolLeaseCallbacks;
  readonly onTermination: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
}

type AcpPoolClient = EffectAcpClient.AcpClient["Service"];

export interface PooledAcpSessionLease {
  readonly client: Omit<AcpPoolClient, "agent"> & {
    readonly agent: Omit<AcpPoolClient["agent"], "listSessions">;
  };
  readonly beginPromptUsage?: NonNullable<AcpPoolSideband["beginPromptUsage"]>;
  readonly retire: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly closeSession: (
    sessionId?: string,
  ) => Effect.Effect<EffectAcpSchema.CloseSessionResponse, EffectAcpErrors.AcpError>;
}

export interface AcpSharedProcessPool {
  readonly acquire: (
    key: AcpSharedPoolKey,
    input: AcpPoolLeaseInput,
  ) => Effect.Effect<PooledAcpSessionLease, EffectAcpErrors.AcpError, Scope.Scope>;
}

export interface AcpSharedPoolConnection {
  readonly pool: AcpSharedProcessPool;
  readonly key: AcpSharedPoolKey;
}

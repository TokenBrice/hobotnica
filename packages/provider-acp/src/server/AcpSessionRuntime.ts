import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpProtocol from "effect-acp/protocol";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import type { AcpSharedPoolConnection, AcpSidebandPromptUsage } from "./AcpSharedProcessPool.ts";
import {
  appendAcpStderrTail,
  INITIAL_ACP_STDERR_LINE_STATE,
  sanitizeAcpStderrExcerpt,
  sanitizeAcpStderrLogLine,
  takeAcpStderrLines,
} from "./stderr.ts";
import {
  collectSessionConfigOptionValues,
  decideToolCallUpdateEmission,
  extractModelConfigId,
  findModelConfigOption,
  findSessionConfigOption,
  mergeToolCallState,
  toolCallProgressLength,
  parseSessionModeState,
  parseSessionUpdateEvent,
  sessionUpdateCountsAsLoadReplayActivity,
  sessionUpdateIsReplay,
  waitForSessionLoadReplayIdle,
  type SessionLoadGate,
  type AcpParsedSessionEvent,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import type {
  AcpProcessGroupTerminationError,
  AcpPosixProcessTreeController,
  AcpLinuxCgroupController,
} from "./acpProcessTree.ts";
import { type AcpSpawnInput, spawnAcpProcess } from "./acpProcessSpawn.ts";
export { type AcpSpawnInput, spawnAcpProcess } from "./acpProcessSpawn.ts";
export {
  AcpProcessGroupTerminationError,
  type AcpPosixProcessIdentity,
  type AcpPosixProcessTreeController,
  type AcpLinuxCgroupLease,
  type AcpLinuxCgroupController,
  type AcpPosixOwnershipRoot,
  type SweepStaleLinuxCgroupSiblingsOptions,
  posixProcessIsZombie,
  makePosixProcessTreeController,
  type AcpOwnedPosixProcess,
} from "./acpProcessTree.ts";

type AcpMcpTransport = "acp" | "http" | "stdio";
/** How the latest session setup attached MCP servers; `none` when it passed none. */
export type AcpSessionMcpTransport = AcpMcpTransport | "none";

const MAX_SHOWN_TOOL_CALL_IDS = 256;

interface AcpToolCallTrackedState {
  readonly state: AcpToolCallState;
  /** The prompt that was newest when this call was last reported. */
  readonly promptEpoch: number;
  readonly lastEmittedDetailLength: number | undefined;
  readonly skippedSinceEmit: number;
}

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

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

const defaultSessionLoadTimeout = Duration.seconds(90);
// A live child that never answers the handshake would otherwise hold the start open forever.
const requestTimeout = Duration.seconds(90);
const defaultSessionLoadReplayIdleGap = Duration.seconds(2);
const defaultCancelTimeout = Duration.seconds(15);
const maxStartupMetadataUpdates = 32;
// Antigravity can emit an accepted 16 KiB Google authorization URL on stderr.
const maxStderrChunkLength = 32_768;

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

type RuntimeOptions =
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

export function selectAcpAgentAuthMethod(
  authMethods: ReadonlyArray<EffectAcpSchema.AuthMethod> | undefined,
  preferredMethodId?: string,
): EffectAcpSchema.AuthMethod | undefined {
  const preferred = preferredMethodId?.trim();
  if (preferred) {
    return authMethods?.find((method) => method.id === preferred);
  }
  return authMethods?.find((method) => method.type === undefined || method.type === "agent");
}

function isAcpAuthenticationRequired(error: EffectAcpErrors.AcpError): boolean {
  return error._tag === "AcpRequestError" && error.code === -32000;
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

export class AcpSessionRuntime extends Context.Service<
  AcpSessionRuntime,
  {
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
>()("@hobotnica/provider-acp/server/AcpSessionRuntime") {}

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

/** One run of the handshake or session setup, shared by every caller that asks while it runs. */
interface AcpSharedAttempt<A> {
  readonly settled: Deferred.Deferred<A, EffectAcpErrors.AcpError>;
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
  waiters: number;
  /** The last waiter was interrupted, so the state no longer belongs to this attempt. */
  abandoned: boolean;
}

type AcpAttemptState<A> =
  | { readonly _tag: "NotStarted" }
  | { readonly _tag: "Starting"; readonly attempt: AcpSharedAttempt<A> }
  | { readonly _tag: "Started"; readonly result: A };

interface AcpAssistantSegmentState {
  readonly nextSegmentIndex: number;
  readonly activeItemId?: string;
}

interface EnsureActiveAssistantSegmentResult {
  readonly itemId: string;
  readonly startedEvent?: Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>;
}

interface AcpActivePrompt {
  readonly sessionId: string;
  readonly fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly completed: Deferred.Deferred<void>;
  /** Settles once the prompt is queued to the agent, or its call has ended without that. */
  readonly queued: Deferred.Deferred<void>;
}

// A fiber stopped before its call began never settles queued, so its end counts too.
const awaitPromptQueued = (prompt: AcpActivePrompt) =>
  Effect.raceFirst(Deferred.await(prompt.queued), Fiber.await(prompt.fiber).pipe(Effect.asVoid));

export const ACP_USAGE_PROMPT_META_KEY = "hobotnica/usagePromptId";

export const make = Effect.fn("AcpSessionRuntime.make")(function* (
  options: RuntimeOptions,
): Effect.fn.Return<
  AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  if (
    options.sharedPool !== undefined &&
    (options.transformStdout !== undefined || options.onStderr !== undefined)
  ) {
    return yield* new EffectAcpErrors.AcpTransportError({
      detail:
        "Pooled ACP runtimes do not support per-session stdout transforms or stderr handlers.",
      cause: undefined,
    });
  }
  const random = yield* SecureRandom.SecureRandom;
  const runtimeScope = yield* Scope.fork(yield* Scope.Scope);
  const waitForPromptOnCancel =
    options.sharedPool !== undefined ||
    options.cancelBehavior === "wait-for-prompt" ||
    (options.cancelBehavior === undefined && options.interruptPromptOnCancel === undefined);
  const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
  const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
  const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallTrackedState>());
  const shownToolCallIds = new Set<string>();
  let promptEpoch = 0;
  const assistantItemRuntimeId = yield* random.uuidV4().pipe(
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed to generate an ACP assistant item runtime identifier.",
          cause,
        }),
    ),
  );
  const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({ nextSegmentIndex: 0 });
  const configOptionsRef = yield* SubscriptionRef.make(sessionConfigOptionsFromSetup(undefined));
  const initializeStateRef = yield* Ref.make<AcpAttemptState<EffectAcpSchema.InitializeResponse>>({
    _tag: "NotStarted",
  });
  const startStateRef = yield* Ref.make<AcpAttemptState<AcpStartedState>>({ _tag: "NotStarted" });
  // Cleared in the same step that gives up the start it belongs to.
  let startupMetadata: ReadonlyArray<EffectAcpSchema.SessionNotification> = [];
  const notificationSemaphore = yield* Semaphore.make(1);
  const terminationErrorRef = yield* Ref.make<Option.Option<EffectAcpErrors.AcpError>>(
    Option.none(),
  );
  const stoppingRef = yield* Ref.make(false);
  const terminationRecorded = yield* Deferred.make<void>();
  const stderrFailure = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
  const stderrTailRef = yield* Ref.make("");
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const stderrDrained = yield* Deferred.make<void>();
  const runtimeClosed = yield* Deferred.make<void>();
  const promptSerializationSemaphore = yield* Semaphore.make(1);
  const sessionLoadSemaphore = yield* Semaphore.make(1);
  const promptDispatchSemaphore = yield* Semaphore.make(1);
  // Prompts the agent has not answered. A steer releases its prompt early, but it stays here.
  const inFlightPrompts = new Set<AcpActivePrompt>();
  // An agent often never ends the calls a stopped prompt left open, so the last open prompt's end
  // drops them. Only a call that outlives a finished prompt keeps its state for later updates.
  const retireToolCalls = (prompt: AcpActivePrompt) =>
    Effect.suspend(() => {
      if (inFlightPrompts.size > 0) return Effect.void;
      const ended = prompt.fiber.pollUnsafe();
      const finished =
        ended !== undefined && Exit.isSuccess(ended) && ended.value.stopReason !== "cancelled";
      return Ref.update(
        toolCallsRef,
        (current) =>
          new Map(
            [...current].filter(
              ([, tracked]) => finished && options.toolOutlivesPrompt?.(tracked.state) === true,
            ),
          ),
      );
    });
  const finishPrompt = (prompt: AcpActivePrompt) =>
    Effect.suspend(() => {
      if (!inFlightPrompts.delete(prompt)) return Effect.void;
      return retireToolCalls(prompt).pipe(
        Effect.andThen(Deferred.succeed(prompt.completed, undefined)),
        Effect.asVoid,
      );
    });
  const inFlightPromptsForSession = (sessionId: string) =>
    [...inFlightPrompts].filter((prompt) => prompt.sessionId === sessionId);
  const assistantUpdatesOpenRef = yield* Ref.make(true);
  const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());
  // When replay idle makes a loaded session usable first, the agent's real
  // session/load response is still pending; it is adopted once it arrives.
  const lateSessionLoadRef = yield* Ref.make<
    Option.Option<{
      readonly payload: EffectAcpSchema.LoadSessionRequest;
      readonly provisional: EffectAcpSchema.LoadSessionResponse;
      readonly response: Fiber.Fiber<
        Option.Option<EffectAcpSchema.LoadSessionResponse>,
        EffectAcpErrors.AcpError
      >;
    }>
  >(Option.none());
  // Counts mode, config, and model writes sent to the agent and the mode and
  // config notifications it sent back. A late session/load response predates
  // all of them, even a write still pending or a notification that left the
  // mode state unchanged.
  const sessionChangeCountRef = yield* Ref.make(0);

  const runtimeClosedError = () =>
    new EffectAcpErrors.AcpTransportError({
      detail: "The ACP session runtime is closed.",
      cause: undefined,
    });

  const ensureConnected = Effect.gen(function* () {
    const error = yield* Ref.get(terminationErrorRef);
    if (Option.isSome(error)) {
      return yield* error.value;
    }
    if (yield* Ref.get(stoppingRef)) {
      return yield* runtimeClosedError();
    }
  });

  const enrichProcessExitWithStderr = (
    error: EffectAcpErrors.AcpError,
  ): Effect.Effect<EffectAcpErrors.AcpError> =>
    options.sharedPool !== undefined ||
    error._tag !== "AcpProcessExitedError" ||
    (error.stderr?.trim().length ?? 0) > 0
      ? Effect.succeed(error)
      : Deferred.await(stderrDrained).pipe(
          Effect.timeout("250 millis"),
          Effect.ignore,
          Effect.andThen(Ref.get(stderrTailRef)),
          Effect.map((tail) => {
            const stderr = sanitizeAcpStderrExcerpt(
              tail,
              homeDirectory,
              undefined,
              options.sensitiveValues,
            );
            return stderr.length === 0
              ? error
              : new EffectAcpErrors.AcpProcessExitedError({
                  ...(error.code !== undefined ? { code: error.code } : {}),
                  ...(error.signal !== undefined ? { signal: error.signal } : {}),
                  ...(error.pid !== undefined ? { pid: error.pid } : {}),
                  stderr,
                  ...(error.cause !== undefined ? { cause: error.cause } : {}),
                });
          }),
        );

  const recordTermination = Effect.fn("AcpSessionRuntime.recordTermination")(function* (
    error: EffectAcpErrors.AcpError,
  ) {
    if (yield* Ref.get(stoppingRef)) {
      return;
    }
    const enriched = yield* enrichProcessExitWithStderr(error);
    const firstTermination = yield* Ref.modify(terminationErrorRef, (current) =>
      Option.isSome(current)
        ? ([false, current] as const)
        : ([true, Option.some(enriched)] as const),
    );
    if (!firstTermination) {
      return yield* Deferred.await(terminationRecorded);
    }
    yield* Effect.gen(function* () {
      yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
      yield* Queue.offer(eventQueue, { _tag: "ConnectionTerminated", error: enriched });
      yield* options.onTermination?.(enriched) ?? Effect.void;
    }).pipe(Effect.ensuring(Deferred.succeed(terminationRecorded, undefined)));
  });

  const runLeaseCallback = (callback: () => Effect.Effect<void>) =>
    pooled === undefined
      ? callback()
      : Effect.suspend(callback).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            const error = new EffectAcpErrors.AcpTransportError({
              detail: "A pooled ACP session callback failed.",
              cause,
            });
            return pooled.retire(error).pipe(Effect.andThen(Effect.fail(error)));
          }),
        );
  const logRequest = (event: AcpSessionRequestLogEvent) =>
    runLeaseCallback(() => options.requestLogger?.(event) ?? Effect.void);

  const runLoggedSessionWrite = <A>(
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    Ref.update(sessionChangeCountRef, (count) => count + 1).pipe(
      Effect.andThen(runLoggedRequest(method, payload, effect)),
    );

  const withRequestTimeout = <A>(
    method: string,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () =>
          Effect.fail(
            new EffectAcpErrors.AcpTransportError({
              operation: "call-rpc",
              method,
              detail: `${method} timed out waiting for RPC response`,
              cause: undefined,
            }),
          ),
      }),
    );

  const runLoggedRequest = <A>(
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    logRequest({ method, payload, status: "started" }).pipe(
      Effect.flatMap(() =>
        (options.sharedPool === undefined && options.onStderr
          ? Effect.raceFirst(effect, Deferred.await(stderrFailure))
          : effect
        ).pipe(
          Effect.catch((error) =>
            enrichProcessExitWithStderr(error).pipe(Effect.flatMap(Effect.fail)),
          ),
          Effect.tap((result) =>
            logRequest({
              method,
              payload,
              status: "succeeded",
              result,
            }),
          ),
          Effect.onError((cause) =>
            logRequest({
              method,
              payload,
              status: "failed",
              cause,
            }).pipe(Effect.ignore),
          ),
        ),
      ),
    );

  const privateProcess =
    options.sharedPool === undefined
      ? yield* Effect.gen(function* () {
          const { child, spawnCommand, terminateProcessGroup } = yield* spawnAcpProcess(
            { ...options, spawn: options.spawn! },
            runtimeScope,
          );
          // Only a runtime that names its literal secrets persists stderr lines.
          const stderrLogger =
            options.sensitiveValues === undefined ? undefined : options.stderrLogger;
          let stderrLineState = INITIAL_ACP_STDERR_LINE_STATE;
          const logStderrLines = (lines: ReadonlyArray<string>) =>
            stderrLogger === undefined
              ? Effect.void
              : Effect.forEach(
                  lines,
                  (line) =>
                    stderrLogger(
                      sanitizeAcpStderrLogLine(line, homeDirectory, options.sensitiveValues),
                    ).pipe(Effect.ignoreCause),
                  { discard: true },
                );
          yield* child.stderr.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Ref.update(stderrTailRef, (current) => appendAcpStderrTail(current, chunk)).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    if (stderrLogger === undefined) return Effect.void;
                    const taken = takeAcpStderrLines(stderrLineState, chunk);
                    stderrLineState = taken.state;
                    return logStderrLines(taken.lines);
                  }),
                ),
                Effect.andThen(
                  options.onStderr
                    ? options.onStderr(chunk.slice(-maxStderrChunkLength))
                    : Effect.void,
                ),
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    yield* recordTermination(error);
                    yield* Deferred.fail(stderrFailure, error);
                    yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
                  }),
                ),
              ),
            ),
            Effect.ensuring(
              Effect.suspend(() =>
                logStderrLines(
                  !stderrLineState.discarding && stderrLineState.pending.trim().length > 0
                    ? [stderrLineState.pending]
                    : [],
                ),
              ).pipe(Effect.ensuring(Deferred.succeed(stderrDrained, undefined))),
            ),
            Effect.ignore,
            Effect.forkIn(runtimeScope),
          );

          const acpContext = yield* Layer.build(
            EffectAcpClient.layerChildProcess(child, {
              ...(options.transformStdout ? { transformStdout: options.transformStdout } : {}),
              ...(options.transformSessionUpdate
                ? { transformSessionUpdate: options.transformSessionUpdate }
                : {}),
              ...(options.protocolLogging?.logIncoming !== undefined
                ? { logIncoming: options.protocolLogging.logIncoming }
                : {}),
              ...(options.protocolLogging?.logOutgoing !== undefined
                ? { logOutgoing: options.protocolLogging.logOutgoing }
                : {}),
              ...(options.protocolLogging?.logger
                ? { logger: options.protocolLogging.logger }
                : {}),
              ...(options.onIncomingRequest
                ? { onIncomingRequest: options.onIncomingRequest }
                : {}),
              onTermination: (error) =>
                recordTermination(error).pipe(
                  Effect.ensuring(
                    Scope.close(runtimeScope, Exit.fail(error)).pipe(
                      Effect.forkDetach,
                      Effect.asVoid,
                    ),
                  ),
                ),
              ...(options.onOutgoingResponseFailure
                ? { onOutgoingResponseFailure: options.onOutgoingResponseFailure }
                : {}),
              ...(options.onOutgoingResponse
                ? { onOutgoingResponse: options.onOutgoingResponse }
                : {}),
              ...(options.onUndecodableNotification
                ? { onUndecodableNotification: options.onUndecodableNotification }
                : {}),
            }),
          ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

          const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(
            Effect.provide(acpContext),
          );
          return { acp, child, spawnCommand, terminateProcessGroup };
        })
      : undefined;
  const initializeClientCapabilities = {
    fs: {
      readTextFile: false,
      writeTextFile: false,
      ...options.clientCapabilities?.fs,
    },
    terminal: options.clientCapabilities?.terminal ?? false,
    // ACP v1 agents send session notices and compaction updates only to clients that advertise
    // them; v2 needs no capability.
    session: { ...options.clientCapabilities?.session, notices: {}, compaction: {} },
    ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
    ...(options.clientCapabilities?.elicitation
      ? { elicitation: options.clientCapabilities.elicitation }
      : {}),
    ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
  } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;
  const initializePayload = {
    protocolVersion: 2,
    clientCapabilities: initializeClientCapabilities,
    clientInfo: options.clientInfo,
    ...(options.initializeMeta === undefined ? {} : { _meta: options.initializeMeta }),
  } satisfies EffectAcpSchema.InitializeRequest;

  const pooled = yield* (
    options.sharedPool?.pool
      .acquire(options.sharedPool.key, {
        initialize: initializePayload,
        ...(options.resumeSessionId === undefined
          ? {}
          : { resumeSessionId: options.resumeSessionId }),
        options,
        onTermination: (error) =>
          recordTermination(error).pipe(
            Effect.ensuring(
              Scope.close(runtimeScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid),
            ),
          ),
      })
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.onError((cause) => Scope.close(runtimeScope, Exit.failCause(cause))),
      ) ?? Effect.undefined
  );
  const acp = pooled?.client ?? privateProcess!.acp;
  const pendingPromptUsage = new Set<(joined: boolean) => void>();
  let promptUsageSequence = 0;

  // Counts applied `config_option_update`s; see setConfigOption.
  const configOptionUpdates = yield* Ref.make(0);
  // Counts applied updates that carry a mode; see setMode and setConfigOption.
  const modeUpdates = yield* Ref.make(0);
  // A failed mode write may still land late, so the next one is sent even when it looks applied.
  let modeWriteUnconfirmed = false;
  // Config option ids whose last write failed and may still land late; see setConfigOption.
  const unconfirmedConfigWrites = new Set<string>();
  const processSessionUpdate = (notification: EffectAcpSchema.SessionNotification) =>
    (notification.update.sessionUpdate === "config_option_update"
      ? Ref.update(configOptionUpdates, (count) => count + 1).pipe(
          Effect.andThen(
            parseSessionModeState({ configOptions: notification.update.configOptions }) ===
              undefined
              ? Effect.void
              : Ref.update(modeUpdates, (count) => count + 1),
          ),
          Effect.andThen(Ref.update(sessionChangeCountRef, (count) => count + 1)),
        )
      : notification.update.sessionUpdate === "current_mode_update"
        ? Ref.update(modeUpdates, (count) => count + 1).pipe(
            Effect.andThen(Ref.update(sessionChangeCountRef, (count) => count + 1)),
          )
        : Effect.void
    ).pipe(
      Effect.andThen(
        handleSessionUpdate({
          queue: eventQueue,
          modeStateRef,
          configOptionsRef,
          toolCallsRef,
          promptEpoch,
          shownToolCallIds,
          assistantSegmentRef,
          assistantItemRuntimeId,
          params: notification,
        }),
      ),
    );

  yield* acp.handleSessionUpdate((notification) =>
    notificationSemaphore.withPermit(
      Effect.gen(function* () {
        if (Option.isSome(yield* Ref.get(terminationErrorRef))) {
          return;
        }
        const gate = yield* Ref.get(sessionLoadGateRef);
        // A different session can still have an in-flight prompt while this
        // load replays history, so quarantine only the loading session.
        const loadingThisSession =
          Option.isSome(gate) &&
          gate.value.active &&
          notification.sessionId === gate.value.sessionId;
        if (loadingThisSession) {
          const lastUpdateAtNanos = yield* Clock.monotonicTimeNanos;
          yield* Ref.update(
            sessionLoadGateRef,
            Option.map((current) => ({ ...current, lastUpdateAtNanos })),
          );
        }
        if (
          loadingThisSession &&
          sessionUpdateCountsAsLoadReplayActivity(notification, gate.value.sessionId)
        ) {
          const lastActivityAtMillis = yield* Clock.currentTimeMillis;
          yield* Ref.update(
            sessionLoadGateRef,
            Option.map((current) => ({ ...current, lastActivityAtMillis })),
          );
        }
        if (sessionUpdateIsReplay(notification)) {
          return;
        }
        const startState = yield* Ref.get(startStateRef);
        if (startState._tag === "Starting") {
          if (isStartupMetadataUpdate(notification)) {
            startupMetadata = [
              ...startupMetadata.filter(
                (previous) =>
                  previous.sessionId !== notification.sessionId ||
                  previous.update.sessionUpdate !== notification.update.sessionUpdate,
              ),
              notification,
            ].slice(-maxStartupMetadataUpdates);
          }
          return;
        }
        if (loadingThisSession) {
          if (notification.update.sessionUpdate === "config_option_update") {
            const candidateConfigOptions = notification.update.configOptions;
            yield* Ref.update(sessionLoadGateRef, (current) =>
              Option.isSome(current)
                ? Option.some({ ...current.value, candidateConfigOptions })
                : current,
            );
          }
          return;
        }
        // One runtime projects one root ACP session. Child-session updates need
        // explicit lineage routing and must never be flattened into this stream.
        if (
          startState._tag !== "Started" ||
          notification.sessionId !== startState.result.sessionId
        ) {
          return;
        }
        if (
          !(yield* Ref.get(assistantUpdatesOpenRef)) &&
          (notification.update.sessionUpdate === "agent_message_chunk" ||
            notification.update.sessionUpdate === "agent_thought_chunk")
        ) {
          return;
        }
        yield* processSessionUpdate(notification);
      }),
    ),
  );
  yield* Scope.addFinalizer(
    runtimeScope,
    Ref.set(stoppingRef, true).pipe(Effect.andThen(Deferred.succeed(runtimeClosed, undefined))),
  );

  const getStartedState = Effect.gen(function* () {
    yield* ensureConnected;
    const state = yield* Ref.get(startStateRef);
    if (state._tag === "Started") {
      return state.result;
    }
    return yield* new EffectAcpErrors.AcpTransportError({
      detail: "ACP session runtime has not been started",
      cause: "ACP session runtime has not been started",
    });
  });

  const validateConfigOptionValue = Effect.fn("AcpSessionRuntime.validateConfigOptionValue")(
    function* (
      configId: string,
      value: string | boolean,
      allowUnlistedValue: boolean,
    ): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
      const configOptions = yield* SubscriptionRef.get(configOptionsRef);
      const configOption = findSessionConfigOption(configOptions, configId);
      if (!configOption) {
        return;
      }
      if (configOption.type === "boolean") {
        if (typeof value === "boolean") {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
          data: {
            configId: configOption.id,
            expectedType: "boolean",
            receivedValue: value,
          },
        });
      }
      if (typeof value !== "string") {
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
          data: {
            configId: configOption.id,
            expectedType: "string",
            receivedValue: value,
          },
        });
      }
      const allowedValues = collectSessionConfigOptionValues(configOption);
      if (allowUnlistedValue || allowedValues.includes(value)) {
        return;
      }
      if (
        configOption === findModelConfigOption(configOptions) &&
        options.customModels?.includes(value)
      ) {
        return;
      }
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
        data: {
          configId: configOption.id,
          allowedValues,
          receivedValue: value,
        },
      });
    },
  );

  const updateConfigOptions = Effect.fn("AcpSessionRuntime.updateConfigOptions")(function* (
    response:
      | EffectAcpSchema.SetSessionConfigOptionResponse
      | EffectAcpSchema.ForkSessionResponse
      | EffectAcpSchema.LoadSessionResponse
      | EffectAcpSchema.NewSessionResponse
      | EffectAcpSchema.ResumeSessionResponse,
  ) {
    const configOptions = sessionConfigOptionsFromSetup(response);
    yield* SubscriptionRef.set(configOptionsRef, configOptions);
    yield* Queue.offer(eventQueue, {
      _tag: "ConfigOptionsUpdated",
      configOptions,
      rawPayload: response,
    });
  });

  const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
    Ref.update(modeStateRef, (current) =>
      current ? { ...current, currentModeId: modeId } : current,
    );

  const adoptSession = Effect.fn("AcpSessionRuntime.adoptSession")(function* (
    sessionId: string,
    sessionSetupResult:
      | EffectAcpSchema.ForkSessionResponse
      | EffectAcpSchema.LoadSessionResponse
      | EffectAcpSchema.NewSessionResponse
      | EffectAcpSchema.ResumeSessionResponse,
  ): Effect.fn.Return<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError> {
    const current = yield* getStartedState;
    const meta = sessionSetupResult._meta;
    const syntheticReplayIdle =
      meta !== null &&
      typeof meta === "object" &&
      !Array.isArray(meta) &&
      (meta as { readonly t3SessionLoadReady?: unknown }).t3SessionLoadReady === "replay_idle";
    const extractedModelConfigId = extractModelConfigId(sessionSetupResult);
    const nextModelConfigId =
      extractedModelConfigId ?? (syntheticReplayIdle ? current.modelConfigId : undefined);
    const nextModeState = parseSessionModeState(sessionSetupResult);
    if (nextModeState !== undefined) {
      yield* Ref.set(modeStateRef, nextModeState);
    } else if (!syntheticReplayIdle) {
      yield* Ref.set(modeStateRef, undefined);
    }
    // Synthetic replay-idle load responses only carry initialize model/mode
    // meta; preserve live configOptions so setConfigOption still validates.
    if (
      sessionSetupResult.configOptions !== undefined &&
      sessionSetupResult.configOptions !== null
    ) {
      yield* SubscriptionRef.set(
        configOptionsRef,
        sessionConfigOptionsFromSetup(sessionSetupResult),
      );
    } else if (!syntheticReplayIdle) {
      yield* SubscriptionRef.set(
        configOptionsRef,
        sessionConfigOptionsFromSetup(sessionSetupResult),
      );
    }
    const nextState = {
      sessionId,
      initializeResult: current.initializeResult,
      sessionSetupResult,
      modelConfigId: nextModelConfigId,
    } satisfies AcpStartedState;
    yield* Ref.set(toolCallsRef, new Map());
    // Tool call IDs are scoped to their session; another session may reuse one.
    shownToolCallIds.clear();
    modeWriteUnconfirmed = false;
    unconfirmedConfigWrites.clear();
    yield* Ref.set(assistantSegmentRef, { nextSegmentIndex: 0 });
    yield* Ref.set(startStateRef, { _tag: "Started", result: nextState });
    return nextState;
  });

  const cancelLateSessionLoad = Ref.getAndSet(lateSessionLoadRef, Option.none()).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (late) => Fiber.interrupt(late.response),
      }),
    ),
    Effect.asVoid,
  );

  // Adopts the agent's real session/load response after a replay-idle start.
  // Anything that changed the session or its configuration in between is newer
  // than this response, so the response is dropped instead of applied.
  const followLateSessionLoad = Effect.fn("AcpSessionRuntime.followLateSessionLoad")(function* (
    started: AcpStartedState,
    // Notifications counted after this baseline are newer than the response.
    provisionalChangeCount?: number,
  ) {
    const late = yield* Ref.get(lateSessionLoadRef);
    if (Option.isNone(late) || late.value.provisional !== started.sessionSetupResult) {
      return;
    }
    const { payload, response: lateFiber } = late.value;
    const provisionalConfigOptions = yield* SubscriptionRef.get(configOptionsRef);
    const provisionalModeState = yield* Ref.get(modeStateRef);
    const baselineChangeCount = provisionalChangeCount ?? (yield* Ref.get(sessionChangeCountRef));
    const adoptLateResponse = Effect.fn("AcpSessionRuntime.adoptLateSessionLoad")(function* (
      response: EffectAcpSchema.LoadSessionResponse,
    ) {
      const current = yield* Ref.get(lateSessionLoadRef);
      const startState = yield* Ref.get(startStateRef);
      if (
        Option.isNone(current) ||
        current.value.response !== lateFiber ||
        startState._tag !== "Started" ||
        startState.result !== started ||
        (yield* Ref.get(stoppingRef)) ||
        (yield* SubscriptionRef.get(configOptionsRef)) !== provisionalConfigOptions ||
        (yield* Ref.get(modeStateRef)) !== provisionalModeState ||
        (yield* Ref.get(sessionChangeCountRef)) !== baselineChangeCount
      ) {
        return;
      }
      yield* Ref.set(lateSessionLoadRef, Option.none());
      const result = {
        ...started,
        sessionSetupResult: response,
        modelConfigId: extractModelConfigId(response) ?? started.modelConfigId,
      };
      yield* Ref.set(startStateRef, { _tag: "Started", result });
      const modeState = parseSessionModeState(response);
      if (modeState !== undefined) {
        yield* Ref.set(modeStateRef, modeState);
      }
      if (response.configOptions != null) {
        yield* processSessionUpdate({
          sessionId: started.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: response.configOptions },
        });
      } else if (modeState !== undefined) {
        yield* processSessionUpdate({
          sessionId: started.sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: modeState.currentModeId },
        });
      }
      yield* Queue.offer(eventQueue, { _tag: "SessionSetupAdopted", result });
    });
    yield* Fiber.join(lateFiber).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                operation: "call-rpc",
                method: "session/load",
                detail: "session/load timed out after replay idle",
                cause: undefined,
              }),
            ),
          onSome: (response) =>
            notificationSemaphore.withPermit(adoptLateResponse(response)).pipe(
              Effect.andThen(
                logRequest({
                  method: "session/load",
                  payload,
                  status: "succeeded",
                  result: response,
                }),
              ),
            ),
        }),
      ),
      // Supersession and shutdown interrupt the request; only a real failure
      // or timeout is worth a failed log.
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : logRequest({ method: "session/load", payload, status: "failed", cause }).pipe(
              Effect.ignore,
            ),
      ),
      Effect.ignore,
      Effect.forkIn(runtimeScope),
    );
  });

  const runLoadSessionWithReplayIdle = (
    loadPayload: EffectAcpSchema.LoadSessionRequest,
    initializeResult: EffectAcpSchema.InitializeResponse,
  ): Effect.Effect<EffectAcpSchema.LoadSessionResponse, EffectAcpErrors.AcpError> =>
    sessionLoadSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const sessionLoadTimeout = Duration.fromInputUnsafe(
          options.sessionLoadTimeout ?? defaultSessionLoadTimeout,
        );
        const sessionLoadReplayIdleGap = Duration.fromInputUnsafe(
          options.sessionLoadReplayIdleGap ?? defaultSessionLoadReplayIdleGap,
        );

        yield* Ref.set(
          sessionLoadGateRef,
          Option.some({
            active: true,
            sessionId: loadPayload.sessionId,
            lastActivityAtMillis: undefined,
            lastUpdateAtNanos: yield* Clock.monotonicTimeNanos,
            idleGap: sessionLoadReplayIdleGap,
            initializeResult,
          }),
        );

        yield* cancelLateSessionLoad;
        return yield* Effect.gen(function* () {
          yield* logRequest({
            method: "session/load",
            payload: loadPayload,
            status: "started",
          });

          // A long history can replay for longer than the timeout, so it counts from the loading
          // session's last update, not from the request. A cleared gate stops extending it.
          const replayWentQuiet = Effect.gen(function* () {
            let lastUpdateAtNanos = yield* Clock.monotonicTimeNanos;
            while (true) {
              const gate = yield* Ref.get(sessionLoadGateRef);
              if (Option.isSome(gate) && gate.value.sessionId === loadPayload.sessionId) {
                lastUpdateAtNanos = gate.value.lastUpdateAtNanos;
              }
              const quietNanos = (yield* Clock.monotonicTimeNanos) - lastUpdateAtNanos;
              const remainingNanos = Duration.toNanosUnsafe(sessionLoadTimeout) - quietNanos;
              if (remainingNanos <= 0n) return Option.none<EffectAcpSchema.LoadSessionResponse>();
              yield* Effect.sleep(Duration.nanos(remainingNanos));
            }
          });
          // Forked so a replay-idle win leaves the request running; the timeout
          // still bounds it and the runtime scope cancels it on shutdown.
          const responseFiber = yield* Effect.raceFirst(
            acp.agent.loadSession(loadPayload).pipe(Effect.asSome),
            replayWentQuiet,
          ).pipe(Effect.forkIn(runtimeScope));
          const awaitResponse = Fiber.join(responseFiber).pipe(
            Effect.map(Option.map((response) => ({ response, provisional: false }))),
          );
          const loadOrReplayIdle =
            options.sessionLoadReplayIdleReadiness === true
              ? Effect.gen(function* () {
                  const idleFiber = yield* waitForSessionLoadReplayIdle({
                    gateRef: sessionLoadGateRef,
                  }).pipe(Effect.forkIn(runtimeScope));
                  return yield* Effect.raceFirst(
                    awaitResponse,
                    Fiber.join(idleFiber).pipe(
                      Effect.map((response) => Option.some({ response, provisional: true })),
                    ),
                  ).pipe(Effect.ensuring(Fiber.interrupt(idleFiber).pipe(Effect.ignore)));
                })
              : awaitResponse;
          const loaded = yield* loadOrReplayIdle.pipe(
            Effect.flatMap((result) =>
              Effect.fromOption(
                result,
                () =>
                  new EffectAcpErrors.AcpTransportError({
                    operation: "call-rpc",
                    method: "session/load",
                    detail: "session/load timed out waiting for RPC response or replay idle gap",
                    cause: undefined,
                  }),
              ),
            ),
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) && exit.value.provisional
                ? Effect.void
                : Fiber.interrupt(responseFiber).pipe(Effect.ignore),
            ),
            Effect.tap(({ response }) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "succeeded",
                result: response,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "failed",
                cause,
              }).pipe(Effect.ignore),
            ),
          );

          const gate = yield* Ref.get(sessionLoadGateRef);
          const candidateConfigOptions = Option.isSome(gate)
            ? gate.value.candidateConfigOptions
            : undefined;
          const response =
            loaded.response.configOptions == null && candidateConfigOptions !== undefined
              ? { ...loaded.response, configOptions: candidateConfigOptions }
              : loaded.response;
          if (loaded.provisional) {
            yield* Ref.set(
              lateSessionLoadRef,
              Option.some({ payload: loadPayload, provisional: response, response: responseFiber }),
            );
          }
          return response;
        }).pipe(Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none())));
      }),
    );

  const setConfigOption = (
    configId: string,
    value: string | boolean,
    options?: {
      readonly allowUnlistedValue?: boolean;
      readonly resendCurrentValue?: boolean;
    },
  ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
    validateConfigOptionValue(configId, value, options?.allowUnlistedValue === true).pipe(
      Effect.andThen(getStartedState),
      Effect.flatMap((started) =>
        SubscriptionRef.get(configOptionsRef).pipe(
          Effect.flatMap((configOptions) => {
            const existing = findSessionConfigOption(configOptions, configId);
            if (
              existing &&
              options?.resendCurrentValue !== true &&
              !unconfirmedConfigWrites.has(configId) &&
              configOptionCurrentValueMatches(existing, value)
            ) {
              return Effect.succeed({
                configOptions,
              } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
            }
            const requestPayload =
              typeof value === "boolean"
                ? ({
                    sessionId: started.sessionId,
                    configId,
                    type: "boolean",
                    value,
                  } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                : ({
                    sessionId: started.sessionId,
                    configId,
                    value: String(value),
                  } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
            // An update pushed while the write was in flight is newer than its result (Kiro 2.32
            // answers a `model` write without `model`, then advertises it), so the result stays
            // out; after a mode update alone, the result's mode options keep that mode.
            return Effect.all([Ref.get(configOptionUpdates), Ref.get(modeUpdates)]).pipe(
              Effect.flatMap(([updatesBefore, modeUpdatesBefore]) =>
                runLoggedSessionWrite(
                  "session/set_config_option",
                  requestPayload,
                  withRequestTimeout(
                    "session/set_config_option",
                    acp.agent.setSessionConfigOption(requestPayload),
                  ),
                ).pipe(
                  // A failed write may still land late, so the next write of this option is sent.
                  Effect.onError(() =>
                    Effect.sync(() => {
                      unconfirmedConfigWrites.add(configId);
                    }),
                  ),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      unconfirmedConfigWrites.delete(configId);
                    }),
                  ),
                  Effect.tap((response) =>
                    response.configOptions === undefined
                      ? Effect.void
                      : Effect.gen(function* () {
                          if ((yield* Ref.get(configOptionUpdates)) !== updatesBefore) return;
                          if ((yield* Ref.get(modeUpdates)) === modeUpdatesBefore) {
                            return yield* updateConfigOptions(response);
                          }
                          const liveModeId = (yield* Ref.get(modeStateRef))?.currentModeId;
                          yield* updateConfigOptions(
                            liveModeId === undefined
                              ? response
                              : {
                                  ...response,
                                  configOptions: withModeOptionValue(
                                    response.configOptions ?? [],
                                    liveModeId,
                                    true,
                                  ),
                                },
                          );
                        }),
                  ),
                ),
              ),
            );
          }),
        ),
      ),
    );

  const initializeOnce = Effect.gen(function* () {
    const initializeResult = yield* runLoggedRequest(
      "initialize",
      initializePayload,
      pooled === undefined
        ? withRequestTimeout("initialize", acp.agent.initialize(initializePayload))
        : acp.agent.initialize(initializePayload),
    );
    yield* runLeaseCallback(() => options.onInitialized?.(initializeResult) ?? Effect.void);
    return initializeResult;
  });

  /**
   * Runs `work` once for every concurrent caller. The claim, the fork and the settlement cannot be
   * interrupted apart, so no attempt is left that nothing settles. A caller's interruption ends
   * only its own wait; the last one's also ends the work, and the next caller starts over.
   */
  const shareAttempt = <A>(
    stateRef: Ref.Ref<AcpAttemptState<A>>,
    work: (
      commit: (result: A) => Effect.Effect<void>,
    ) => Effect.Effect<A, EffectAcpErrors.AcpError>,
    onReset: () => void = () => {},
  ): Effect.Effect<A, EffectAcpErrors.AcpError> => {
    const run = (attempt: AcpSharedAttempt<A>) =>
      work((result) =>
        Ref.modify(stateRef, (state) =>
          state._tag === "Starting" && state.attempt === attempt
            ? ([Effect.void, { _tag: "Started", result }] as const)
            : ([Effect.interrupt, state] as const),
        ).pipe(Effect.flatten),
      ).pipe(
        Effect.interruptible,
        Effect.matchCauseEffect({
          onSuccess: (result) => Deferred.succeed(attempt.settled, result),
          onFailure: (cause) =>
            Ref.update(stateRef, (state) => {
              if (attempt.abandoned) return state;
              onReset();
              return { _tag: "NotStarted" as const };
            }).pipe(
              Effect.andThen(Ref.get(terminationErrorRef)),
              Effect.flatMap((terminated) =>
                // Closing the runtime interrupts the work, never the callers waiting for it.
                Cause.hasInterruptsOnly(cause)
                  ? Deferred.fail(
                      attempt.settled,
                      Option.getOrElse(terminated, () => runtimeClosedError()),
                    )
                  : Deferred.failCause(attempt.settled, cause),
              ),
            ),
        }),
      );
    const leave = (attempt: AcpSharedAttempt<A>) =>
      Ref.modify(stateRef, (state) => {
        attempt.waiters -= 1;
        if (attempt.waiters > 0 || state._tag !== "Starting" || state.attempt !== attempt) {
          return [Effect.void, state] as const;
        }
        attempt.abandoned = true;
        onReset();
        const { fiber } = attempt;
        return [
          fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.asVoid),
          { _tag: "NotStarted" as const },
        ] as const;
      }).pipe(Effect.flatten);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* ensureConnected;
        const claim = yield* Ref.modify(
          stateRef,
          (
            state,
          ): readonly [
            (
              | { readonly result: A }
              | { readonly attempt: AcpSharedAttempt<A>; readonly owner: boolean }
            ),
            AcpAttemptState<A>,
          ] => {
            switch (state._tag) {
              case "Started":
                return [{ result: state.result }, state];
              case "Starting":
                state.attempt.waiters += 1;
                return [{ attempt: state.attempt, owner: false }, state];
              case "NotStarted": {
                const attempt: AcpSharedAttempt<A> = {
                  settled: Deferred.makeUnsafe(),
                  fiber: undefined,
                  waiters: 1,
                  abandoned: false,
                };
                return [
                  { attempt, owner: true },
                  { _tag: "Starting", attempt },
                ];
              }
            }
          },
        );
        if ("result" in claim) return claim.result;
        const { attempt } = claim;
        if (claim.owner) {
          // A closed scope interrupts the fork before it runs; uninterruptible, it still settles.
          attempt.fiber = yield* run(attempt).pipe(
            Effect.forkIn(runtimeScope, { uninterruptible: true }),
          );
        }
        return yield* restore(Deferred.await(attempt.settled)).pipe(
          Effect.onInterrupt(() => leave(attempt)),
        );
      }),
    );
  };

  const initialize = shareAttempt(initializeStateRef, (commit) =>
    initializeOnce.pipe(Effect.tap(commit)),
  );

  let mcpTransport: AcpSessionMcpTransport | undefined;
  // Committed only once the session setup that attached it succeeds, so a failed load, resume,
  // or fork leaves the active session's transport as it was.
  const commitMcpTransport = (transport: AcpSessionMcpTransport) =>
    Effect.sync(() => {
      mcpTransport = transport;
    });
  const sessionMcpServers = (
    initializeResult: EffectAcpSchema.InitializeResponse,
    activationOptions?: AcpSessionActivationOptions,
  ): {
    readonly transport: AcpSessionMcpTransport;
    readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  } => {
    const attached = (
      transport: AcpMcpTransport,
      servers: ReadonlyArray<EffectAcpSchema.McpServer>,
    ) => ({ transport: servers.length > 0 ? transport : ("none" as const), servers });
    if (pooled !== undefined)
      return attached("http", activationOptions?.httpMcpServers ?? options.httpMcpServers ?? []);
    const mcpCapabilities = initializeResult.agentCapabilities?.mcpCapabilities;
    const acpServers = activationOptions?.acpMcpServers ?? options.acpMcpServers ?? [];
    const httpServers = activationOptions?.httpMcpServers ?? options.httpMcpServers ?? [];
    const transport: AcpMcpTransport =
      mcpCapabilities?.acp === true && acpServers.length > 0
        ? "acp"
        : mcpCapabilities?.http === true && httpServers.length > 0
          ? "http"
          : "stdio";
    if (transport === "acp") return attached("acp", acpServers);
    return attached(
      transport,
      transport === "http"
        ? httpServers
        : (activationOptions?.mcpServers ?? options.mcpServers ?? []),
    );
  };

  const sessionSetupFields = (initializeResult: EffectAcpSchema.InitializeResponse) => {
    const meta = options.sessionMeta?.(initializeResult);
    const additionalDirectories = [
      ...(options.additionalDirectories ?? []),
      ...(initializeResult.agentCapabilities?.sessionCapabilities?.additionalDirectories == null
        ? []
        : (options.extraRoots ?? [])),
    ];
    return {
      ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
      ...(meta == null ? {} : { _meta: meta }),
    };
  };

  const startOnce = Effect.gen(function* () {
    const initializeResult = yield* initialize;

    const authenticateAfterRequired = Effect.fn("AcpSessionRuntime.authenticateAfterRequired")(
      function* (
        authRequiredError: EffectAcpErrors.AcpError,
      ): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
        const configuredAuthMethodId = options.authMethodId?.trim();
        const authMethod = selectAcpAgentAuthMethod(
          initializeResult.authMethods,
          configuredAuthMethodId,
        );
        if (
          configuredAuthMethodId &&
          initializeResult.authMethods !== undefined &&
          authMethod === undefined
        ) {
          return yield* new EffectAcpErrors.AcpTransportError({
            detail: `ACP agent did not advertise configured authentication method "${configuredAuthMethodId}"`,
            cause: { configuredAuthMethodId, authMethods: initializeResult.authMethods },
          });
        }
        if (
          authMethod !== undefined &&
          authMethod.type !== undefined &&
          authMethod.type !== "agent"
        ) {
          return yield* new EffectAcpErrors.AcpTransportError({
            detail: `ACP authentication method "${authMethod.id}" requires ${authMethod.type} authentication, which cannot run inside a headless provider session`,
            cause: authMethod,
          });
        }

        const authMethodId = authMethod?.id ?? configuredAuthMethodId;
        if (!authMethodId) {
          return yield* authRequiredError;
        }

        const authenticatePayload = {
          methodId: authMethodId,
        } satisfies EffectAcpSchema.AuthenticateRequest;
        yield* runLoggedRequest(
          "authenticate",
          authenticatePayload,
          acp.agent.authenticate(authenticatePayload),
        );
      },
    );

    const setupSession = Effect.gen(function* () {
      let sessionId: string;
      let sessionSetupResult:
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse;
      const additionalDirectories = sessionSetupFields(initializeResult);
      if (options.resumeSessionId) {
        sessionId = options.resumeSessionId;
        if (
          pooled === undefined &&
          initializeResult.agentCapabilities?.loadSession === true &&
          options.resumeMethod !== "resume"
        ) {
          const mcp = sessionMcpServers(initializeResult);
          const loadPayload = {
            sessionId,
            cwd: options.cwd,
            ...additionalDirectories,
            mcpServers: mcp.servers,
          } satisfies EffectAcpSchema.LoadSessionRequest;
          sessionSetupResult = yield* runLoadSessionWithReplayIdle(loadPayload, initializeResult);
          yield* commitMcpTransport(mcp.transport);
        } else if (initializeResult.agentCapabilities?.sessionCapabilities?.resume != null) {
          const mcp = sessionMcpServers(initializeResult);
          const resumePayload = {
            sessionId,
            cwd: options.cwd,
            ...additionalDirectories,
            mcpServers: mcp.servers,
          } satisfies EffectAcpSchema.ResumeSessionRequest;
          sessionSetupResult = yield* runLoggedRequest(
            "session/resume",
            resumePayload,
            pooled === undefined
              ? withRequestTimeout("session/resume", acp.agent.resumeSession(resumePayload))
              : acp.agent.resumeSession(resumePayload),
          );
          yield* commitMcpTransport(mcp.transport);
        } else {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32601,
            errorMessage: "ACP agent does not advertise session/load or session/resume support",
          });
        }
      } else {
        const mcp = sessionMcpServers(initializeResult);
        const createPayload = {
          cwd: options.cwd,
          mcpServers: mcp.servers,
          ...additionalDirectories,
        } satisfies EffectAcpSchema.NewSessionRequest;
        const created = yield* runLoggedRequest(
          "session/new",
          createPayload,
          pooled === undefined
            ? withRequestTimeout("session/new", acp.agent.createSession(createPayload))
            : acp.agent.createSession(createPayload),
        );
        yield* commitMcpTransport(mcp.transport);
        sessionId = created.sessionId;
        sessionSetupResult = created;
      }

      return { sessionId, sessionSetupResult };
    });

    if (pooled === undefined && options.authenticateEagerly === true) {
      // The configured method is authoritative here: Antigravity accepts
      // methods (API key, Vertex) it does not list in `initialize`.
      const authenticatePayload = {
        methodId: options.authMethodId ?? "",
      } satisfies EffectAcpSchema.AuthenticateRequest;
      yield* runLoggedRequest(
        "authenticate",
        authenticatePayload,
        acp.agent.authenticate(authenticatePayload),
      );
    }
    const { sessionId, sessionSetupResult } = yield* setupSession.pipe(
      Effect.catchIf(
        (error) =>
          pooled === undefined &&
          isAcpAuthenticationRequired(error) &&
          options.authenticateOnAuthRequired !== false,
        (error) => authenticateAfterRequired(error).pipe(Effect.andThen(setupSession)),
      ),
    );

    yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
    yield* SubscriptionRef.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

    const nextState = {
      sessionId,
      initializeResult,
      sessionSetupResult,
      modelConfigId: extractModelConfigId(sessionSetupResult),
    } satisfies AcpStartedState;
    return nextState;
  });

  const start = shareAttempt(
    startStateRef,
    (commit) =>
      startOnce.pipe(
        Effect.tap((result) =>
          notificationSemaphore.withPermit(
            Effect.uninterruptible(
              Effect.gen(function* () {
                const error = yield* Ref.get(terminationErrorRef);
                if (Option.isSome(error)) {
                  return yield* error.value;
                }
                yield* commit(result);
                const changeCountBeforeMetadata = yield* Ref.get(sessionChangeCountRef);
                const metadata = startupMetadata;
                startupMetadata = [];
                for (const notification of metadata) {
                  if (notification.sessionId === result.sessionId) {
                    yield* processSessionUpdate(notification);
                  }
                }
                yield* followLateSessionLoad(result, changeCountBeforeMetadata);
              }),
            ),
          ),
        ),
      ),
    () => {
      startupMetadata = [];
    },
  );

  const drainEvents = Effect.gen(function* () {
    if (yield* Ref.get(stoppingRef)) {
      return;
    }
    const acknowledge = yield* Deferred.make<void>();
    yield* notificationSemaphore.withPermit(
      Effect.gen(function* () {
        const startState = yield* Ref.get(startStateRef);
        if (
          startState._tag !== "Started" ||
          inFlightPromptsForSession(startState.result.sessionId).length === 0
        ) {
          yield* Ref.set(assistantUpdatesOpenRef, false);
          yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
        }
        yield* Queue.offer(eventQueue, { _tag: "EventStreamBarrier", acknowledge });
      }),
    );
    yield* Effect.raceFirst(Deferred.await(acknowledge), Deferred.await(runtimeClosed));
  });

  const retireRuntime = Effect.fn("AcpSessionRuntime.retireRuntime")(function* (
    error: EffectAcpErrors.AcpError,
  ) {
    yield* recordTermination(error);
    yield* pooled === undefined
      ? privateProcess!.child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore)
      : pooled.closeSession().pipe(Effect.ignore);
  });

  const joinPrompt = (
    fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
  ) =>
    Fiber.join(fiber).pipe(
      Effect.catchCauseIf(
        (cause) => !waitForPromptOnCancel && Cause.hasInterruptsOnly(cause),
        (_cause) =>
          Effect.succeed({ stopReason: "cancelled" } satisfies EffectAcpSchema.PromptResponse),
      ),
    );

  const cancel = Effect.gen(function* () {
    const started = yield* getStartedState;
    const activePrompts = inFlightPromptsForSession(started.sessionId);
    const sendCancel = Effect.raceFirst(
      acp.agent.cancel({
        sessionId: started.sessionId,
        ...(options.cancelMeta === undefined ? {} : { _meta: options.cancelMeta }),
      }),
      Deferred.await(runtimeClosed).pipe(
        Effect.andThen(Ref.get(terminationErrorRef)),
        Effect.flatMap((error) =>
          Effect.fail(
            Option.getOrElse(
              error,
              () =>
                new EffectAcpErrors.AcpTransportError({
                  operation: "call-rpc",
                  method: "session/cancel",
                  detail: "The ACP runtime closed before session/cancel completed.",
                  cause: undefined,
                }),
            ),
          ),
        ),
      ),
    );
    // An agent drops a cancel that reaches it before the prompt it targets.
    const promptsQueued = Effect.forEach(activePrompts, awaitPromptQueued, {
      concurrency: "unbounded",
      discard: true,
    });
    if (!waitForPromptOnCancel) {
      if (options.interruptPromptOnCancel === false) {
        yield* promptsQueued.pipe(
          Effect.timeoutOption(options.cancelTimeout ?? defaultCancelTimeout),
        );
        return yield* sendCancel;
      }
      yield* Effect.forEach(
        activePrompts,
        (prompt) =>
          Fiber.interrupt(prompt.fiber).pipe(Effect.ignore, Effect.andThen(finishPrompt(prompt))),
        { concurrency: "unbounded", discard: true },
      );
      // Write cancel before a replacement prompt can reach the agent.
      yield* sendCancel.pipe(Effect.ignore);
      return;
    }

    const completed = yield* Effect.gen(function* () {
      if (activePrompts.length === 0) {
        yield* sendCancel;
        return Exit.void;
      }
      // Queue cancel after its prompts, and keep the lane until the native prompts end.
      yield* promptsQueued;
      if (activePrompts.some((prompt) => prompt.fiber.pollUnsafe() === undefined)) {
        yield* sendCancel;
      }
      const results = yield* Effect.forEach(activePrompts, (prompt) =>
        Fiber.await(prompt.fiber).pipe(
          Effect.tap(() =>
            Effect.raceFirst(Deferred.await(prompt.completed), Deferred.await(runtimeClosed)),
          ),
        ),
      );
      if (Option.isNone(yield* Ref.get(terminationErrorRef))) {
        yield* drainEvents;
      }
      return Exit.asVoid(results.find(Exit.isFailure) ?? Exit.void);
    }).pipe(Effect.timeoutOption(options.cancelTimeout ?? defaultCancelTimeout));
    if (Option.isNone(completed)) {
      const error = new EffectAcpErrors.AcpTransportError({
        operation: "call-rpc",
        method: "session/cancel",
        detail:
          pooled === undefined
            ? "The ACP agent did not finish cancellation. Its process was stopped."
            : "The ACP agent did not finish cancellation. Its session was retired.",
        cause: undefined,
      });
      yield* retireRuntime(error);
      return yield* error;
    }
    if (Exit.isFailure(completed.value)) {
      return yield* Effect.failCause(completed.value.cause);
    }
  });

  return {
    handleRequestPermission: acp.handleRequestPermission,
    handleElicitation: acp.handleElicitation,
    handleMcpConnect: acp.handleMcpConnect,
    handleMcpMessage: acp.handleMcpMessage,
    handleMcpDisconnect: acp.handleMcpDisconnect,
    handleMcpNotification: acp.handleMcpNotification,
    mcpTransport: Effect.sync(() => mcpTransport),
    handleReadTextFile: acp.handleReadTextFile,
    handleWriteTextFile: acp.handleWriteTextFile,
    handleCreateTerminal: acp.handleCreateTerminal,
    handleTerminalOutput: acp.handleTerminalOutput,
    handleTerminalWaitForExit: acp.handleTerminalWaitForExit,
    handleTerminalKill: acp.handleTerminalKill,
    handleTerminalRelease: acp.handleTerminalRelease,
    handleSessionUpdate: acp.handleSessionUpdate,
    handleElicitationComplete: acp.handleElicitationComplete,
    handleUnknownExtRequest: acp.handleUnknownExtRequest,
    handleUnknownExtNotification: acp.handleUnknownExtNotification,
    handleExtRequest: acp.handleExtRequest,
    handleExtNotification: acp.handleExtNotification,
    initialize: () => initialize,
    authenticate: (methodId) =>
      initialize.pipe(
        Effect.andThen(
          runLoggedRequest("authenticate", { methodId }, acp.agent.authenticate({ methodId })),
        ),
        Effect.asVoid,
      ),
    start: () => start,
    getEvents: () => Stream.fromQueue(eventQueue),
    drainEvents,
    getModeState: Ref.get(modeStateRef),
    getConfigOptions: SubscriptionRef.get(configOptionsRef),
    loadSession: (sessionId, activationOptions) =>
      start.pipe(
        Effect.flatMap((started) => {
          const mcp = sessionMcpServers(started.initializeResult, activationOptions);
          const requestPayload = {
            sessionId,
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: mcp.servers,
          } satisfies EffectAcpSchema.LoadSessionRequest;
          return runLoadSessionWithReplayIdle(requestPayload, started.initializeResult).pipe(
            Effect.flatMap((response) => adoptSession(sessionId, response)),
            Effect.tap(() => commitMcpTransport(mcp.transport)),
          );
        }),
        Effect.tap((started) => followLateSessionLoad(started)),
      ),
    resumeSession: (sessionId, activationOptions) =>
      start.pipe(
        Effect.tap(() => cancelLateSessionLoad),
        Effect.flatMap((started) => {
          const mcp = sessionMcpServers(started.initializeResult, activationOptions);
          const requestPayload = {
            sessionId,
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: mcp.servers,
          } satisfies EffectAcpSchema.ResumeSessionRequest;
          return runLoggedRequest(
            "session/resume",
            requestPayload,
            // A pooled lease bounds its own setup and retires its slot on timeout.
            pooled === undefined
              ? withRequestTimeout("session/resume", acp.agent.resumeSession(requestPayload))
              : acp.agent.resumeSession(requestPayload),
          ).pipe(
            Effect.flatMap((response) => adoptSession(sessionId, response)),
            Effect.tap(() => commitMcpTransport(mcp.transport)),
          );
        }),
      ),
    forkSession: (sessionId, activationOptions, meta) =>
      start.pipe(
        Effect.tap(() => cancelLateSessionLoad),
        Effect.flatMap((started) => {
          const mcp = sessionMcpServers(started.initializeResult, activationOptions);
          const requestPayload = {
            sessionId,
            cwd: options.cwd,
            ...sessionSetupFields(started.initializeResult),
            mcpServers: mcp.servers,
            ...(meta === undefined ? {} : { _meta: meta }),
          } satisfies EffectAcpSchema.ForkSessionRequest;
          return runLoggedRequest(
            "session/fork",
            requestPayload,
            withRequestTimeout("session/fork", acp.agent.forkSession(requestPayload)),
          ).pipe(
            Effect.flatMap((response) => adoptSession(response.sessionId, response)),
            Effect.tap(() => commitMcpTransport(mcp.transport)),
          );
        }),
      ),
    closeSession:
      pooled?.closeSession ??
      ((sessionId) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId: sessionId ?? started.sessionId,
            } satisfies EffectAcpSchema.CloseSessionRequest;
            return runLoggedRequest(
              "session/close",
              requestPayload,
              acp.agent.closeSession(requestPayload),
            );
          }),
        )),
    deleteSession: (sessionId) =>
      initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.sessionCapabilities?.delete != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise session/delete support",
            }),
        ),
        Effect.andThen(
          runLoggedRequest("session/delete", { sessionId }, acp.agent.deleteSession({ sessionId })),
        ),
      ),
    listProviders: initialize.pipe(
      Effect.filterOrFail(
        (initialized) => initialized.agentCapabilities?.providers != null,
        () =>
          new EffectAcpErrors.AcpRequestError({
            code: -32601,
            errorMessage: "ACP agent does not advertise provider configuration support",
          }),
      ),
      Effect.andThen(runLoggedRequest("providers/list", {}, acp.agent.listProviders({}))),
    ),
    setProvider: (provider) =>
      initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.providers != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise provider configuration support",
            }),
        ),
        Effect.andThen(
          runLoggedRequest(
            "providers/set",
            {
              ...provider,
              ...(provider.headers === undefined
                ? {}
                : {
                    headers: Object.fromEntries(
                      Object.keys(provider.headers).map((name) => [name, "[redacted]"]),
                    ),
                  }),
            },
            acp.agent.setProvider(provider),
          ),
        ),
      ),
    disableProvider: (providerId) => {
      const request = { providerId } satisfies EffectAcpSchema.DisableProviderRequest;
      return initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.providers != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise provider configuration support",
            }),
        ),
        Effect.andThen(
          runLoggedRequest("providers/disable", request, acp.agent.disableProvider(request)),
        ),
      );
    },
    logout: initialize.pipe(
      Effect.filterOrFail(
        (initialized) => initialized.agentCapabilities?.auth?.logout != null,
        () =>
          new EffectAcpErrors.AcpRequestError({
            code: -32601,
            errorMessage: "ACP agent does not advertise logout support",
          }),
      ),
      Effect.andThen(runLoggedRequest("logout", {}, acp.agent.logout({}))),
    ),
    ...(pooled?.beginPromptUsage === undefined
      ? {}
      : {
          flushPromptUsage: () => {
            for (const finish of pendingPromptUsage) finish(false);
          },
        }),
    prompt: (payload, promptOptions?) =>
      promptSerializationSemaphore
        .withPermit(
          Effect.acquireUseRelease(
            promptDispatchSemaphore.withPermit(
              Effect.gen(function* () {
                const started = yield* getStartedState;
                yield* closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef });
                yield* Ref.set(assistantUpdatesOpenRef, true);
                const requestPayload = {
                  sessionId: started.sessionId,
                  ...payload,
                } satisfies EffectAcpSchema.PromptRequest;
                const completed = yield* Deferred.make<void>();
                const queued = yield* Deferred.make<void>();
                const fiber = yield* runLoggedRequest(
                  "session/prompt",
                  requestPayload,
                  Effect.suspend(() => {
                    const onUsage = promptOptions?.onUsage;
                    const begin = onUsage === undefined ? undefined : pooled?.beginPromptUsage;
                    const promptId =
                      begin === undefined
                        ? undefined
                        : `${assistantItemRuntimeId}:${++promptUsageSequence}`;
                    const tracker =
                      promptId === undefined ? undefined : begin?.(started.sessionId, promptId);
                    const prompt = acp.agent
                      .prompt(
                        tracker === undefined || promptId === undefined
                          ? requestPayload
                          : {
                              ...requestPayload,
                              _meta: {
                                ...requestPayload._meta,
                                [ACP_USAGE_PROMPT_META_KEY]: promptId,
                              },
                            },
                      )
                      .pipe(
                        Effect.provideService(EffectAcpProtocol.AcpOutgoingQueued, queued),
                        Effect.ensuring(Deferred.succeed(queued, undefined)),
                      );
                    if (tracker === undefined || onUsage === undefined) return prompt;
                    const finish = (joined: boolean) => {
                      if (!pendingPromptUsage.delete(finish)) return;
                      const sample = tracker.finish(joined);
                      if (sample !== undefined) onUsage(sample);
                    };
                    pendingPromptUsage.add(finish);
                    const collect = tracker.awaitEnd.pipe(Effect.map((joined) => finish(joined)));
                    return prompt.pipe(
                      Effect.tap(() => collect),
                      Effect.tapError(() => collect),
                      Effect.ensuring(Effect.sync(() => finish(false))),
                    );
                  }),
                ).pipe(Effect.forkIn(runtimeScope));
                const active = {
                  sessionId: started.sessionId,
                  fiber,
                  completed,
                  queued,
                } satisfies AcpActivePrompt;
                promptEpoch += 1;
                inFlightPrompts.add(active);
                if (promptOptions?.dispatched) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                return active;
              }).pipe(notificationSemaphore.withPermit),
            ),
            (activePrompt) => {
              const settled = joinPrompt(activePrompt.fiber).pipe(
                Effect.tap(() =>
                  closeActiveAssistantSegment({ queue: eventQueue, assistantSegmentRef }),
                ),
                Effect.map((response) => ({ _tag: "Settled" as const, response })),
              );
              return promptOptions?.released === undefined
                ? settled
                : Effect.raceFirst(
                    settled,
                    Deferred.await(promptOptions.released).pipe(
                      Effect.as({ _tag: "Released" as const, fiber: activePrompt.fiber }),
                    ),
                  );
            },
            (activePrompt, result) =>
              Effect.gen(function* () {
                if (Exit.isSuccess(result) && result.value._tag === "Released") {
                  yield* Fiber.await(activePrompt.fiber).pipe(
                    Effect.andThen(finishPrompt(activePrompt)),
                    Effect.forkIn(runtimeScope),
                  );
                  return;
                }
                if (
                  waitForPromptOnCancel &&
                  Exit.isFailure(result) &&
                  Cause.hasInterrupts(result.cause)
                ) {
                  yield* retireRuntime(
                    new EffectAcpErrors.AcpTransportError({
                      method: "session/prompt",
                      detail: "The ACP prompt stopped before the agent confirmed completion.",
                      cause: undefined,
                    }),
                  );
                }
                yield* Fiber.interrupt(activePrompt.fiber).pipe(Effect.ignore);
                yield* finishPrompt(activePrompt);
              }),
          ),
        )
        .pipe(
          Effect.flatMap((outcome) =>
            outcome._tag === "Settled"
              ? Effect.succeed(outcome.response)
              : joinPrompt(outcome.fiber),
          ),
        ),
    // Cancel holds the dispatch permit, so a next prompt cannot reach the agent ahead of it and
    // take the cancel meant for the prompt before.
    cancel: promptDispatchSemaphore.withPermit(cancel),
    ...(privateProcess !== undefined && options.ownDetachedProcessGroup === true
      ? { terminateProcessGroup: privateProcess.terminateProcessGroup }
      : {}),
    // A session's mode is its `category: "mode"` config option. ACP v1 agents
    // that only advertise `modes` (gemini-cli) take `session/set_mode`
    // instead, which ACP v2 removed.
    setMode: Effect.fn("AcpSessionRuntime.setMode")(function* (modeId) {
      const modeState = yield* Ref.get(modeStateRef);
      const modeConfigOption = (yield* SubscriptionRef.get(configOptionsRef))?.find(
        (option) => option.category === "mode" && option.type === "select",
      );
      // The mode option and the legacy mode state can disagree (a write's result racing a
      // mode update); neither is then trusted, so the write goes out.
      const representationsDisagree =
        modeConfigOption !== undefined &&
        modeState !== undefined &&
        modeConfigOption.currentValue !== modeState.currentModeId &&
        modeState.availableModes.some((mode) => mode.id === modeConfigOption.currentValue);
      if (
        !modeWriteUnconfirmed &&
        !representationsDisagree &&
        modeState?.currentModeId === modeId
      ) {
        return {} satisfies EffectAcpSchema.SetSessionModeResponse;
      }
      // A mode update the agent pushed while the write was in flight is newer than its result,
      // so the result then leaves the mode as that update set it.
      const modeUpdatesBefore = yield* Ref.get(modeUpdates);
      const markUnconfirmed = Effect.sync(() => {
        modeWriteUnconfirmed = true;
      });
      const applyMode = (nextModeId: string) =>
        Effect.sync(() => {
          modeWriteUnconfirmed = false;
        }).pipe(
          Effect.andThen(Ref.get(modeUpdates)),
          Effect.flatMap((modeUpdatesNow) =>
            modeUpdatesNow === modeUpdatesBefore ? updateCurrentModeId(nextModeId) : Effect.void,
          ),
        );
      if (modeConfigOption === undefined && modeState !== undefined) {
        const started = yield* getStartedState;
        const payload = { sessionId: started.sessionId, modeId };
        yield* runLoggedSessionWrite(
          "session/set_mode",
          payload,
          withRequestTimeout("session/set_mode", acp.agent.setSessionMode(payload)),
        ).pipe(Effect.onError(() => markUnconfirmed));
        yield* applyMode(modeId);
        return {} satisfies EffectAcpSchema.SetSessionModeResponse;
      }
      const response = yield* setConfigOption(modeConfigOption?.id ?? "mode", modeId, {
        resendCurrentValue: modeWriteUnconfirmed || representationsDisagree,
      }).pipe(Effect.onError(() => markUnconfirmed));
      yield* applyMode(parseSessionModeState(response)?.currentModeId ?? modeId);
      return {} satisfies EffectAcpSchema.SetSessionModeResponse;
    }),
    setSessionModel: (modelId, meta) =>
      getStartedState.pipe(
        Effect.flatMap((started) => {
          const payload = {
            sessionId: started.sessionId,
            modelId,
            ...(meta === undefined ? {} : { _meta: meta }),
          };
          return runLoggedSessionWrite(
            "session/set_model",
            payload,
            withRequestTimeout("session/set_model", acp.agent.setSessionModel(payload)),
          );
        }),
      ),
    setConfigOption,
    setModel: (model) =>
      getStartedState.pipe(
        Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
        Effect.asVoid,
      ),

    request: (method, payload) =>
      ensureConnected.pipe(
        Effect.andThen(runLoggedRequest(method, payload, acp.raw.request(method, payload))),
      ),
    notify: (method, payload) =>
      ensureConnected.pipe(Effect.andThen(acp.raw.notify(method, payload))),
  } satisfies AcpSessionRuntime["Service"];
});

export const layer = (
  options: RuntimeOptions,
): Layer.Layer<
  AcpSessionRuntime,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom
> => Layer.effect(AcpSessionRuntime, make(options));

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
  return currentValue.trim() === String(value).trim();
}

function withModeOptionValue(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modeId: string,
  onlyListedValue = false,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return configOptions.map((option) =>
    option.category === "mode" &&
    option.type === "select" &&
    (!onlyListedValue || collectSessionConfigOptionValues(option).includes(modeId))
      ? { ...option, currentValue: modeId }
      : option,
  );
}

function isStartupMetadataUpdate(notification: EffectAcpSchema.SessionNotification): boolean {
  switch (notification.update.sessionUpdate) {
    case "current_mode_update":
    case "config_option_update":
    case "available_commands_update":
      return true;
    default:
      return false;
  }
}

const handleSessionUpdate =
  /* Provider events include streaming deltas; avoid a span for each update. */
  Effect.fnUntraced(function* ({
    queue,
    modeStateRef,
    configOptionsRef,
    toolCallsRef,
    promptEpoch,
    shownToolCallIds,
    assistantSegmentRef,
    assistantItemRuntimeId,
    params,
  }: {
    readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
    readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
    readonly configOptionsRef: SubscriptionRef.SubscriptionRef<
      ReadonlyArray<EffectAcpSchema.SessionConfigOption>
    >;
    readonly toolCallsRef: Ref.Ref<Map<string, AcpToolCallTrackedState>>;
    readonly promptEpoch: number;
    readonly shownToolCallIds: Set<string>;
    readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
    readonly assistantItemRuntimeId: string;
    readonly params: EffectAcpSchema.SessionNotification;
  }): Effect.fn.Return<void> {
    if (params.update.sessionUpdate === "config_option_update") {
      const configOptions = params.update.configOptions;
      yield* SubscriptionRef.set(configOptionsRef, configOptions);
      yield* Ref.update(
        modeStateRef,
        (current) => parseSessionModeState({ configOptions }) ?? current,
      );
    }
    const parsed = parseSessionUpdateEvent(params);
    const modeId = parsed.modeId;
    if (modeId) {
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? current : updateModeState(current, modeId),
      );
      // A mode-only update would otherwise leave the mode option showing the old mode.
      const configOptions = yield* SubscriptionRef.get(configOptionsRef);
      const isStaleMode = (option: (typeof configOptions)[number]) =>
        option.category === "mode" && option.type === "select" && option.currentValue !== modeId;
      if (configOptions.some(isStaleMode)) {
        yield* SubscriptionRef.set(configOptionsRef, withModeOptionValue(configOptions, modeId));
      }
    }
    for (const event of parsed.events) {
      if (event._tag === "ToolCallUpdated") {
        const { merged, decision, active } = yield* Ref.modify(toolCallsRef, (current) => {
          const existing = current.get(event.toolCall.toolCallId);
          // A new call can reuse the ID of one an earlier prompt left open; it inherits nothing.
          const reused =
            params.update.sessionUpdate === "tool_call" &&
            existing !== undefined &&
            existing.promptEpoch !== promptEpoch &&
            event.toolCall.status !== "completed" &&
            event.toolCall.status !== "failed";
          const tracked = reused ? undefined : existing;
          const previous = tracked?.state;
          const nextToolCall = mergeToolCallState(previous, event.toolCall);
          const decision = decideToolCallUpdateEmission({
            previous,
            next: nextToolCall,
            lastEmittedDetailLength: tracked?.lastEmittedDetailLength,
            skippedSinceEmit: tracked?.skippedSinceEmit ?? 0,
          });
          const next = new Map(current);
          if (nextToolCall.status === "completed" || nextToolCall.status === "failed") {
            next.delete(nextToolCall.toolCallId);
          } else {
            next.set(nextToolCall.toolCallId, {
              state: nextToolCall,
              promptEpoch,
              lastEmittedDetailLength: decision.emit
                ? toolCallProgressLength(nextToolCall)
                : tracked?.lastEmittedDetailLength,
              skippedSinceEmit: decision.skippedSinceEmit,
            });
          }
          return [{ merged: nextToolCall, decision, active: tracked !== undefined }, next] as const;
        });
        if (!decision.emit) {
          continue;
        }
        if (!shownToolCallIds.has(merged.toolCallId)) {
          shownToolCallIds.add(merged.toolCallId);
          if (shownToolCallIds.size > MAX_SHOWN_TOOL_CALL_IDS) {
            shownToolCallIds.delete(shownToolCallIds.values().next().value!);
          }
          if (!active) yield* closeActiveAssistantSegment({ queue, assistantSegmentRef });
        }
        yield* Queue.offer(queue, {
          _tag: "ToolCallUpdated",
          toolCall: merged,
          rawPayload: event.rawPayload,
        });
        continue;
      }
      if (event._tag === "ContentDelta") {
        if (event.text.trim().length === 0) {
          const assistantSegmentState = yield* Ref.get(assistantSegmentRef);
          if (!assistantSegmentState.activeItemId) {
            continue;
          }
        }
        const itemId = yield* ensureActiveAssistantSegment({
          queue,
          assistantSegmentRef,
          sessionId: params.sessionId,
          assistantItemRuntimeId,
        });
        yield* Queue.offer(queue, {
          ...event,
          itemId,
        });
        continue;
      }
      yield* Queue.offer(queue, event);
    }
  });

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) {
    return modeState;
  }
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? {
        ...modeState,
        currentModeId: normalized,
      }
    : modeState;
}

const assistantItemId = (sessionId: string, runtimeId: string, segmentIndex: number) =>
  `assistant:${sessionId}:runtime:${runtimeId}:segment:${segmentIndex}`;

const ensureActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
  sessionId,
  assistantItemRuntimeId,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly sessionId: string;
  readonly assistantItemRuntimeId: string;
}) =>
  Ref.modify<AcpAssistantSegmentState, EnsureActiveAssistantSegmentResult>(
    assistantSegmentRef,
    (current) => {
      if (current.activeItemId) {
        return [{ itemId: current.activeItemId }, current] as const;
      }
      const itemId = assistantItemId(sessionId, assistantItemRuntimeId, current.nextSegmentIndex);
      return [
        {
          itemId,
          startedEvent: {
            _tag: "AssistantItemStarted",
            itemId,
          } satisfies Extract<AcpParsedSessionEvent, { readonly _tag: "AssistantItemStarted" }>,
        },
        {
          nextSegmentIndex: current.nextSegmentIndex + 1,
          activeItemId: itemId,
        } satisfies AcpAssistantSegmentState,
      ] as const;
    },
  ).pipe(
    Effect.flatMap((result) =>
      result.startedEvent
        ? Queue.offer(queue, result.startedEvent).pipe(Effect.as(result.itemId))
        : Effect.succeed(result.itemId),
    ),
  );

const closeActiveAssistantSegment = ({
  queue,
  assistantSegmentRef,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
}) =>
  Ref.modify(assistantSegmentRef, (current) => {
    if (!current.activeItemId) {
      return [undefined, current] as const;
    }
    return [
      {
        _tag: "AssistantItemCompleted",
        itemId: current.activeItemId,
      } satisfies AcpParsedSessionEvent,
      {
        nextSegmentIndex: current.nextSegmentIndex,
      } satisfies AcpAssistantSegmentState,
    ] as const;
  }).pipe(Effect.flatMap((event) => (event ? Queue.offer(queue, event) : Effect.void)));

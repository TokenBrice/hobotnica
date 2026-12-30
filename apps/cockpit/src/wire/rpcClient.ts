import type {
  RpcCauseReason,
  RpcClientFrame,
  RpcExitFailure,
  RpcExitSuccess,
  RpcRequestId,
  WireOrchestrationV2DispatchCommandResult,
  WirePublicOrchestrationV2Command,
  WireWsStreamRpcMap,
  WireWsStreamRpcTag,
  WireWsUnaryRpcMap,
  WireWsUnaryRpcTag,
} from "@hobotnica/contracts/cockpitWireTypes";

export const COCKPIT_WS_PING_INTERVAL_MS = 5_000;
export const COCKPIT_WS_WATCHDOG_TIMEOUT_MS = 45_000;
/** Matches the watchdog, so waking from suspend does not start a reconnect storm. */
export const COCKPIT_WS_OPENING_TIMEOUT_MS = 45_000;
const COCKPIT_WS_INITIAL_RECONNECT_MS = 250;
const COCKPIT_WS_MAX_RECONNECT_MS = 5_000;
const COCKPIT_WS_DEFAULT_CALL_TIMEOUT_MS = 30_000;
const COCKPIT_WS_SESSION_CHECK_TIMEOUT_MS = 5_000;

export type CockpitRpcConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unauthenticated"
  | "closed";

export type CockpitRpcErrorKind =
  | "fail"
  | "die"
  | "interrupt"
  | "defect"
  | "disconnected"
  | "timeout"
  | "protocol"
  /** This client's own frame or lifecycle handler threw; the wire is fine. */
  | "handler";

export interface CockpitRpcErrorOptions {
  readonly kind: CockpitRpcErrorKind;
  readonly message: string;
  readonly tag?: string | null;
  readonly rpcTag?: string;
  readonly requestId?: RpcRequestId;
  readonly rawError?: unknown;
  readonly retryable?: boolean;
}

export class CockpitRpcError extends Error {
  readonly kind: CockpitRpcErrorKind;
  readonly tag: string | null;
  readonly rpcTag?: string;
  readonly requestId?: RpcRequestId;
  readonly rawError?: unknown;
  readonly retryable: boolean;

  constructor(options: CockpitRpcErrorOptions) {
    super(options.message);
    this.name = "CockpitRpcError";
    this.kind = options.kind;
    this.tag = options.tag ?? null;
    if (options.rpcTag !== undefined) this.rpcTag = options.rpcTag;
    if (options.requestId !== undefined) this.requestId = options.requestId;
    if (options.rawError !== undefined) this.rawError = options.rawError;
    this.retryable =
      options.retryable ??
      (options.kind === "disconnected" || options.kind === "timeout" || options.kind === "handler");
  }
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: {
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  removeEventListener?(type: "open", listener: () => void): void;
  removeEventListener?(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  removeEventListener?(
    type: "close",
    listener: (event: {
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    }) => void,
  ): void;
  removeEventListener?(type: "error", listener: (event: unknown) => void): void;
}

export interface RpcStreamHandlers<TValue> {
  readonly onValue: (value: TValue) => void | Promise<void>;
  readonly onChunkBatch?: (values: ReadonlyArray<TValue>) => void | Promise<void>;
  readonly onEnd?: () => void;
  readonly onError?: (error: CockpitRpcError) => void;
}

export interface RpcSubscriptionHandle {
  readonly requestId: string;
  readonly unsubscribe: () => void;
}

export interface RpcCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface UnaryRetryOptions {
  readonly maxRetries?: number;
  readonly reconnectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly onRetry?: () => void;
}

export interface CockpitRpcClientOptions {
  readonly url?: string | (() => string);
  readonly webSocketFactory?: (url: string) => WebSocketLike;
  readonly checkSession?: (signal: AbortSignal) => Promise<boolean>;
  readonly pingIntervalMs?: number;
  readonly watchdogTimeoutMs?: number;
  readonly openingTimeoutMs?: number;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly reconnectJitterRatio?: number;
  readonly random?: () => number;
  readonly onStateChange?: (
    state: CockpitRpcConnectionState,
    previous: CockpitRpcConnectionState,
  ) => void;
  readonly onReconnect?: (attempt: number) => void;
  readonly onDisconnect?: (event: {
    readonly code: number;
    readonly reason: string;
    readonly wasClean: boolean;
  }) => void;
  readonly onDefect?: (error: CockpitRpcError) => void;
}

const WS_OPEN_READY_STATE = 1;
const UNAUTH_CLOSE_CODES = new Set([1008, 4401, 4403]);
type VoidUnaryRpcTag = {
  [Tag in WireWsUnaryRpcTag]: WireWsUnaryRpcMap[Tag]["response"] extends void ? Tag : never;
}[WireWsUnaryRpcTag];
const VOID_UNARY_RPC_TAGS = {
  "secrets.answerRequest": true,
  "shell.openInEditor": true,
  "shell.openExternal": true,
  "attachments.delete": true,
} satisfies Record<VoidUnaryRpcTag, true>;

function toHandlerError(
  error: unknown,
  request: Pick<CockpitRpcErrorOptions, "rpcTag" | "requestId"> = {},
): CockpitRpcError {
  return error instanceof CockpitRpcError
    ? error
    : new CockpitRpcError({
        ...request,
        kind: "handler",
        message: error instanceof Error ? error.message : String(error),
        rawError: error,
      });
}

export function resolveCockpitWsUrl(loc?: Pick<Location, "protocol" | "host">): string {
  const target = loc ?? globalThis.window?.location;
  if (!target || !target.host) {
    throw new CockpitRpcError({
      kind: "protocol",
      message: "Cannot resolve single-origin WebSocket URL without window.location.",
      retryable: false,
    });
  }
  const protocol = target.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${target.host}/ws?orchestrationProtocol=2`;
}

function extractMessageFromUnknown(
  value: unknown,
  fallback: string,
): {
  readonly message: string;
  readonly tag: string | null;
} {
  if (typeof value === "string" && value.trim().length > 0) {
    return { message: value, tag: null };
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Readonly<Record<string, unknown>>;
    const tag = typeof record._tag === "string" ? record._tag : null;
    const detail =
      typeof record.detail === "string" && record.detail.length > 0 ? record.detail : null;
    const msg =
      typeof record.message === "string" && record.message.length > 0 ? record.message : null;
    if (detail !== null) return { message: detail, tag };
    if (msg !== null) return { message: msg, tag };
    if (tag !== null) return { message: tag, tag };
  }
  return { message: fallback, tag: null };
}

function isFrameObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCauseReason(value: unknown): value is RpcCauseReason {
  if (!isFrameObject(value)) return false;
  switch (value._tag) {
    case "Fail":
      return "error" in value;
    case "Die":
      return "defect" in value;
    case "Interrupt":
      return value.fiberId == null || typeof value.fiberId === "number";
    default:
      return false;
  }
}

function normalizeCauseReasons(cause: unknown): ReadonlyArray<RpcCauseReason> {
  if (Array.isArray(cause)) return cause.filter(isCauseReason);
  return isCauseReason(cause) ? [cause] : [];
}

type ReceivedRpcExitFailure = Omit<RpcExitFailure, "cause"> & { readonly cause: unknown };

function isRpcExit(value: unknown): value is RpcExitSuccess | ReceivedRpcExitFailure {
  if (!isFrameObject(value)) return false;
  if (value._tag === "Success") return true;
  if (value._tag !== "Failure") return false;
  const isReason = (reason: unknown) =>
    isFrameObject(reason) &&
    typeof reason._tag === "string" &&
    (reason._tag === "Fail" || reason._tag === "Die" || reason._tag === "Interrupt"
      ? isCauseReason(reason)
      : true);
  const { cause } = value;
  return Array.isArray(cause) ? cause.every(isReason) : isReason(cause);
}

function isRpcRequestId(value: unknown): value is RpcRequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export function decodeRpcExitFailure(
  exit: ReceivedRpcExitFailure,
  rpcTag?: string,
  requestId?: RpcRequestId,
): CockpitRpcError {
  const reasons = normalizeCauseReasons(exit.cause);
  for (const reason of reasons) {
    if (reason._tag === "Fail") {
      const extracted = extractMessageFromUnknown(
        reason.error,
        rpcTag ? `RPC ${rpcTag} failed.` : "RPC request failed.",
      );
      return new CockpitRpcError({
        kind: "fail",
        message: extracted.message,
        tag: extracted.tag,
        ...(rpcTag === undefined ? {} : { rpcTag }),
        ...(requestId === undefined ? {} : { requestId }),
        rawError: reason.error,
        retryable: false,
      });
    }
  }
  for (const reason of reasons) {
    if (reason._tag === "Die") {
      const extracted = extractMessageFromUnknown(
        reason.defect,
        rpcTag ? `RPC ${rpcTag} crashed with defect.` : "RPC request crashed with defect.",
      );
      return new CockpitRpcError({
        kind: "die",
        message: extracted.message,
        tag: extracted.tag,
        ...(rpcTag === undefined ? {} : { rpcTag }),
        ...(requestId === undefined ? {} : { requestId }),
        rawError: reason.defect,
        retryable: false,
      });
    }
  }
  for (const reason of reasons) {
    if (reason._tag === "Interrupt") {
      return new CockpitRpcError({
        kind: "interrupt",
        message: rpcTag ? `RPC ${rpcTag} interrupted.` : "RPC request interrupted.",
        ...(rpcTag === undefined ? {} : { rpcTag }),
        ...(requestId === undefined ? {} : { requestId }),
        rawError: reason,
        retryable: false,
      });
    }
  }
  return new CockpitRpcError({
    kind: "fail",
    message: rpcTag ? `RPC ${rpcTag} failed.` : "RPC request failed.",
    ...(rpcTag === undefined ? {} : { rpcTag }),
    ...(requestId === undefined ? {} : { requestId }),
    rawError: exit.cause,
    retryable: false,
  });
}

export function computeReconnectDelayMs(
  attempt: number,
  options?: {
    readonly initialDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly jitterRatio?: number;
    readonly random?: () => number;
  },
): number {
  const initial = options?.initialDelayMs ?? COCKPIT_WS_INITIAL_RECONNECT_MS;
  const max = options?.maxDelayMs ?? COCKPIT_WS_MAX_RECONNECT_MS;
  const jitterRatio = options?.jitterRatio ?? 0.2;
  const random = options?.random ?? Math.random;
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(max, initial * 2 ** exponent);
  if (jitterRatio <= 0) return Math.round(base);
  const spread = (random() * 2 - 1) * jitterRatio;
  return Math.max(0, Math.min(max, Math.round(base * (1 + spread))));
}

interface PendingUnaryRequest {
  readonly id: string;
  readonly tag: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: CockpitRpcError) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
  readonly cleanupAbort: (() => void) | null;
}

interface ActiveStreamSubscription {
  readonly id: string;
  readonly tag: string;
  readonly socket: WebSocketLike;
  readonly handlers: RpcStreamHandlers<unknown>;
  aborted: boolean;
  ended: boolean;
  asyncPending: boolean;
  pendingChain: Promise<void>;
}

interface ConnectionWaiter {
  readonly resolve: () => void;
  readonly reject: (error: CockpitRpcError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function isThenable(value: unknown): value is PromiseLike<void> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

export class CockpitRpcClient {
  private readonly urlResolver: () => string;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly checkSession?: CockpitRpcClientOptions["checkSession"];
  private readonly pingIntervalMs: number;
  private readonly watchdogTimeoutMs: number;
  private readonly openingTimeoutMs: number;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly reconnectJitterRatio: number;
  private readonly random: () => number;
  private readonly onStateChange?: CockpitRpcClientOptions["onStateChange"];
  private readonly onReconnect?: CockpitRpcClientOptions["onReconnect"];
  private readonly onDisconnect?: CockpitRpcClientOptions["onDisconnect"];
  private readonly onDefect?: CockpitRpcClientOptions["onDefect"];

  private state: CockpitRpcConnectionState = "idle";
  private socket: WebSocketLike | null = null;
  private socketCleanup: (() => void) | null = null;
  private cancelSessionCheck: (() => void) | null = null;
  private nextRequestId = 1;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly pendingUnary = new Map<string, PendingUnaryRequest>();
  private readonly activeStreams = new Map<string, ActiveStreamSubscription>();
  private readonly connectionWaiters = new Set<ConnectionWaiter>();

  constructor(options: CockpitRpcClientOptions = {}) {
    this.urlResolver =
      typeof options.url === "function"
        ? options.url
        : typeof options.url === "string"
          ? () => options.url as string
          : () => resolveCockpitWsUrl();
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.checkSession = options.checkSession;
    this.pingIntervalMs = options.pingIntervalMs ?? COCKPIT_WS_PING_INTERVAL_MS;
    this.watchdogTimeoutMs = options.watchdogTimeoutMs ?? COCKPIT_WS_WATCHDOG_TIMEOUT_MS;
    this.openingTimeoutMs = options.openingTimeoutMs ?? COCKPIT_WS_OPENING_TIMEOUT_MS;
    this.initialReconnectDelayMs =
      options.initialReconnectDelayMs ?? COCKPIT_WS_INITIAL_RECONNECT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? COCKPIT_WS_MAX_RECONNECT_MS;
    this.reconnectJitterRatio = options.reconnectJitterRatio ?? 0.2;
    this.random = options.random ?? Math.random;
    this.onStateChange = options.onStateChange;
    this.onReconnect = options.onReconnect;
    this.onDisconnect = options.onDisconnect;
    this.onDefect = options.onDefect;
  }

  get connectionState(): CockpitRpcConnectionState {
    return this.state;
  }

  connect(): void {
    if (this.state === "connected" && this.isSocketOpen()) return;
    this.clearReconnectTimer();
    this.clearHeartbeatTimers();
    this.cancelSessionCheck?.();
    if (this.socket !== null) {
      this.detachAndCloseSocket(1000, "Replacing connection");
      // The detached socket's close event no longer reaches onClose, so settle its requests here.
      this.failAllInFlight(
        new CockpitRpcError({
          kind: "disconnected",
          message: "WebSocket connection replaced.",
          retryable: true,
        }),
      );
    }
    if (this.state === "closed" || this.state === "unauthenticated") {
      this.hasConnectedOnce = false;
    }
    this.reconnectAttempt = 0;
    this.openSocket(this.hasConnectedOnce ? "reconnecting" : "connecting");
  }

  markUnauthenticated(): void {
    this.clearReconnectTimer();
    this.clearHeartbeatTimers();
    this.cancelSessionCheck?.();
    const current = this.detachSocket();
    this.setState("unauthenticated");
    const error = new CockpitRpcError({
      kind: "disconnected",
      message: "Session is unauthenticated.",
      retryable: false,
    });
    this.failAllInFlight(error);
    this.rejectConnectionWaiters(error);
    if (current !== null) {
      try {
        current.close(4401, "Unauthenticated");
      } catch {
        // Ignore socket close errors when tearing down an unauthenticated session.
      }
    }
  }

  close(): void {
    this.clearReconnectTimer();
    this.clearHeartbeatTimers();
    this.cancelSessionCheck?.();
    const current = this.detachSocket();
    this.setState("closed");
    const error = new CockpitRpcError({
      kind: "disconnected",
      message: "WebSocket client closed.",
      retryable: false,
    });
    this.failAllInFlight(error);
    this.rejectConnectionWaiters(error);
    if (current !== null) {
      try {
        current.close(1000, "Client closed");
      } catch {
        // Ignore socket close errors during teardown.
      }
    }
  }

  waitForConnected(timeoutMs = 15_000): Promise<void> {
    if (this.state === "connected" && this.isSocketOpen()) {
      return Promise.resolve();
    }
    if (this.state === "closed" || this.state === "unauthenticated") {
      return Promise.reject(
        new CockpitRpcError({
          kind: "disconnected",
          message: `Cannot wait for connection while client is ${this.state}.`,
          retryable: false,
        }),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: ConnectionWaiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.connectionWaiters.delete(waiter);
          resolve();
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          this.connectionWaiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {
          this.connectionWaiters.delete(waiter);
          reject(
            new CockpitRpcError({
              kind: "timeout",
              message: "Timed out waiting for WebSocket reconnect.",
              retryable: true,
            }),
          );
        }, timeoutMs),
      };
      this.connectionWaiters.add(waiter);
    });
  }

  callUnary<Tag extends WireWsUnaryRpcTag>(
    tag: Tag,
    payload: WireWsUnaryRpcMap[Tag]["payload"],
    options: RpcCallOptions = {},
  ): Promise<WireWsUnaryRpcMap[Tag]["response"]> {
    if (!this.isSocketOpen()) {
      return Promise.reject(
        new CockpitRpcError({
          kind: "disconnected",
          message: `Cannot call ${tag}: WebSocket is ${this.state}.`,
          rpcTag: tag,
          retryable: true,
        }),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new CockpitRpcError({
          kind: "interrupt",
          message: `RPC ${tag} aborted before send.`,
          rpcTag: tag,
          retryable: false,
        }),
      );
    }

    const id = this.allocateRequestId();
    const timeoutMs = options.timeoutMs ?? COCKPIT_WS_DEFAULT_CALL_TIMEOUT_MS;

    return new Promise<WireWsUnaryRpcMap[Tag]["response"]>((resolve, reject) => {
      const cleanup = (entry: PendingUnaryRequest) => {
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.pendingUnary.delete(id);
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const entry = this.pendingUnary.get(id);
              if (!entry) return;
              cleanup(entry);
              this.sendFrame({ _tag: "Interrupt", requestId: id });
              entry.reject(
                new CockpitRpcError({
                  kind: "timeout",
                  message: `RPC ${tag} timed out after ${timeoutMs}ms.`,
                  rpcTag: tag,
                  requestId: id,
                  retryable: true,
                }),
              );
            }, timeoutMs)
          : null;

      let cleanupAbort: (() => void) | null = null;
      if (options.signal !== undefined) {
        const onAbort = () => {
          const entry = this.pendingUnary.get(id);
          if (!entry) return;
          cleanup(entry);
          this.sendFrame({ _tag: "Interrupt", requestId: id });
          entry.reject(
            new CockpitRpcError({
              kind: "interrupt",
              message: `RPC ${tag} aborted.`,
              rpcTag: tag,
              requestId: id,
              retryable: false,
            }),
          );
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }

      const entry: PendingUnaryRequest = {
        id,
        tag,
        resolve: (value) => resolve(value as WireWsUnaryRpcMap[Tag]["response"]),
        reject,
        timer,
        cleanupAbort,
      };
      this.pendingUnary.set(id, entry);

      const sent = this.sendFrame({
        _tag: "Request",
        id,
        tag,
        payload,
        headers: [],
      });
      if (!sent) {
        cleanup(entry);
        reject(
          new CockpitRpcError({
            kind: "disconnected",
            message: `Failed to send RPC ${tag}: WebSocket disconnected.`,
            rpcTag: tag,
            requestId: id,
            retryable: true,
          }),
        );
      }
    });
  }

  subscribe<Tag extends WireWsStreamRpcTag>(
    tag: Tag,
    payload: WireWsStreamRpcMap[Tag]["payload"],
    handlers: RpcStreamHandlers<WireWsStreamRpcMap[Tag]["response"]>,
  ): RpcSubscriptionHandle {
    if (!this.isSocketOpen() || this.socket === null) {
      throw new CockpitRpcError({
        kind: "disconnected",
        message: `Cannot subscribe to ${tag}: WebSocket is ${this.state}.`,
        rpcTag: tag,
        retryable: true,
      });
    }

    const id = this.allocateRequestId();
    const socket = this.socket;
    const subscription: ActiveStreamSubscription = {
      id,
      tag,
      socket,
      handlers: handlers as RpcStreamHandlers<unknown>,
      aborted: false,
      ended: false,
      asyncPending: false,
      pendingChain: Promise.resolve(),
    };
    this.activeStreams.set(id, subscription);

    const sent = this.sendFrame({
      _tag: "Request",
      id,
      tag,
      payload,
      headers: [],
    });
    if (!sent) {
      subscription.aborted = true;
      subscription.ended = true;
      this.activeStreams.delete(id);
      throw new CockpitRpcError({
        kind: "disconnected",
        message: `Failed to subscribe to ${tag}: WebSocket disconnected.`,
        rpcTag: tag,
        requestId: id,
        retryable: true,
      });
    }

    return {
      requestId: id,
      unsubscribe: () => {
        if (subscription.aborted) return;
        subscription.aborted = true;
        subscription.ended = true;
        this.activeStreams.delete(id);
        if (this.socket === socket && this.isSocketOpen()) {
          this.sendFrame({ _tag: "Interrupt", requestId: id });
        }
      },
    };
  }

  dispatchCommandWithRetry(
    command: WirePublicOrchestrationV2Command,
    options?: UnaryRetryOptions,
  ): Promise<WireOrchestrationV2DispatchCommandResult> {
    return this.callUnaryWithRetry("orchestration.dispatchCommand", command, options);
  }

  async callUnaryWithRetry<Tag extends WireWsUnaryRpcTag>(
    tag: Tag,
    payload: WireWsUnaryRpcMap[Tag]["payload"],
    options: UnaryRetryOptions = {},
  ): Promise<WireWsUnaryRpcMap[Tag]["response"]> {
    const maxRetries = options.maxRetries ?? 2;
    const reconnectTimeoutMs = options.reconnectTimeoutMs ?? 15_000;
    const callOptions: RpcCallOptions =
      options.callTimeoutMs === undefined ? {} : { timeoutMs: options.callTimeoutMs };

    for (let attempt = 0; ; attempt += 1) {
      if (!this.isSocketOpen()) {
        await this.waitForConnected(reconnectTimeoutMs);
      }
      try {
        return await this.callUnary(tag, payload, callOptions);
      } catch (error) {
        const ambiguousTransportFailure =
          error instanceof CockpitRpcError &&
          (error.kind === "disconnected" || error.kind === "timeout") &&
          error.retryable &&
          this.state !== "closed" &&
          this.state !== "unauthenticated";
        if (!ambiguousTransportFailure || attempt >= maxRetries) throw error;
        options.onRetry?.();
      }
    }
  }

  private allocateRequestId(): string {
    return String(this.nextRequestId++);
  }

  private isSocketOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN_READY_STATE;
  }

  private setState(next: CockpitRpcConnectionState): void {
    const previous = this.state;
    if (previous === next) return;
    this.state = next;
    this.notify(() => this.onStateChange?.(next, previous));
  }

  /** Runs consumer code; a throw is reported instead of aborting connection bookkeeping. */
  private notify(run: () => void): void {
    try {
      run();
    } catch (error) {
      try {
        this.onDefect?.(toHandlerError(error));
      } catch {
        // The defect reporter writes through the same consumer that just failed.
      }
    }
  }

  private sendFrame(frame: RpcClientFrame): boolean {
    if (!this.isSocketOpen() || this.socket === null) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private detachSocket(): WebSocketLike | null {
    const current = this.socket;
    const cleanup = this.socketCleanup;
    this.socket = null;
    this.socketCleanup = null;
    cleanup?.();
    return current;
  }

  private detachAndCloseSocket(code: number, reason: string): void {
    const prior = this.detachSocket();
    if (prior !== null && (prior.readyState === 0 || prior.readyState === WS_OPEN_READY_STATE)) {
      try {
        prior.close(code, reason);
      } catch {
        // Ignore socket close errors when replacing or tearing down a socket.
      }
    }
  }

  private openSocket(connectingState: "connecting" | "reconnecting"): void {
    if (this.socket !== null) {
      this.detachAndCloseSocket(1000, "Replacing connection");
    }
    this.setState(connectingState);
    if (this.state !== connectingState) return;
    let socket: WebSocketLike;
    try {
      socket = this.webSocketFactory(this.urlResolver());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    let opened = false;
    // A socket can hang in CONNECTING without ever firing close.
    const openingTimer = setTimeout(() => {
      this.disconnectSocket(socket, "WebSocket opening timed out");
    }, this.openingTimeoutMs);

    const onOpen = () => {
      if (this.socket !== socket) return;
      clearTimeout(openingTimer);
      opened = true;
      const wasReconnect = this.hasConnectedOnce;
      const completedAttempt = this.reconnectAttempt;
      this.hasConnectedOnce = true;
      this.startHeartbeatTimers(socket);
      this.setState("connected");
      // The state listener may have closed or replaced this connection.
      if (this.socket !== socket) return;
      for (const waiter of Array.from(this.connectionWaiters)) {
        waiter.resolve();
      }
      if (wasReconnect) {
        this.notify(() => this.onReconnect?.(completedAttempt));
      }
    };

    const onMessage = (event: { readonly data: unknown }) => {
      if (this.socket !== socket) return;
      this.handleRawMessage(socket, event.data);
    };

    const onError = () => {
      // Browser WebSockets follow error with close; reconnect happens in close handler.
    };

    const onClose = (event: {
      readonly code: number;
      readonly reason: string;
      readonly wasClean: boolean;
    }) => {
      if (this.socket !== socket) return;
      this.detachSocket();
      this.clearHeartbeatTimers();
      const closeInfo = {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      };
      this.notify(() => this.onDisconnect?.(closeInfo));

      if (this.state === "closed" || this.state === "unauthenticated") {
        return;
      }

      if (UNAUTH_CLOSE_CODES.has(event.code)) {
        this.setState("unauthenticated");
        const authError = new CockpitRpcError({
          kind: "disconnected",
          message: event.reason || "WebSocket closed: unauthenticated.",
          retryable: false,
        });
        this.failAllInFlight(authError);
        this.rejectConnectionWaiters(authError);
        return;
      }

      if (this.state === "connected") {
        this.setState("reconnecting");
      }

      const disconnectError = new CockpitRpcError({
        kind: "disconnected",
        message: event.reason || `WebSocket closed (code ${event.code}).`,
        retryable: true,
      });
      this.failAllInFlight(disconnectError);

      if (
        this.checkSession !== undefined &&
        (!opened || event.code === 1000 || event.code === 1001 || event.code === 1006)
      ) {
        const controller = new AbortController();
        const cancel = () => {
          this.cancelSessionCheck = null;
          clearTimeout(timer);
          controller.abort();
        };
        const finish = (authenticated: boolean) => {
          if (this.cancelSessionCheck !== cancel) return;
          this.cancelSessionCheck = null;
          clearTimeout(timer);
          if (authenticated) this.scheduleReconnect();
          else this.markUnauthenticated();
        };
        const retry = () => finish(true);
        const timer = setTimeout(() => {
          controller.abort();
          retry();
        }, COCKPIT_WS_SESSION_CHECK_TIMEOUT_MS);
        this.cancelSessionCheck = cancel;
        void this.checkSession(controller.signal).then(finish, retry);
        return;
      }

      this.scheduleReconnect();
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    this.socketCleanup = () => {
      clearTimeout(openingTimer);
      socket.removeEventListener?.("open", onOpen);
      socket.removeEventListener?.("message", onMessage);
      socket.removeEventListener?.("error", onError);
      socket.removeEventListener?.("close", onClose);
    };
  }

  private startHeartbeatTimers(socket: WebSocketLike): void {
    this.clearHeartbeatTimers();
    this.pingTimer = setInterval(() => {
      if (this.socket !== socket || !this.isSocketOpen()) return;
      this.sendFrame({ _tag: "Ping" });
    }, this.pingIntervalMs);
    this.resetWatchdog(socket);
  }

  private resetWatchdog(socket: WebSocketLike): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.watchdogTimer = setTimeout(() => {
      this.disconnectSocket(socket, "Heartbeat watchdog timeout");
    }, this.watchdogTimeoutMs);
  }

  private disconnectSocket(socket: WebSocketLike, reason: string, error?: CockpitRpcError): void {
    if (this.socket !== socket) return;
    this.clearHeartbeatTimers();
    this.detachAndCloseSocket(4000, reason);
    if (this.state === "connected") this.setState("reconnecting");
    this.notify(() => this.onDisconnect?.({ code: 4000, reason, wasClean: false }));
    if (this.state === "closed" || this.state === "unauthenticated") return;
    this.failAllInFlight(
      error ??
        new CockpitRpcError({
          kind: "disconnected",
          message: reason,
          retryable: true,
        }),
    );
    this.scheduleReconnect();
  }

  private clearHeartbeatTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.state === "closed" || this.state === "unauthenticated") return;
    this.clearReconnectTimer();
    this.reconnectAttempt += 1;
    this.setState("reconnecting");
    const delayMs = computeReconnectDelayMs(this.reconnectAttempt, {
      initialDelayMs: this.initialReconnectDelayMs,
      maxDelayMs: this.maxReconnectDelayMs,
      jitterRatio: this.reconnectJitterRatio,
      random: this.random,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.state === "closed" || this.state === "unauthenticated") return;
      this.openSocket("reconnecting");
    }, delayMs);
  }

  private handleRawMessage(socket: WebSocketLike, rawData: unknown): void {
    if (typeof rawData !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    const frames = Array.isArray(parsed) ? parsed : [parsed];
    let recognizedFrame = false;
    for (const candidate of frames) {
      if (this.handleServerFrame(socket, candidate)) recognizedFrame = true;
    }
    if (recognizedFrame && this.socket === socket) {
      // Only a served frame proves the connection; an accept-then-close server must keep backing off.
      this.reconnectAttempt = 0;
      this.resetWatchdog(socket);
    }
  }

  private handleServerFrame(socket: WebSocketLike, frame: unknown): boolean {
    if (!isFrameObject(frame)) return false;
    switch (frame._tag) {
      case "Pong":
        return true;
      case "Chunk":
        if (!isRpcRequestId(frame.requestId) || !Array.isArray(frame.values)) return false;
        this.handleChunkFrame(socket, frame.requestId, frame.values);
        return true;
      case "Exit":
        return isRpcRequestId(frame.requestId) && this.handleExitFrame(frame.requestId, frame.exit);
      case "Defect": {
        if (!("defect" in frame)) return false;
        const extracted = extractMessageFromUnknown(
          frame.defect,
          "Server reported a socket-level RPC defect.",
        );
        const error = new CockpitRpcError({
          kind: "defect",
          message: extracted.message,
          tag: extracted.tag,
          rawError: frame.defect,
          retryable: true,
        });
        this.notify(() => this.onDefect?.(error));
        this.disconnectSocket(socket, "RPC defect", error);
        return true;
      }
      default:
        return false;
    }
  }

  private failSubscription(
    subscription: ActiveStreamSubscription,
    error: unknown,
    sendInterrupt: boolean,
  ): void {
    if (subscription.aborted) return;
    subscription.aborted = true;
    subscription.ended = true;
    this.activeStreams.delete(subscription.id);
    if (sendInterrupt && this.socket === subscription.socket && this.isSocketOpen()) {
      this.sendFrame({ _tag: "Interrupt", requestId: subscription.id });
    }
    const rpcError = toHandlerError(error, {
      rpcTag: subscription.tag,
      requestId: subscription.id,
    });
    this.notify(() => subscription.handlers.onError?.(rpcError));
  }

  private handleChunkFrame(
    socket: WebSocketLike,
    requestId: RpcRequestId,
    values: ReadonlyArray<unknown>,
  ): void {
    const key = String(requestId);
    const subscription = this.activeStreams.get(key);
    if (
      !subscription ||
      subscription.aborted ||
      subscription.ended ||
      subscription.socket !== socket
    ) {
      return;
    }

    const sendAck = () => {
      if (subscription.aborted || this.socket !== socket || !this.isSocketOpen()) return;
      this.sendFrame({ _tag: "Ack", requestId });
    };

    const deliverChunk = (): Promise<void> | void => {
      if (subscription.aborted) return;
      const { handlers } = subscription;
      let asyncTail: Promise<void> | null = null;
      try {
        if (handlers.onChunkBatch !== undefined && values.length > 1) {
          const result = handlers.onChunkBatch(values);
          if (isThenable(result)) asyncTail = Promise.resolve(result);
        } else {
          for (const value of values) {
            // An earlier item may have unsubscribed or dropped the connection.
            if (subscription.aborted || this.socket !== socket) break;
            if (asyncTail !== null) {
              asyncTail = asyncTail.then(() => {
                if (subscription.aborted) return;
                return handlers.onValue(value);
              });
              continue;
            }
            const result = handlers.onValue(value);
            if (isThenable(result)) asyncTail = Promise.resolve(result);
          }
        }
      } catch (error: unknown) {
        this.failSubscription(subscription, error, true);
        return;
      }
      if (asyncTail === null) {
        sendAck();
        return;
      }
      return asyncTail.then(
        () => {
          if (!subscription.aborted) {
            sendAck();
          }
        },
        (error: unknown) => {
          this.failSubscription(subscription, error, true);
        },
      );
    };

    // Preserve exact FIFO ordering when an earlier chunk for this stream is still folding asynchronously.
    if (subscription.asyncPending) {
      const chained = subscription.pendingChain.then(() => deliverChunk());
      subscription.pendingChain = chained;
      void chained.finally(() => {
        if (subscription.pendingChain === chained) {
          subscription.asyncPending = false;
        }
      });
      return;
    }

    const maybePromise = deliverChunk();
    if (maybePromise !== undefined) {
      subscription.asyncPending = true;
      subscription.pendingChain = maybePromise;
      void maybePromise.finally(() => {
        if (subscription.pendingChain === maybePromise) {
          subscription.asyncPending = false;
        }
      });
    }
  }

  private handleExitFrame(requestId: RpcRequestId, rawExit: unknown): boolean {
    const exit = isRpcExit(rawExit) ? rawExit : null;
    const key = String(requestId);
    const protocolError = (rpcTag: string, message: string) =>
      new CockpitRpcError({ kind: "protocol", message, rpcTag, requestId, rawError: rawExit });
    const unary = this.pendingUnary.get(key);
    if (unary) {
      if (unary.timer !== null) clearTimeout(unary.timer);
      unary.cleanupAbort?.();
      this.pendingUnary.delete(key);
      if (exit === null) {
        unary.reject(protocolError(unary.tag, `RPC ${unary.tag} received a malformed exit.`));
      } else if (exit._tag === "Success") {
        if ("value" in exit || Object.hasOwn(VOID_UNARY_RPC_TAGS, unary.tag)) {
          unary.resolve(exit.value);
        } else {
          unary.reject(protocolError(unary.tag, `RPC ${unary.tag} success is missing a value.`));
        }
      } else {
        unary.reject(decodeRpcExitFailure(exit, unary.tag, requestId));
      }
      return true;
    }

    const stream = this.activeStreams.get(key);
    if (!stream || stream.aborted || stream.ended) {
      return exit !== null;
    }
    if (exit === null) {
      this.failSubscription(
        stream,
        protocolError(stream.tag, `RPC ${stream.tag} received a malformed exit.`),
        false,
      );
      return true;
    }
    stream.ended = true;

    const deliverExit = () => {
      if (stream.aborted) return;
      this.activeStreams.delete(key);
      this.notify(() => {
        if (exit._tag === "Success") stream.handlers.onEnd?.();
        else stream.handlers.onError?.(decodeRpcExitFailure(exit, stream.tag, requestId));
      });
    };

    if (stream.asyncPending) {
      stream.pendingChain = stream.pendingChain.then(deliverExit);
      return true;
    }

    deliverExit();
    return true;
  }

  private failAllInFlight(error: CockpitRpcError): void {
    for (const entry of Array.from(this.pendingUnary.values())) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      this.pendingUnary.delete(entry.id);
      entry.reject(error);
    }
    for (const stream of Array.from(this.activeStreams.values())) {
      stream.aborted = true;
      stream.ended = true;
      this.activeStreams.delete(stream.id);
      this.notify(() => stream.handlers.onError?.(error));
    }
  }

  private rejectConnectionWaiters(error: CockpitRpcError): void {
    for (const waiter of Array.from(this.connectionWaiters)) {
      waiter.reject(error);
    }
  }
}

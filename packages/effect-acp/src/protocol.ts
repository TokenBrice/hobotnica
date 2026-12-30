import type * as AcpCompat from "./compat.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Stdio from "effect/Stdio";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as AcpSchema from "./schema.ts";
import * as AcpSchemaV1 from "./_generated/schema-v1.gen.ts";
import { CLIENT_METHODS } from "./_generated/meta.gen.ts";
import { V1_CLIENT_METHODS } from "./rpc.ts";
import * as AcpError from "./errors.ts";
import { isolateNotificationHandler } from "./_internal/shared.ts";
const isAcpError = Schema.is(AcpError.AcpError);
const isAcpProtocolParseError = Schema.is(AcpError.AcpProtocolParseError);

export interface AcpProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface AcpRequestContext {
  readonly requestId: string;
  readonly method: string;
}

export function acpRequestIdentity(requestId: AcpError.AcpRequestId): string {
  const prefix = "$t3:jsonrpc:";
  if (typeof requestId === "number") return `${prefix}number:${requestId}`;
  return requestId.startsWith(prefix) ? `${prefix}string:${requestId}` : requestId;
}

export type AcpRequestHandler<Request, Response> = (
  request: Request,
  context: AcpRequestContext,
) => Effect.Effect<Response, AcpError.AcpError>;

export type AcpIncomingNotification =
  | {
      readonly _tag: "SessionUpdate";
      readonly method: typeof CLIENT_METHODS.session_update;
      readonly params:
        | AcpSchema.UpdateSessionNotification
        | AcpSchemaV1.SessionNotification
        | AcpCompat.SessionNotification;
    }
  | {
      readonly _tag: "ElicitationComplete";
      readonly method:
        | typeof CLIENT_METHODS.elicitation_complete
        | typeof V1_CLIENT_METHODS.session_elicitation_complete;
      readonly params: AcpSchema.CompleteElicitationNotification;
    }
  | {
      readonly _tag: "ExtNotification";
      readonly method: string;
      readonly params: unknown;
    };

export interface AcpStdio extends Omit<Stdio.Stdio, "stdin"> {
  readonly stdin: Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpError.AcpError>;
}

export interface AcpPatchedProtocolOptions {
  readonly stdio: AcpStdio;
  readonly maxOutgoingBytes?: number;
  readonly maxIncomingLineBytes?: number;
  readonly terminationError?: Effect.Effect<AcpError.AcpError>;
  readonly serverRequestMethods: ReadonlySet<string>;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: AcpProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onIncomingRequest?: (
    requestId: string,
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, never>;

  readonly transformSessionUpdate?: (
    notification:
      | AcpSchema.UpdateSessionNotification
      | AcpSchemaV1.SessionNotification
      | AcpCompat.SessionNotification,
  ) =>
    | AcpSchema.UpdateSessionNotification
    | AcpSchemaV1.SessionNotification
    | AcpCompat.SessionNotification;
  /** `lineLength` is the length of the JSON line the notification arrived on. */
  readonly onNotification?: (
    notification: AcpIncomingNotification,
    lineLength: number,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  /**
   * Runs with the payload, as received, of a notification that failed to decode and is dropped.
   * It finishes before the next message is read; a failure in it does not stop the reader.
   */
  readonly onUndecodableNotification?: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, AcpError.AcpError, never>;
  readonly onExtRequest?: (
    method: string,
    params: unknown,
    context: AcpRequestContext,
  ) => Effect.Effect<unknown, AcpError.AcpError, never>;
  readonly onTermination?: (error: AcpError.AcpError) => Effect.Effect<void, never, never>;
  readonly onOutgoingResponseFailure?: (
    requestId: string,
    error: AcpError.AcpError,
  ) => Effect.Effect<void, never>;
  readonly onOutgoingResponse?: (requestId: string) => Effect.Effect<void, never>;
  /**
   * Gives each `incoming` reader only what arrives while it runs, and keeps nothing between
   * readers. By default one backlog is kept for whoever reads `incoming` next.
   */
  readonly discardUnreadNotifications?: boolean;
  readonly testHooks?: {
    /** Runs inside a discarding reader's subscribe and unsubscribe steps, with the reader count. */
    readonly onIncomingReaders?: (count: number) => Effect.Effect<void>;
    readonly onOutgoingWriteAdmitted?: () => Effect.Effect<void>;
    readonly onOutgoingWriterExit?: (input: {
      readonly intentionalEnd: boolean;
    }) => Effect.Effect<void>;
  };
}

/**
 * Provided to a request call, settles once that request is queued for writing. Messages queued
 * later are written after it; the call itself returns only with the reply.
 */
export const AcpOutgoingQueued = Context.Reference<Deferred.Deferred<void> | undefined>(
  "effect-acp/protocol/AcpOutgoingQueued",
  { defaultValue: () => undefined },
);

export interface AcpPatchedProtocol {
  readonly clientProtocol: RpcClient.Protocol["Service"];
  readonly serverProtocol: RpcServer.Protocol["Service"];
  readonly incoming: Stream.Stream<AcpIncomingNotification>;
  readonly request: (method: string, payload: unknown) => Effect.Effect<unknown, AcpError.AcpError>;
  readonly notify: (method: string, payload: unknown) => Effect.Effect<void, AcpError.AcpError>;
}

interface AcpPendingRequest {
  readonly deferred: Deferred.Deferred<unknown, AcpError.AcpError>;
  readonly method: string;
}

/** A decoded wire message and the length of the JSON line it arrived on. */
interface AcpDecodedWireMessage {
  readonly message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded;
  readonly lineLength: number;
}

interface AcpBufferedRawNotification {
  readonly notification: AcpIncomingNotification;
  readonly lineLength: number;
}

interface AcpRawNotificationReader {
  readonly queue: Queue.Queue<AcpBufferedRawNotification, Cause.Done<void>>;
  // JSON length of the notifications still in the queue. A reader takes one at a time, so a slow
  // one holds at most one outside this budget.
  jsonLength: number;
}

interface AcpOutgoingWrite {
  readonly acknowledgement?: Deferred.Deferred<void, AcpError.AcpError>;
  readonly requestId?: AcpError.AcpRequestId;
  payload: string;
  readonly bytes: number;
  state: "queued" | "started" | "cancelled";
}

/** Requests that arrived as one JSON-RPC batch, which is answered by a single line. */
interface AcpIncomingBatch {
  /** Answered members whose response waits for the rest of the batch. */
  readonly held: Array<AcpError.AcpRequestId>;
}

const MAX_OUTGOING_BYTES = 64 * 1024 * 1024;
const MAX_OUTGOING_WRITES = 4096;
const MAX_EXTENSION_REQUESTS = 32;
// Typed requests include `terminal/wait_for_exit`, which an agent holds open per running command,
// and one pooled process serves many threads, so this is well above ordinary parallel use.
const MAX_TYPED_REQUESTS = 256;
const MAX_WARNED_DECODE_FAILURES = 256;

const decodeSessionUpdate = Schema.decodeUnknownEffect(
  Schema.Union([
    // Claude ACP v2 reports prompt failures on idle; alpha.3 omits that field.
    Schema.Struct({
      ...AcpSchema.UpdateSessionNotification.fields,
      update: Schema.Struct({
        sessionUpdate: Schema.Literal("state_update"),
        state: Schema.Literal("idle"),
        stopReason: Schema.optionalKey(Schema.NullOr(AcpSchema.StopReason)),
        usage: Schema.optionalKey(Schema.NullOr(AcpSchema.Usage)),
        error: Schema.optionalKey(Schema.NullOr(AcpSchema.Error)),
        _meta: AcpSchema.UpdateSessionNotification.fields._meta,
      }),
    }),
    // fx reports command cancellation outside ACP's standard tool fields.
    Schema.Struct({
      ...AcpSchemaV1.SessionNotification.fields,
      update: Schema.Struct({
        ...AcpSchemaV1.ToolCallUpdate.fields,
        sessionUpdate: Schema.Literals(["tool_call", "tool_call_update"]),
        command_result: Schema.Json,
      }),
    }),
    AcpSchema.UpdateSessionNotification,
    AcpSchemaV1.SessionNotification,
  ]),
);
const decodeElicitationComplete = Schema.decodeUnknownEffect(
  AcpSchema.CompleteElicitationNotification,
);
const parserFactory = RpcSerialization.ndJsonRpc();
const MAX_INCOMING_LINE_BYTES = 64 * 1024 * 1024;
// ndJsonRpc skips lines that are not JSON. A malformed agent line has to end the
// session, so frames are split here and each nonblank one goes through the strict codec.
const makeStrictNdJsonRpcParser = (maxLineBytes: number) => {
  const codec = RpcSerialization.jsonRpc().makeUnsafe();
  const decoder = new TextDecoder();
  // The codec answers a batch only once every member has, so members are tracked beside it.
  const batches = new Map<AcpError.AcpRequestId, AcpIncomingBatch>();
  let buffer = "";
  let lineBytes = 0;
  const decodeLine = (line: string): ReadonlyArray<AcpDecodedWireMessage> => {
    const messages = codec.decode(NULL_ID.test(line) ? withoutNullRequestIds(line) : line);
    if (line.trimStart().startsWith("[")) {
      const batch: AcpIncomingBatch = { held: [] };
      for (const message of messages) {
        if (isRequest(message) && !message.isNotification) batches.set(message.id, batch);
      }
    }
    return messages.map((message) => ({
      message: normalizeAcpJsonRpcError(
        message as RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
      ),
      lineLength: line.length,
    }));
  };
  return {
    decode: function* (bytes: Uint8Array) {
      for (let start = 0; start < bytes.length;) {
        const newline = bytes.indexOf(10, start);
        const end = newline === -1 ? bytes.length : newline;
        lineBytes += end - start;
        if (lineBytes > maxLineBytes) {
          buffer = "";
          lineBytes = 0;
          throw new AcpError.AcpProtocolParseError({
            operation: "decode-wire-message",
            issueSummary: `Incoming ACP line exceeded ${maxLineBytes} bytes`,
            cause: undefined,
          });
        }
        if (newline === -1) {
          buffer += decoder.decode(bytes.subarray(start), { stream: true });
          return;
        }
        const line =
          buffer +
          decoder.decode(bytes.subarray(start, newline + 1), { stream: true }).slice(0, -1);
        buffer = "";
        lineBytes = 0;
        start = newline + 1;
        // Every message in a batch line is charged the whole line.
        if (line.trim() !== "") yield decodeLine(line);
      }
    },
    // A truncated final line is left to the exit status, which explains a crash better.
    end: function* () {
      const line = buffer + decoder.decode();
      buffer = "";
      try {
        if (line.trim() !== "") yield decodeLine(line);
      } catch {
        return;
      }
    },
    /**
     * The line to write, if any, and the earlier batch members it also answers. A batch member
     * yields no line until the last one is answered.
     */
    encode: (
      message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
    ): {
      readonly line: string | undefined;
      readonly held: ReadonlyArray<AcpError.AcpRequestId>;
    } => {
      const batch = message._tag === "Exit" ? batches.get(message.requestId) : undefined;
      if (batch === undefined || message._tag !== "Exit") return { line: write(message), held: [] };
      // The codec keeps the member until the batch is complete, where one that cannot be encoded
      // would take the other members' answers with it.
      JSON.stringify(message);
      batches.delete(message.requestId);
      const line = write(message);
      if (line !== undefined) return { line, held: batch.held };
      batch.held.push(message.requestId);
      return { line, held: [] };
    },
  };
  function write(message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded) {
    const encoded = codec.encode(message);
    if (encoded === undefined) return undefined;
    const json = typeof encoded === "string" ? encoded : new TextDecoder().decode(encoded);
    if (!json.includes('"_tag":"Cause"')) return `${json}\n`;
    return `${JSON.stringify(normalizeOutgoingFrame(JSON.parse(json)))}\n`;
  }
};
const isRequest = (message: unknown): message is RpcMessage.RequestEncoded =>
  Predicate.isTagged(message, "Request");
const NULL_ID = /"id"\s*:\s*null/u;
// The codec reads a null ID as "", which is a valid ID of its own. Serializers that write absent
// fields as null mean a notification, so nothing may answer it or hold a batch open for it.
const withoutNullRequestIds = (line: string): string => {
  const strip = (message: unknown) => {
    if (!Predicate.isObject(message) || message.id !== null || !("method" in message)) {
      return message;
    }
    const { id: _id, ...notification } = message;
    return notification;
  };
  const parsed: unknown = JSON.parse(line);
  return JSON.stringify(Array.isArray(parsed) ? parsed.map(strip) : strip(parsed));
};
const isCauseResponse = Schema.is(
  Schema.Struct({
    error: Schema.TaggedStruct("Cause", { data: Schema.Array(Schema.Unknown) }),
  }),
);
const isProtocolFailure = Schema.is(Schema.TaggedStruct("Fail", { error: AcpSchema.Error }));
const isInterruptReason = Schema.is(Schema.TaggedStruct("Interrupt", {}));

// Normalize only Effect's error envelope after the codec has completed batch tracking.
function normalizeOutgoingFrame(frame: unknown): unknown {
  if (Array.isArray(frame)) return frame.map(normalizeOutgoingFrame);
  if (!isCauseResponse(frame)) return frame;
  const reasons = frame.error.data.filter((reason) => !isInterruptReason(reason));
  const [failure] = reasons;
  const error =
    reasons.length === 1 && isProtocolFailure(failure)
      ? failure.error
      : AcpError.AcpRequestError.internalError().toProtocolError();
  return {
    ...frame,
    error: {
      code: error.code,
      message: error.message,
      ...(error.data === undefined ? {} : { data: error.data }),
    },
  };
}

// Unread raw notifications are best-effort. The newest is always kept; older
// ones are dropped once the backlog passes either limit. The length limit counts
// JSON line characters (UTF-16 code units), not bytes or heap size.
const MAX_BUFFERED_RAW_NOTIFICATIONS = 32;
const MAX_BUFFERED_RAW_NOTIFICATION_JSON_LENGTH = 16 * 1024 * 1024;

const decodeFailureDiagnostics = (error: AcpError.AcpProtocolParseError) => ({
  operation: error.operation,
  ...(error.method === undefined ? {} : { method: error.method }),
  ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
  ...(error.issueCount === undefined ? {} : { issueCount: error.issueCount }),
  ...(error.issueKinds === undefined ? {} : { issueKinds: error.issueKinds }),
  ...(error.maximumPathDepth === undefined ? {} : { maximumPathDepth: error.maximumPathDepth }),
  ...(error.issueSummary === undefined ? {} : { issueSummary: error.issueSummary }),
});
const INCOMPLETE_RESPONSE = "The agent's response has neither a result nor an error";
const encodeJsonRpcNotification = Schema.encodeUnknownExit(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      method: Schema.String,
      params: Schema.Unknown,
    }),
  ),
);

/**
 * First id for typed Effect RPC requests. Starts within signed int32 for SDKs that reject
 * larger numeric ids (e.g. the Kotlin ACP SDK decodes ids as `Int`), while staying far
 * above extension ids, which count up from 1.
 */
export const RPC_REQUEST_ID_START = 2 ** 30;

const isEffectRpcRequestId = (requestId: AcpError.AcpRequestId): boolean =>
  typeof requestId === "number" && Number.isSafeInteger(requestId);

/**
 * Effect RPC's JSON-RPC codec treats a standard JSON-RPC error object as a
 * defect unless it carries Effect's private `_tag: "Cause"` envelope.
 */
function normalizeAcpJsonRpcError(
  message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
): RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded {
  if (message._tag !== "Exit" || message.exit._tag !== "Failure") return message;
  const [failure] = message.exit.cause;
  if (
    message.exit.cause.length !== 1 ||
    failure?._tag !== "Die" ||
    !isProtocolError(failure.defect)
  ) {
    return message;
  }
  return {
    ...message,
    exit: {
      _tag: "Failure",
      cause: [{ _tag: "Fail", error: failure.defect }],
    },
  };
}

export const makeAcpPatchedProtocol = Effect.fn("makeAcpPatchedProtocol")(function* (
  options: AcpPatchedProtocolOptions,
): Effect.fn.Return<AcpPatchedProtocol, never, Scope.Scope> {
  const parser = makeStrictNdJsonRpcParser(options.maxIncomingLineBytes ?? MAX_INCOMING_LINE_BYTES);
  const serverQueue = yield* Queue.unbounded<RpcMessage.FromClientEncoded>();
  const clientQueue = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const makeRawNotificationReader = Effect.map(
    Queue.unbounded<AcpBufferedRawNotification, Cause.Done<void>>(),
    (queue): AcpRawNotificationReader => ({ queue, jsonLength: 0 }),
  );
  const rawNotificationBacklog =
    options.discardUnreadNotifications === true ? undefined : yield* makeRawNotificationReader;
  // Empty means nothing is buffered at all.
  const rawNotificationReaders = new Set(
    rawNotificationBacklog === undefined ? [] : [rawNotificationBacklog],
  );
  let rawNotificationsEnded = false;
  const endRawNotifications = Effect.suspend(() => {
    rawNotificationsEnded = true;
    return Effect.forEach([...rawNotificationReaders], ({ queue }) => Queue.end(queue), {
      discard: true,
    });
  });
  // Raw readers finish with the connection: termination ends their queues, and so
  // does closing the scope, which interrupts the reader before it terminates.
  yield* Effect.addFinalizer(() => endRawNotifications);
  const disconnects = yield* Queue.unbounded<number>();
  const outgoing = yield* Queue.dropping<AcpOutgoingWrite, Cause.Done<void>>(MAX_OUTGOING_WRITES);
  const extensions = yield* FiberSet.make();
  const protocolScope = yield* Effect.scope;
  const progress = yield* Queue.dropping<void>(1);
  const outstanding = new Set<AcpOutgoingWrite>();
  const queuedRequests = new Map<AcpError.AcpRequestId, AcpOutgoingWrite>();
  const openTypedRequests = new Set<AcpError.AcpRequestId>();
  let activeExtensionRequests = 0;
  const rawLogDecoder = new TextDecoder();
  let outstandingBytes = 0;
  let intentionalEnd = false;
  let writerError: AcpError.AcpError | undefined;
  const nextRequestId = yield* Ref.make(1);
  const warnedDecodeFailures = new Set<string>();
  const terminationHandled = yield* Ref.make(false);
  const terminationFailure = yield* Deferred.make<never, AcpError.AcpError>();
  const extPending = yield* Ref.make(new Map<string, AcpPendingRequest>());

  const ensureActive = Ref.get(terminationHandled).pipe(
    Effect.flatMap((terminated) => (terminated ? Deferred.await(terminationFailure) : Effect.void)),
  );

  const logProtocol = (event: AcpProtocolLogEvent) => {
    if (event.direction === "incoming" && !options.logIncoming) {
      return Effect.void;
    }
    if (event.direction === "outgoing" && !options.logOutgoing) {
      return Effect.void;
    }
    return (
      options.logger?.(event) ??
      Effect.logDebug("ACP protocol event").pipe(Effect.annotateLogs({ event }))
    );
  };

  const enqueueWrite = Effect.fnUntraced(function* (
    payload: string,
    {
      acknowledgement,
      requestId,
    }: {
      readonly acknowledgement?: Deferred.Deferred<void, AcpError.AcpError>;
      readonly requestId?: AcpError.AcpRequestId;
    } = {},
  ) {
    yield* options.testHooks?.onOutgoingWriteAdmitted?.() ?? Effect.void;
    yield* ensureActive;
    if (writerError !== undefined) return yield* writerError;
    // Charge queued and in-flight writes together. Admission and queue offer cannot yield apart.
    const bytes = Buffer.byteLength(payload);
    if (
      outstanding.size >= MAX_OUTGOING_WRITES ||
      outstandingBytes + bytes > (options.maxOutgoingBytes ?? MAX_OUTGOING_BYTES)
    ) {
      const error = new AcpError.AcpTransportError({
        detail: "ACP output exceeded the outstanding write limit",
        cause: "Output queue full",
      });
      writerError = error;
      yield* handleTermination(error, Effect.succeed(error));
      return yield* error;
    }
    const write: AcpOutgoingWrite = {
      payload,
      bytes,
      state: "queued",
      ...(acknowledgement === undefined ? {} : { acknowledgement }),
      ...(requestId === undefined ? {} : { requestId }),
    };
    if (!Queue.offerUnsafe(outgoing, write)) {
      return yield* new AcpError.AcpTransportError({
        detail: "The ACP output queue was closed before accepting a message",
        cause: "Output queue closed",
      });
    }
    if (outstanding.size === 0) Queue.offerUnsafe(progress, undefined);
    outstanding.add(write);
    outstandingBytes += bytes;
    if (requestId !== undefined) queuedRequests.set(requestId, write);
  });

  // The agent must not act on a request nobody waits for. One already being written is left alone.
  const cancelQueuedRequest = (requestId: AcpError.AcpRequestId) =>
    Effect.sync(() => {
      const write = queuedRequests.get(requestId);
      if (write === undefined) return;
      queuedRequests.delete(requestId);
      write.state = "cancelled";
      write.payload = "";
      if (!outstanding.delete(write)) return;
      outstandingBytes -= write.bytes;
      // Not a completed write: it resets the stall deadline only when nothing is left to wait for.
      if (outstanding.size === 0) Queue.offerUnsafe(progress, undefined);
    });

  const offerOutgoing = Effect.fn("offerOutgoing")(function* (
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
  ) {
    // RpcClient emits `@effect/rpc/Interrupt` when a pending request's fiber is interrupted.
    // ACP has no such method; agents log it as an error and cannot act on it, so drop it.
    if (message._tag === "Interrupt") {
      return yield* cancelQueuedRequest(message.requestId);
    }
    yield* ensureActive;
    yield* logProtocol({
      direction: "outgoing",
      stage: "decoded",
      payload: message,
    });

    const method = message._tag === "Request" ? message.tag : undefined;
    const requestId =
      message._tag === "Request"
        ? message.id
        : "requestId" in message
          ? message.requestId
          : undefined;
    const { line, held } = yield* Effect.try({
      try: () => parser.encode(message),
      catch: (cause) => AcpError.AcpProtocolParseError.fromEncodingError(method, requestId, cause),
    });
    if (line === undefined) return;

    yield* Effect.gen(function* () {
      yield* logProtocol({
        direction: "outgoing",
        stage: "raw",
        payload: line,
      });

      const acknowledgement =
        message._tag === "Exit" ? yield* Deferred.make<void, AcpError.AcpError>() : undefined;
      yield* enqueueWrite(line, {
        ...(acknowledgement === undefined ? {} : { acknowledgement }),
        ...(message._tag === "Request" ? { requestId: message.id } : {}),
      });
      const queued = yield* AcpOutgoingQueued;
      if (queued !== undefined) {
        yield* Deferred.succeed(queued, undefined);
      }
      if (acknowledgement !== undefined) {
        yield* Deferred.await(acknowledgement);
      }
    }).pipe(
      // The caller reports its own response; nobody is left waiting to report the held ones.
      Effect.tapError((error) =>
        Effect.forEach(
          held,
          (id) => options.onOutgoingResponseFailure?.(acpRequestIdentity(id), error) ?? Effect.void,
          { discard: true },
        ),
      ),
    );
    if (message._tag === "Exit" && options.onOutgoingResponse !== undefined) {
      yield* Effect.forEach(
        [...held, message.requestId],
        (id) => options.onOutgoingResponse?.(acpRequestIdentity(id)) ?? Effect.void,
        { discard: true },
      );
    }
  });

  const resolveExtPending = (
    requestId: AcpError.AcpRequestId,
    onFound: (pendingRequest: AcpPendingRequest) => Effect.Effect<void>,
  ) =>
    Ref.modify(extPending, (pending) => {
      const pendingKey = acpRequestIdentity(requestId);
      const pendingRequest = pending.get(pendingKey);
      if (!pendingRequest) {
        return [Effect.void, pending] as const;
      }
      const next = new Map(pending);
      next.delete(pendingKey);
      return [onFound(pendingRequest), next] as const;
    }).pipe(Effect.flatten);

  const removeExtPending = (requestId: AcpError.AcpRequestId) =>
    Ref.update(extPending, (pending) => {
      const pendingKey = acpRequestIdentity(requestId);
      if (!pending.has(pendingKey)) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(pendingKey);
      return next;
    });

  const completeExtPendingFailure = (requestId: AcpError.AcpRequestId, error: AcpError.AcpError) =>
    resolveExtPending(requestId, ({ deferred }) => Deferred.fail(deferred, error));

  const completeExtPendingSuccess = (requestId: AcpError.AcpRequestId, value: unknown) =>
    resolveExtPending(requestId, ({ deferred }) => Deferred.succeed(deferred, value));

  const failAllExtPending = (error: AcpError.AcpError) =>
    Ref.getAndSet(extPending, new Map()).pipe(
      Effect.flatMap((pending) =>
        Effect.forEach([...pending.values()], ({ deferred }) => Deferred.fail(deferred, error), {
          discard: true,
        }),
      ),
    );

  // Offer first so an ended queue rejects the notification without evicting the
  // backlog readers are still draining. Offer and eviction share one sync block,
  // so readers never see more than the limits allow.
  const bufferRawNotification = (notification: AcpIncomingNotification, lineLength: number) =>
    Effect.sync(() => {
      for (const reader of rawNotificationReaders) {
        if (!Queue.offerUnsafe(reader.queue, { notification, lineLength })) continue;
        reader.jsonLength += lineLength;
        while (
          Queue.sizeUnsafe(reader.queue) > MAX_BUFFERED_RAW_NOTIFICATIONS ||
          (Queue.sizeUnsafe(reader.queue) > 1 &&
            reader.jsonLength > MAX_BUFFERED_RAW_NOTIFICATION_JSON_LENGTH)
        ) {
          const dropped = Queue.takeUnsafe(reader.queue);
          if (dropped === undefined || Exit.isFailure(dropped)) break;
          reader.jsonLength -= dropped.value.lineLength;
        }
      }
    });

  const readRawNotifications = (reader: AcpRawNotificationReader) =>
    Stream.fromPull(
      Effect.succeed(
        Queue.take(reader.queue).pipe(
          Effect.map(({ notification, lineLength }) => {
            reader.jsonLength -= lineLength;
            return [notification] as const;
          }),
        ),
      ),
    );

  const reportIncomingReaders = Effect.suspend(
    () => options.testHooks?.onIncomingReaders?.(rawNotificationReaders.size) ?? Effect.void,
  );

  // Acquire and release are uninterruptible, so an interrupted reader is always removed again,
  // and removing it drops what it had not read.
  const subscribeRawNotifications = Stream.unwrap(
    Effect.acquireRelease(
      makeRawNotificationReader.pipe(
        Effect.tap((reader) => {
          rawNotificationReaders.add(reader);
          return rawNotificationsEnded ? Queue.end(reader.queue) : Effect.void;
        }),
        Effect.tap(() => reportIncomingReaders),
      ),
      (reader) =>
        Effect.suspend(() => {
          rawNotificationReaders.delete(reader);
          return reportIncomingReaders;
        }),
    ).pipe(Effect.map(readRawNotifications)),
  );

  const dispatchNotification = (notification: AcpIncomingNotification, lineLength: number) =>
    bufferRawNotification(notification, lineLength).pipe(
      Effect.andThen(
        // A failing or dying handler must not stop the reader, or every later
        // message on the connection goes unanswered.
        options.onNotification
          ? isolateNotificationHandler(options.onNotification(notification, lineLength))
          : Effect.void,
      ),
      Effect.asVoid,
    );

  const emitClientProtocolError = (error: AcpError.AcpError) =>
    Queue.offer(clientQueue, {
      _tag: "ClientProtocolError",
      error: new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "ACP protocol terminated.",
          cause: error,
        }),
      }),
    }).pipe(Effect.asVoid);

  const exitStatus =
    options.terminationError === undefined
      ? undefined
      : yield* options.terminationError.pipe(
          Effect.catchDefect((cause) =>
            Effect.succeed(
              new AcpError.AcpTransportError({ operation: "read-input-stream", cause }),
            ),
          ),
          Effect.forkScoped,
        );

  // A broken pipe can win the race against the exit that explains it; wait briefly on the live
  // clock. The writer reports from an uninterruptible finalizer, where the timeout could not fire.
  const preferProcessExit = (error: AcpError.AcpError): Effect.Effect<AcpError.AcpError> =>
    exitStatus === undefined
      ? Effect.succeed(error)
      : Effect.interruptible(
          Fiber.join(exitStatus).pipe(
            Effect.timeoutOption("250 millis"),
            Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
            Effect.map(Option.getOrElse(() => error)),
          ),
        );

  // Pending requests wait on `terminationFailure`, so it settles with `fallback` even when
  // classification is interrupted or dies.
  const handleTermination = (
    fallback: AcpError.AcpError,
    classify: Effect.Effect<AcpError.AcpError> = preferProcessExit(fallback),
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Ref.modify(terminationHandled, (handled) => {
        if (handled) {
          return [Effect.void, true] as const;
        }
        return [
          Effect.gen(function* () {
            yield* Queue.offer(disconnects, 0);
            yield* endRawNotifications;
            const classified = yield* Effect.exit(restore(classify));
            const error = Exit.isSuccess(classified) ? classified.value : fallback;
            yield* Deferred.fail(terminationFailure, error);
            yield* failAllExtPending(error);
            yield* emitClientProtocolError(error);
            const interrupted =
              Exit.isFailure(classified) && Cause.hasInterruptsOnly(classified.cause);
            if (options.onTermination) {
              yield* interrupted
                ? Effect.forkDetach(options.onTermination(error))
                : restore(options.onTermination(error));
            }
            if (interrupted) return yield* Effect.failCause(classified.cause);
          }).pipe(
            // An extension may itself initiate shutdown. Let it finish notifying callers first.
            Effect.ensuring(FiberSet.clear(extensions).pipe(Effect.forkIn(protocolScope))),
          ),
          true,
        ] as const;
      }).pipe(Effect.flatten),
    );

  const respondWithSuccess = (requestId: AcpError.AcpRequestId, value: unknown) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Success",
        value,
      },
    });

  const respondWithError = (requestId: AcpError.AcpRequestId, error: AcpError.AcpRequestError) =>
    offerOutgoing({
      _tag: "Exit",
      requestId,
      exit: {
        _tag: "Failure",
        cause: [
          {
            _tag: "Fail",
            error: error.toProtocolError(),
          },
        ],
      },
    });

  const handleExtRequest = (message: RpcMessage.RequestEncoded) => {
    if (!options.onExtRequest) {
      return respondWithError(message.id, AcpError.AcpRequestError.methodNotFound(message.tag));
    }
    return options
      .onExtRequest(message.tag, message.payload, {
        requestId: acpRequestIdentity(message.id),
        method: message.tag,
      })
      .pipe(
        Effect.matchCauseEffect({
          onFailure: (cause) => {
            const failure = Cause.hasDies(cause) ? Option.none() : Cause.findErrorOption(cause);
            if (Option.isSome(failure)) {
              return respondWithError(
                message.id,
                AcpError.AcpRequestError.fromExtensionHandlerError(failure.value, message.tag),
              );
            }
            return Effect.logError(
              `ACP extension request handler failed for '${message.tag}'`,
              cause,
            ).pipe(
              Effect.andThen(
                respondWithError(
                  message.id,
                  AcpError.AcpRequestError.internalError(
                    `ACP extension request handler failed for method '${message.tag}'`,
                    undefined,
                    {
                      method: message.tag,
                      operation: "handle-extension-request",
                      cause: Cause.squash(cause),
                    },
                  ),
                ),
              ),
            );
          },
          onSuccess: (value) => respondWithSuccess(message.id, value),
        }),
      );
  };

  // Drop undecodable notifications without ending working sessions; newer specs may add unknown shapes.
  // Warn once per distinct failure per connection because agents repeat bad payloads.
  const dropUndecodableNotification =
    (method: string, payload: unknown) => (cause: Schema.SchemaError) => {
      const error = AcpError.AcpProtocolParseError.fromSchemaError(
        "decode-notification-payload",
        method,
        cause,
      );
      const diagnostics = decodeFailureDiagnostics(error);
      // Array positions vary between payloads that fail for the same reason.
      const key = `${method}\n${error.issueSummary?.replace(/(?<![^\s.])\d+(?![^\s.…])/gu, "*")}`;
      const firstOfItsKind =
        !warnedDecodeFailures.has(key) && warnedDecodeFailures.size < MAX_WARNED_DECODE_FAILURES;
      if (firstOfItsKind) warnedDecodeFailures.add(key);
      return logProtocol({
        direction: "incoming",
        stage: "decode_failed",
        payload: diagnostics,
      }).pipe(
        Effect.andThen(
          firstOfItsKind
            ? Effect.logWarning("Dropped an ACP notification that failed to decode").pipe(
                Effect.annotateLogs(diagnostics),
              )
            : Effect.void,
        ),
        Effect.andThen(
          options.onUndecodableNotification
            ? isolateNotificationHandler(options.onUndecodableNotification(method, payload))
            : Effect.void,
        ),
      );
    };

  const handleRequestEncoded = (message: RpcMessage.RequestEncoded, lineLength: number) => {
    if (message.isNotification === true) {
      if (message.tag === CLIENT_METHODS.session_update) {
        return decodeSessionUpdate(message.payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(CLIENT_METHODS.session_update, message.payload),
            onSuccess: (params) =>
              dispatchNotification(
                {
                  _tag: "SessionUpdate",
                  method: CLIENT_METHODS.session_update,
                  params: options.transformSessionUpdate?.(params) ?? params,
                },
                lineLength,
              ),
          }),
        );
      }
      if (
        message.tag === CLIENT_METHODS.elicitation_complete ||
        message.tag === V1_CLIENT_METHODS.session_elicitation_complete
      ) {
        const method = message.tag;
        return decodeElicitationComplete(message.payload).pipe(
          Effect.matchEffect({
            onFailure: dropUndecodableNotification(method, message.payload),
            onSuccess: (params) =>
              dispatchNotification({ _tag: "ElicitationComplete", method, params }, lineLength),
          }),
        );
      }
      return dispatchNotification(
        { _tag: "ExtNotification", method: message.tag, params: message.payload },
        lineLength,
      );
    }

    const observeIncoming =
      options.onIncomingRequest?.(acpRequestIdentity(message.id), message.tag, message.payload) ??
      Effect.void;

    if (!options.serverRequestMethods.has(message.tag)) {
      const respond = Effect.suspend(() => handleExtRequest(message)).pipe(
        Effect.catchTags({
          AcpProtocolParseError: (error) =>
            Effect.logWarning(error).pipe(
              Effect.annotateLogs({
                method: message.tag,
                requestId: message.id,
                operation: error.operation,
              }),
              Effect.andThen(
                respondWithError(
                  message.id,
                  AcpError.AcpRequestError.fromExtensionResponseEncodingError(
                    message.tag,
                    message.id,
                    error,
                  ),
                ),
              ),
            ),
        }),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void;
          const squashed = Cause.squash(cause);
          const error = isAcpError(squashed)
            ? squashed
            : new AcpError.AcpTransportError({ operation: "read-input-stream", cause: squashed });
          // A response that could not be written fails with the writer's own error.
          return handleTermination(
            error,
            error === writerError ? preferProcessExit(error) : Effect.succeed(error),
          );
        }),
      );
      return Effect.gen(function* () {
        yield* observeIncoming;
        yield* ensureActive;
        if (activeExtensionRequests >= MAX_EXTENSION_REQUESTS) return yield* refuse(message.id);
        activeExtensionRequests += 1;
        yield* FiberSet.run(
          extensions,
          respond.pipe(Effect.ensuring(Effect.sync(() => (activeExtensionRequests -= 1)))),
        );
      });
    }

    return Effect.gen(function* () {
      yield* observeIncoming;
      if (openTypedRequests.size >= MAX_TYPED_REQUESTS) return yield* refuse(message.id);
      openTypedRequests.add(message.id);
      yield* Queue.offer(serverQueue, message);
    });
  };

  // Waiting for the refusal to be written would stop the reader behind a slow sink. The outgoing
  // queue bounds how many can be waiting.
  const refuse = (requestId: AcpError.AcpRequestId) =>
    respondWithError(requestId, AcpError.AcpRequestError.overloaded()).pipe(
      Effect.catch(
        (error) =>
          options.onOutgoingResponseFailure?.(acpRequestIdentity(requestId), error) ?? Effect.void,
      ),
      FiberSet.run(extensions),
      Effect.asVoid,
    );

  const forwardToRpcClient = (
    message: RpcMessage.ResponseChunkEncoded | RpcMessage.ResponseExitEncoded,
  ) =>
    isEffectRpcRequestId(message.requestId)
      ? Queue.offer(clientQueue, message).pipe(Effect.asVoid)
      : Effect.void;

  // An agent that could not read a request's ID answers with a null one, which the codec reads as
  // "". Nothing waits on it, so the log is the only trace of what the agent rejected.
  const logUnmatchedError = (exit: RpcMessage.ResponseExitEncoded["exit"]) => {
    if (exit._tag === "Success") return Effect.void;
    const error = exit.cause.flatMap((entry) =>
      entry._tag === "Fail" && isProtocolError(entry.error) ? [entry.error] : [],
    )[0];
    return Effect.logWarning("ACP agent reported an error without a request ID").pipe(
      Effect.annotateLogs(error === undefined ? {} : { code: error.code }),
    );
  };

  const handleExitEncoded = (message: RpcMessage.ResponseExitEncoded) =>
    Ref.get(extPending).pipe(
      Effect.flatMap((pending) => {
        if (message.requestId === "") return logUnmatchedError(message.exit);
        const pendingRequest = pending.get(acpRequestIdentity(message.requestId));
        // JSON has no undefined, so the reply carried neither a result nor an error.
        const incomplete = message.exit._tag === "Success" && message.exit.value === undefined;
        if (!pendingRequest) {
          return forwardToRpcClient(
            incomplete
              ? {
                  ...message,
                  exit: {
                    _tag: "Failure",
                    cause: [
                      {
                        _tag: "Fail",
                        error:
                          AcpError.AcpRequestError.internalError(
                            INCOMPLETE_RESPONSE,
                          ).toProtocolError(),
                      },
                    ],
                  },
                }
              : message,
          );
        }
        if (incomplete) {
          return completeExtPendingFailure(
            message.requestId,
            new AcpError.AcpProtocolParseError({
              operation: "decode-wire-message",
              method: pendingRequest.method,
              requestId: message.requestId,
              issueSummary: INCOMPLETE_RESPONSE,
              cause: undefined,
            }),
          );
        }
        if (message.exit._tag === "Success") {
          return completeExtPendingSuccess(message.requestId, message.exit.value);
        }
        const failure = message.exit.cause.find((entry) => entry._tag === "Fail");
        if (failure && isProtocolError(failure.error)) {
          return completeExtPendingFailure(
            message.requestId,
            AcpError.AcpRequestError.fromProtocolError(failure.error, {
              method: pendingRequest.method,
              requestId: message.requestId,
              cause: message.exit.cause,
            }),
          );
        }
        return completeExtPendingFailure(
          message.requestId,
          AcpError.AcpRequestError.fromExtensionResponseFailure(
            pendingRequest.method,
            message.requestId,
            message.exit.cause,
          ),
        );
      }),
    );

  const routeDecodedMessage = ({
    message,
    lineLength,
  }: AcpDecodedWireMessage): Effect.Effect<void, AcpError.AcpError> => {
    switch (message._tag) {
      case "Request":
        return handleRequestEncoded(message, lineLength);
      case "Exit":
        return handleExitEncoded(message);
      case "Chunk":
        return Ref.get(extPending).pipe(
          Effect.flatMap((pending) => {
            const pendingRequest = pending.get(acpRequestIdentity(message.requestId));
            return pendingRequest
              ? completeExtPendingFailure(
                  message.requestId,
                  AcpError.AcpRequestError.unsupportedStreamingResponse(
                    pendingRequest.method,
                    message.requestId,
                  ),
                )
              : forwardToRpcClient(message);
          }),
        );
      case "Defect":
      case "ClientProtocolError":
      case "Pong":
        return Queue.offer(clientQueue, message).pipe(Effect.asVoid);
      case "Ack":
      case "Interrupt":
      case "Ping":
      case "Eof":
        return Queue.offer(serverQueue, message).pipe(Effect.asVoid);
    }
  };

  const routeLines = Effect.fnUntraced(function* (
    lines: Generator<ReadonlyArray<AcpDecodedWireMessage>>,
  ) {
    while (true) {
      const next = yield* Effect.try({
        try: () => lines.next(),
        catch: (cause) =>
          isAcpProtocolParseError(cause)
            ? cause
            : new AcpError.AcpProtocolParseError({ operation: "decode-wire-message", cause }),
      }).pipe(
        Effect.tapError((error) =>
          logProtocol({
            direction: "incoming",
            stage: "decode_failed",
            payload: decodeFailureDiagnostics(error),
          }),
        ),
      );
      if (next.done) return;
      if (options.logIncoming) {
        yield* logProtocol({
          direction: "incoming",
          stage: "decoded",
          payload: next.value.map(({ message }) => message),
        });
      }
      yield* Effect.forEach(next.value, routeDecodedMessage, { discard: true });
    }
  });

  // Closing the scope interrupts the reader and writer without a termination, so callers in an
  // outer scope would wait forever. Registered before both fibers, so it runs after they stop.
  yield* Effect.addFinalizer(() =>
    Ref.getAndSet(terminationHandled, true).pipe(
      Effect.flatMap((handled) => {
        if (handled) return Effect.void;
        const error = new AcpError.AcpTransportError({
          detail: "The ACP connection was closed",
          cause: "Connection scope closed",
        });
        return Deferred.fail(terminationFailure, error).pipe(
          Effect.andThen(failAllExtPending(error)),
        );
      }),
    ),
  );

  // A descendant can inherit stdout. Keep reading final replies briefly after the agent exits.
  const input =
    exitStatus === undefined
      ? options.stdio.stdin
      : options.stdio.stdin.pipe(
          Stream.interruptWhen(
            Fiber.join(exitStatus).pipe(Effect.andThen(Effect.sleep("250 millis"))),
          ),
        );
  yield* input.pipe(
    Stream.runForEach((data) =>
      (options.logIncoming
        ? logProtocol({
            direction: "incoming",
            stage: "raw",
            payload: typeof data === "string" ? data : rawLogDecoder.decode(data, { stream: true }),
          })
        : Effect.void
      ).pipe(Effect.andThen(() => routeLines(parser.decode(data)))),
    ),
    Effect.andThen(() => routeLines(parser.end())),
    // Anything that ends the reader, including a defect in a callback it runs,
    // terminates the connection so pending requests fail instead of hanging.
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        const failure = Cause.findErrorOption(cause);
        const error = Option.isSome(failure) ? failure.value : Cause.squash(cause);
        const normalized: AcpError.AcpError = isAcpError(error)
          ? error
          : new AcpError.AcpTransportError({
              operation: "read-input-stream",
              cause: error,
            });
        // A failed read may be the exit's echo; an ACP error or a defect is the cause itself.
        return handleTermination(
          normalized,
          Option.isSome(failure) && !isAcpError(failure.value)
            ? preferProcessExit(normalized)
            : Effect.succeed(normalized),
        );
      },
      onSuccess: () => handleTermination(new AcpError.AcpInputStreamEndedError({})),
    }),
    Effect.forkScoped,
  );

  // Only completed writes reset the deadline. More producers cannot hide a stalled sink.
  const watchWriter = Effect.suspend(() =>
    outstanding.size === 0
      ? Queue.take(progress)
      : Queue.take(progress).pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () =>
              Effect.fail(
                new AcpError.AcpTransportError({
                  detail: "ACP output writer stalled for 30 seconds",
                  cause: "Write deadline exceeded",
                }),
              ),
          }),
        ),
  ).pipe(Effect.forever);

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.flatMap((write) => {
      const begin = Effect.sync(() => {
        if (write.state === "cancelled") return [];
        write.state = "started";
        if (write.requestId !== undefined) queuedRequests.delete(write.requestId);
        return [write.payload];
      });
      const completion = Effect.sync(() => {
        if (!outstanding.delete(write)) return;
        outstandingBytes -= write.bytes;
        Queue.offerUnsafe(progress, undefined);
        if (write.acknowledgement !== undefined) {
          Deferred.doneUnsafe(write.acknowledgement, Effect.void);
        }
      });
      // Decided when the sink asks for this frame, so a cancellation until then still counts.
      return Stream.fromIterableEffect(begin).pipe(
        Stream.concat(Stream.fromEffect(completion).pipe(Stream.drain)),
      );
    }),
    Stream.run(options.stdio.stdout()),
    Effect.raceFirst(watchWriter),
    Effect.raceFirst(Deferred.await(terminationFailure)),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        if (Exit.isFailure(exit)) {
          const failure = Cause.findErrorOption(exit.cause);
          writerError ??=
            Option.isSome(failure) && isAcpError(failure.value)
              ? failure.value
              : new AcpError.AcpTransportError({
                  detail: Cause.hasInterruptsOnly(exit.cause)
                    ? "The ACP output writer was interrupted while closing"
                    : "Failed to write an outgoing ACP message",
                  cause: exit.cause,
                });
        } else if (!intentionalEnd) {
          writerError = new AcpError.AcpTransportError({
            detail: "ACP output writer ended before the protocol closed",
            cause: "Output writer ended",
          });
        }
        yield* Queue.shutdown(outgoing);
        for (const { acknowledgement } of outstanding) {
          if (acknowledgement === undefined) continue;
          if (writerError === undefined) yield* Deferred.succeed(acknowledgement, undefined);
          else yield* Deferred.fail(acknowledgement, writerError);
        }
        outstanding.clear();
        queuedRequests.clear();
        outstandingBytes = 0;
        const error = writerError;
        if (error !== undefined && !(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))) {
          yield* handleTermination(error);
        }
        if (Exit.isSuccess(exit))
          yield* options.testHooks?.onOutgoingWriterExit?.({ intentionalEnd }) ?? Effect.void;
      }),
    ),
    Effect.forkScoped,
  );

  // Protocol loops and per-message sends share the caller's operation span.
  const clientProtocol = RpcClient.Protocol.of({
    run: Effect.fnUntraced(function* (_clientId, f) {
      return yield* Stream.fromQueue(clientQueue).pipe(
        Stream.runForEach((message) => f(message)),
        Effect.forever,
      );
    }),
    send: Effect.fnUntraced(function* (_clientId, request) {
      return yield* offerOutgoing(request).pipe(
        Effect.mapError(
          (error) =>
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "Failed to send ACP protocol message.",
                cause: error,
              }),
            }),
        ),
      );
    }),
    supportsAck: true,
    supportsTransferables: false,
    codecFor: parserFactory.codecFor,
  });

  const serverProtocol = RpcServer.Protocol.of({
    run: Effect.fnUntraced(function* (f) {
      return yield* Stream.fromQueue(serverQueue).pipe(
        Stream.runForEach((message) => f(0, message)),
        Effect.forever,
      );
    }),
    disconnects,
    send: Effect.fnUntraced(function* (_clientId, response) {
      if (response._tag === "Exit") openTypedRequests.delete(response.requestId);
      return yield* offerOutgoing(response).pipe(
        Effect.tapError((error) =>
          response._tag === "Exit" && options.onOutgoingResponseFailure !== undefined
            ? options.onOutgoingResponseFailure(acpRequestIdentity(response.requestId), error)
            : Effect.void,
        ),
        Effect.orDie,
      );
    }),
    end: Effect.fn("RpcServer.Protocol.end")(function (_clientId) {
      return Effect.sync(() => {
        intentionalEnd = true;
      }).pipe(Effect.andThen(Queue.end(outgoing)));
    }),
    clientIds: Effect.succeed(new Set([0])),
    initialMessage: Effect.succeedNone,
    supportsAck: true,
    supportsTransferables: false,
    codecFor: parserFactory.codecFor,
    supportsSpanPropagation: true,
    supportsNotifications: true,
  });

  // JSON-RPC notifications carry no `id`. Encoding a Request without `isNotification`
  // emits an `id`, which real agents (Grok CLI) parse as a malformed request and silently drop.
  const sendNotification = Effect.fn("sendNotification")(function* (
    method: string,
    payload: unknown,
  ) {
    yield* ensureActive;
    yield* logProtocol({
      direction: "outgoing",
      stage: "decoded",
      payload: { _tag: "Notification", tag: method, payload },
    });
    const exit = encodeJsonRpcNotification({ jsonrpc: "2.0", method, params: payload });
    if (Exit.isFailure(exit)) {
      return yield* AcpError.AcpProtocolParseError.fromEncodingError(
        method,
        undefined,
        Cause.squash(exit.cause),
      );
    }
    const encoded = `${exit.value}\n`;
    yield* logProtocol({ direction: "outgoing", stage: "raw", payload: encoded });
    // FIFO queue admission preserves wire ordering against later requests
    // (a session/prompt sent after session/cancel cannot overtake it).
    yield* enqueueWrite(encoded);
  });

  const sendRequest = Effect.fn("sendRequest")(function* (method: string, payload: unknown) {
    yield* ensureActive;
    const requestId = yield* Ref.modify(
      nextRequestId,
      (current) => [current, current + 1] as const,
    );
    const deferred = yield* Deferred.make<unknown, AcpError.AcpError>();
    return yield* Effect.acquireUseRelease(
      Ref.update(extPending, (pending) =>
        new Map(pending).set(acpRequestIdentity(requestId), { deferred, method }),
      ),
      () =>
        offerOutgoing({
          _tag: "Request",
          id: requestId,
          tag: method,
          payload,
          headers: [],
        }).pipe(Effect.andThen(Deferred.await(deferred))),
      () => Effect.andThen(cancelQueuedRequest(requestId), removeExtPending(requestId)),
    );
  });

  return {
    clientProtocol,
    serverProtocol,
    incoming:
      rawNotificationBacklog === undefined
        ? subscribeRawNotifications
        : readRawNotifications(rawNotificationBacklog),
    request: sendRequest,
    notify: sendNotification,
  } satisfies AcpPatchedProtocol;
});

const isProtocolError = Schema.is(AcpSchema.Error);

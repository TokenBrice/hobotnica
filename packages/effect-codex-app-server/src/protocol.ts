import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as CodexRpc from "./_generated/meta.gen.ts";
import * as CodexError from "./errors.ts";
import { JsonRpcId, JsonRpcResponseEnvelope } from "./_internal/shared.ts";
const isJsonRpcId = Schema.is(JsonRpcId);
const isJsonRpcResponseEnvelope = Schema.is(JsonRpcResponseEnvelope);
const isCodexAppServerError = Schema.is(CodexError.CodexAppServerError);
const MAX_BUFFERED_RAW_MESSAGES = 32;
// Each raw stream also keeps at most this many serialized bytes. Its newest message
// is always kept, so one frame over the budget evicts the backlog instead of itself.
const MAX_BUFFERED_RAW_MESSAGE_BYTES = 16 * 1024 * 1024;
// Bound JSONL lines before joining and parsing; the LF delimiter is excluded.
const MAX_INCOMING_MESSAGE_BYTES = 128 * 1024 * 1024;
export const MAX_CONSECUTIVE_STRAY_LINES = 100;
const EXIT_STATUS_GRACE = "250 millis";
// Queued and in-flight writes together. A frame over the byte budget is still sent when alone.
const MAX_OUTGOING_WRITES = 4096;
const MAX_OUTGOING_BYTES = 64 * 1024 * 1024;
const WRITE_STALL_TIMEOUT = "30 seconds";

export interface CodexAppServerProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly stage: "raw" | "decoded" | "decode_failed";
  readonly payload: unknown;
}

export interface CodexAppServerIncomingNotification {
  readonly method: string;
  readonly params?: unknown;
}

export interface CodexAppServerIncomingRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: unknown;
}

type ResponseWrite = Deferred.Deferred<void, CodexError.CodexAppServerError>;

export const CodexAppServerOutputWriter = Context.Reference<
  ((frame: string) => Effect.Effect<void, CodexError.CodexAppServerError>) | undefined
>("effect-codex-app-server/protocol/OutputWriter", { defaultValue: () => undefined });

const ServerRequestResponse = Context.Reference<{ written?: ResponseWrite } | undefined>(
  "effect-codex-app-server/protocol/ServerRequestResponse",
  { defaultValue: () => undefined },
);

export const trackServerRequestResponse = (written: ResponseWrite): Effect.Effect<void> =>
  Effect.flatMap(ServerRequestResponse, (response) => {
    if (response === undefined) return Deferred.succeed(written, undefined).pipe(Effect.asVoid);
    return Effect.sync(() => {
      response.written = written;
    });
  });

export const writeCodexAppServerFrame = (writable: NodeJS.WritableStream, frame: string) =>
  Effect.callback<void, CodexError.CodexAppServerTransportError>((resume) => {
    const complete = (cause?: unknown) =>
      resume(
        cause == null
          ? Effect.void
          : Effect.fail(
              new CodexError.CodexAppServerTransportError({
                operation: "write-output-stream",
                cause,
              }),
            ),
      );
    try {
      writable.write(frame, complete);
    } catch (cause) {
      complete(cause);
    }
  });

export interface CodexAppServerPatchedProtocolOptions {
  readonly stdio: Stdio.Stdio;
  readonly terminationError?: Effect.Effect<CodexError.CodexAppServerError>;
  /**
   * Completes when the process exits. A descendant can keep stdout open past that exit, so the
   * reader stops shortly after it instead of waiting for the pipe to close.
   */
  readonly watchTermination?: Effect.Effect<unknown>;
  /**
   * Gives each raw stream reader only what arrives while it runs, and keeps nothing between
   * readers. By default one backlog is kept for whoever reads next.
   */
  readonly discardUnreadMessages?: boolean;
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  // Test override; production uses MAX_INCOMING_MESSAGE_BYTES.
  readonly maxIncomingMessageBytes?: number;
  // Test override; production uses MAX_OUTGOING_BYTES.
  readonly maxOutgoingBytes?: number;
  readonly logger?: (event: CodexAppServerProtocolLogEvent) => Effect.Effect<void, never>;
  /** A typed failure ends the connection with that error, as does a defect. */
  readonly onNotification?: (
    notification: CodexAppServerIncomingNotification,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly onRequest?: (
    request: CodexAppServerIncomingRequest,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly onTermination?: (error: CodexError.CodexAppServerError) => Effect.Effect<void, never>;
}

export interface CodexAppServerPatchedProtocol {
  readonly incomingNotifications: Stream.Stream<CodexAppServerIncomingNotification>;
  readonly incomingRequests: Stream.Stream<CodexAppServerIncomingRequest>;
  readonly request: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  readonly notify: (
    method: string,
    payload?: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respond: (
    requestId: string | number,
    result: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly respondError: (
    requestId: string | number,
    error: CodexError.CodexAppServerRequestError,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
}

interface CodexAppServerOutgoingWrite {
  encoded: string;
  readonly bytes: number;
  readonly written?: ResponseWrite;
  readonly requestId?: number;
  started: boolean;
}

interface CodexAppServerPendingRequest {
  readonly deferred: Deferred.Deferred<unknown, CodexError.CodexAppServerError>;
  readonly method: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isIncomingRequest(value: unknown): value is CodexAppServerIncomingRequest {
  if (!isObject(value) || typeof value.method !== "string") {
    return false;
  }
  return isJsonRpcId(value.id);
}

function isIncomingNotification(value: unknown): value is CodexAppServerIncomingNotification {
  return isObject(value) && typeof value.method === "string" && !("id" in value);
}

function isIncomingResponse(value: unknown): value is typeof JsonRpcResponseEnvelope.Type {
  return isJsonRpcResponseEnvelope(value);
}

const encodeJsonString = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

// Same JSON.parse without a reviver as Schema.fromJsonString(Schema.Unknown), minus its per-line
// Effect pipeline; None for invalid JSON.
function parseJsonLine(line: string): Option.Option<unknown> {
  try {
    return Option.some(JSON.parse(line));
  } catch {
    return Option.none();
  }
}

const encodeWireMessage = (
  message: Record<string, unknown>,
): Effect.Effect<string, CodexError.CodexAppServerProtocolParseError> =>
  encodeJsonString(message).pipe(
    Effect.map((encoded) => `${encoded}\n`),
    Effect.mapError((cause) => {
      const method = typeof message.method === "string" ? message.method : undefined;
      const requestId =
        typeof message.id === "string" || typeof message.id === "number"
          ? String(message.id)
          : undefined;
      return CodexError.CodexAppServerProtocolParseError.fromSchemaError(
        "encode-wire-message",
        cause,
        {
          ...(method === undefined ? {} : { method }),
          ...(requestId === undefined ? {} : { requestId }),
        },
      );
    }),
  );

const decodeWireMessage = (
  line: string,
): Effect.Effect<unknown, CodexError.CodexAppServerProtocolParseError> =>
  decodeJsonString(line).pipe(
    Effect.mapError((cause) =>
      CodexError.CodexAppServerProtocolParseError.fromSchemaError("decode-wire-message", cause),
    ),
  );

const normalizeIncomingError = (
  error: unknown,
  operation: CodexError.CodexAppServerTransportOperation,
): CodexError.CodexAppServerError =>
  isCodexAppServerError(error)
    ? error
    : new CodexError.CodexAppServerTransportError({
        operation,
        cause: error,
      });

const toProtocolMessage = (
  requestId: string | number,
  fields: {
    readonly result?: unknown;
    readonly error?: CodexError.CodexAppServerProtocolErrorShape;
  },
): { readonly [key: string]: unknown } => ({
  id: requestId,
  // JSON drops an undefined result, and Codex keeps waiting on a response without one.
  ...(fields.error !== undefined ? { error: fields.error } : { result: fields.result ?? null }),
});

interface RawMessageReader<A> {
  readonly queue: Queue.Queue<{ readonly message: A; readonly bytes: number }, Cause.Done<void>>;
  bufferedBytes: number;
}

/** A raw message stream whose readers are bounded by message count and aggregate serialized size. */
const makeRawMessageBuffer = Effect.fnUntraced(function* <A>(discardUnread: boolean) {
  const makeReader = Effect.map(
    Queue.unbounded<{ readonly message: A; readonly bytes: number }, Cause.Done<void>>(),
    (queue): RawMessageReader<A> => ({ queue, bufferedBytes: 0 }),
  );
  const read = (reader: RawMessageReader<A>) =>
    Stream.fromPull(
      Effect.succeed(
        Queue.take(reader.queue).pipe(
          Effect.map(({ message, bytes }) => {
            reader.bufferedBytes -= bytes;
            return [message] as const;
          }),
        ),
      ),
    );
  const backlog = discardUnread ? undefined : yield* makeReader;
  const readers = new Set(backlog === undefined ? [] : [backlog]);
  let ended = false;
  return {
    // Offer and eviction share one sync block, so readers never see more than the limits allow.
    offer: (message: A, bytes: number) =>
      Effect.sync(() => {
        for (const reader of readers) {
          if (!Queue.offerUnsafe(reader.queue, { message, bytes })) continue;
          reader.bufferedBytes += bytes;
          while (
            Queue.sizeUnsafe(reader.queue) > MAX_BUFFERED_RAW_MESSAGES ||
            (Queue.sizeUnsafe(reader.queue) > 1 &&
              reader.bufferedBytes > MAX_BUFFERED_RAW_MESSAGE_BYTES)
          ) {
            const dropped = Queue.takeUnsafe(reader.queue);
            if (dropped === undefined || Exit.isFailure(dropped)) break;
            reader.bufferedBytes -= dropped.value.bytes;
          }
        }
      }),
    end: Effect.sync(() => {
      ended = true;
      for (const { queue } of readers) Queue.endUnsafe(queue);
    }),
    stream:
      backlog !== undefined
        ? read(backlog)
        : Stream.unwrap(
            Effect.acquireRelease(
              Effect.tap(makeReader, (reader) =>
                Effect.sync(() => {
                  readers.add(reader);
                  if (ended) Queue.endUnsafe(reader.queue);
                }),
              ),
              (reader) =>
                Effect.sync(() => {
                  readers.delete(reader);
                }),
            ).pipe(Effect.map(read)),
          ),
  };
});

export const makeCodexAppServerPatchedProtocol = Effect.fn("makeCodexAppServerPatchedProtocol")(
  function* (
    options: CodexAppServerPatchedProtocolOptions,
  ): Effect.fn.Return<CodexAppServerPatchedProtocol, never, Scope.Scope> {
    const protocolScope = yield* Scope.Scope;
    const requestHandlerScope = yield* Scope.fork(protocolScope, "parallel");
    const writeFrame = yield* CodexAppServerOutputWriter;
    const outgoing = yield* Queue.unbounded<CodexAppServerOutgoingWrite, Cause.Done<void>>();
    // Holds a token whenever the write-stall deadline has to be reconsidered.
    const writeProgress = yield* Queue.dropping<void>(1);
    const outstandingWrites = new Set<CodexAppServerOutgoingWrite>();
    let outstandingBytes = 0;
    const maxOutgoingBytes = options.maxOutgoingBytes ?? MAX_OUTGOING_BYTES;
    const discardUnread = options.discardUnreadMessages === true;
    const incomingNotifications =
      yield* makeRawMessageBuffer<CodexAppServerIncomingNotification>(discardUnread);
    const incomingRequests =
      yield* makeRawMessageBuffer<CodexAppServerIncomingRequest>(discardUnread);
    const pending = yield* Ref.make(new Map<number, CodexAppServerPendingRequest>());
    const nextRequestId = yield* Ref.make(1);
    const maxIncomingMessageBytes = options.maxIncomingMessageBytes ?? MAX_INCOMING_MESSAGE_BYTES;
    const remainder: Array<string> = [];
    let remainderBytes = 0;
    let consecutiveStrayLines = 0;
    const terminationHandled = yield* Ref.make(false);
    const terminationFailure = yield* Ref.make(Option.none<CodexError.CodexAppServerError>());
    const terminationSignal = yield* Deferred.make<void>();
    const activeRequestHandlers = yield* Ref.make(0);
    const requestHandlers = yield* FiberMap.make<string | number>().pipe(
      Scope.provide(requestHandlerScope),
    );

    const logProtocol = (event: CodexAppServerProtocolLogEvent) => {
      if (event.direction === "incoming" && !options.logIncoming) {
        return Effect.void;
      }
      if (event.direction === "outgoing" && !options.logOutgoing) {
        return Effect.void;
      }
      return (
        options.logger?.(event) ??
        Effect.logDebug("Codex App Server protocol event").pipe(Effect.annotateLogs({ event }))
      );
    };

    const failAllPending = (error: CodexError.CodexAppServerError) =>
      Ref.get(pending).pipe(
        Effect.flatMap((current) =>
          Effect.forEach([...current.values()], ({ deferred }) => Deferred.fail(deferred, error), {
            discard: true,
          }),
        ),
        Effect.andThen(Ref.set(pending, new Map())),
      );

    // Settles everything that waits on the connection; nothing queued is written after this.
    const closeConnection = Effect.fnUntraced(function* (error: CodexError.CodexAppServerError) {
      yield* Ref.set(terminationFailure, Option.some(error));
      yield* failAllPending(error);
      yield* incomingNotifications.end;
      yield* incomingRequests.end;
      yield* Queue.clear(outgoing);
      for (const write of outstandingWrites) {
        if (!write.started) outstandingWrites.delete(write);
      }
      yield* Queue.end(outgoing);
      yield* Deferred.succeed(terminationSignal, undefined);
    });

    // Pending requests wait on this, so it settles them even when classification is interrupted.
    const handleTermination = (
      fallback: CodexError.CodexAppServerError,
      classify: Effect.Effect<CodexError.CodexAppServerError> = Effect.succeed(fallback),
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Ref.modify(terminationHandled, (handled) => {
          if (handled) {
            return [Effect.void, true] as const;
          }
          return [
            Effect.gen(function* () {
              const classified = yield* Effect.exit(restore(classify));
              const error = Exit.isSuccess(classified) ? classified.value : fallback;
              yield* closeConnection(error);
              const interrupted =
                Exit.isFailure(classified) && Cause.hasInterruptsOnly(classified.cause);
              if (options.onTermination) {
                // The interrupted fiber cannot wait for the callback without holding up its scope.
                yield* interrupted
                  ? Effect.forkDetach(options.onTermination(error))
                  : restore(options.onTermination(error));
              }
              if (interrupted) return yield* Effect.failCause(classified.cause);
            }).pipe(
              // A request handler may itself end the connection. Let it notify callers first.
              Effect.ensuring(
                Scope.close(requestHandlerScope, Exit.void).pipe(
                  Effect.forkIn(protocolScope, { startImmediately: true }),
                ),
              ),
            ),
            true,
          ] as const;
        }).pipe(Effect.flatten),
      );

    // Node ends stdout before it reports the exit of a crashed process, so wait briefly
    // for the exit status. Pipes can also close while the process keeps running, so the
    // wait must not hang pending requests.
    const exitStatusOr = (
      fallback: CodexError.CodexAppServerError,
      operation: "read-input-stream" | "write-output-stream",
    ) =>
      options.terminationError === undefined
        ? Effect.succeed(fallback)
        : options.terminationError.pipe(
            Effect.timeoutOrElse({
              duration: EXIT_STATUS_GRACE,
              orElse: () => Effect.succeed(fallback),
            }),
            // A defect here would leave termination marked handled but unfinished.
            Effect.catchDefect((cause) =>
              Effect.succeed(new CodexError.CodexAppServerTransportError({ operation, cause })),
            ),
          );

    const offerOutgoing =
      /* Every protocol write reaches this helper; request spans cover the operation. */
      Effect.fnUntraced(function* (
        message: Record<string, unknown>,
        {
          written,
          requestId,
        }: { readonly written?: ResponseWrite; readonly requestId?: number } = {},
      ) {
        const failure = yield* Ref.get(terminationFailure);
        if (Option.isSome(failure)) return yield* failure.value;

        yield* logProtocol({
          direction: "outgoing",
          stage: "decoded",
          payload: message,
        });
        const encoded = yield* encodeWireMessage(message);
        yield* logProtocol({
          direction: "outgoing",
          stage: "raw",
          payload: encoded,
        });
        // Encoding and logging can yield, so admission checks again. Nothing below it yields.
        const closed = yield* Ref.get(terminationFailure);
        if (Option.isSome(closed)) return yield* closed.value;
        const bytes = Buffer.byteLength(encoded, "utf8");
        if (
          outstandingWrites.size >= MAX_OUTGOING_WRITES ||
          (outstandingWrites.size > 0 && outstandingBytes + bytes > maxOutgoingBytes)
        ) {
          const error = new CodexError.CodexAppServerTransportError({
            operation: "write-output-stream",
            cause: new Error("Codex App Server output exceeded the outstanding write limit."),
          });
          yield* handleTermination(error);
          return yield* error;
        }
        const write: CodexAppServerOutgoingWrite = {
          encoded,
          bytes,
          started: false,
          ...(written && writeFrame ? { written } : {}),
          ...(requestId === undefined ? {} : { requestId }),
        };
        if (!Queue.offerUnsafe(outgoing, write)) {
          return yield* new CodexError.CodexAppServerInputStreamEndedError({});
        }
        if (outstandingWrites.size === 0) Queue.offerUnsafe(writeProgress, undefined);
        outstandingWrites.add(write);
        outstandingBytes += bytes;
        if (writeFrame === undefined && written !== undefined) {
          yield* Deferred.succeed(written, undefined);
        }
      });

    // Only a finished write is progress. An abandoned one that was never sent resets the deadline
    // just when nothing is left to wait for, so cancelled requests cannot hide a stalled sink.
    const releaseWrite = (write: CodexAppServerOutgoingWrite) => {
      if (!outstandingWrites.delete(write)) return;
      outstandingBytes -= write.bytes;
      if (write.started || outstandingWrites.size === 0) {
        Queue.offerUnsafe(writeProgress, undefined);
      }
    };

    const removePending = (requestId: number) =>
      Ref.update(pending, (current) => {
        if (!current.has(requestId)) {
          return current;
        }
        const next = new Map(current);
        next.delete(requestId);
        return next;
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            for (const write of outstandingWrites) {
              if (write.requestId !== requestId || write.started) continue;
              write.encoded = "";
              releaseWrite(write);
            }
          }),
        ),
      );

    const resolvePending = (
      requestId: number,
      handler: (pendingRequest: CodexAppServerPendingRequest) => Effect.Effect<void>,
    ) =>
      Ref.modify(pending, (current) => {
        const pendingRequest = current.get(requestId);
        if (!pendingRequest) {
          return [Effect.void, current] as const;
        }
        const next = new Map(current);
        next.delete(requestId);
        return [handler(pendingRequest), next] as const;
      }).pipe(Effect.flatten);

    const respond = (requestId: string | number, result: unknown) =>
      offerOutgoing(toProtocolMessage(requestId, { result }));

    const respondError = (
      requestId: string | number,
      error: CodexError.CodexAppServerRequestError,
    ) => offerOutgoing(toProtocolMessage(requestId, { error: error.toProtocolError() }));

    const handleResponse = (response: typeof JsonRpcResponseEnvelope.Type) => {
      const requestId = response.id;
      // Every ID sent is a number, so a string ID answers nothing here, even one like "1".
      if (typeof requestId !== "number") return Effect.void;
      const protocolError = response.error;
      if (protocolError !== undefined) {
        return resolvePending(requestId, ({ deferred, method }) =>
          Deferred.fail(
            deferred,
            CodexError.CodexAppServerRequestError.fromProtocolError(
              protocolError,
              method,
              String(requestId),
            ),
          ),
        );
      }
      return resolvePending(requestId, ({ deferred }) =>
        Deferred.succeed(deferred, response.result),
      );
    };

    const handleRequest = (request: CodexAppServerIncomingRequest, bytes: number) =>
      incomingRequests.offer(request, bytes).pipe(
        Effect.flatMap(() => {
          const handler = options.onRequest;
          if (!handler) return Effect.void;

          return Ref.modify(activeRequestHandlers, (count) =>
            count >= MAX_BUFFERED_RAW_MESSAGES ? [false, count] : [true, count + 1],
          ).pipe(
            Effect.flatMap((accepted) => {
              if (!accepted) {
                return respondError(
                  request.id,
                  CodexError.CodexAppServerRequestError.overloaded(
                    "Too many Codex requests are already active.",
                  ),
                );
              }

              const response: { written?: ResponseWrite } = {};
              return Effect.suspend(() => handler(request)).pipe(
                Effect.provideService(ServerRequestResponse, response),
                // Adapter handlers end in Effect.orDie; Codex waits for an answer regardless.
                Effect.catchDefect(() =>
                  Effect.logError("Codex request handler failed").pipe(
                    Effect.annotateLogs({
                      method: Object.hasOwn(CodexRpc.SERVER_REQUEST_PARAMS, request.method)
                        ? request.method
                        : "unknown",
                    }),
                    Effect.andThen(
                      Effect.fail(CodexError.CodexAppServerRequestError.internalError()),
                    ),
                  ),
                ),
                Effect.matchEffect({
                  onFailure: (error) =>
                    (response.written === undefined
                      ? Effect.void
                      : Deferred.fail(response.written, error)
                    ).pipe(
                      Effect.andThen(
                        respondError(
                          request.id,
                          CodexError.CodexAppServerRequestError.fromAppServerError(
                            error,
                            request.method,
                          ),
                        ),
                      ),
                    ),
                  onSuccess: (result) =>
                    offerOutgoing(toProtocolMessage(request.id, { result }), response).pipe(
                      Effect.andThen(
                        response.written === undefined
                          ? Effect.void
                          : Deferred.await(response.written).pipe(Effect.ignore),
                      ),
                    ),
                }),
                Effect.onError((cause) => {
                  if (response.written === undefined) return Effect.void;
                  return Deferred.fail(
                    response.written,
                    Option.getOrElse(Cause.findErrorOption(cause), () =>
                      CodexError.CodexAppServerRequestError.internalError(
                        "Codex ended the request before its response was written.",
                        undefined,
                        {
                          method: request.method,
                          requestId: String(request.id),
                          operation: "handle-request",
                        },
                      ),
                    ),
                  );
                }),
                Effect.ensuring(
                  Ref.update(activeRequestHandlers, (count) => Math.max(0, count - 1)),
                ),
                Effect.catch((error) =>
                  handleTermination(error).pipe(Effect.forkIn(protocolScope), Effect.asVoid),
                ),
                FiberMap.run(requestHandlers, request.id),
                Effect.asVoid,
              );
            }),
          );
        }),
        Effect.asVoid,
      );

    // Codex settles requests itself when their turn ends; a handler still waiting would hold its slot.
    const releaseResolvedRequest = (notification: CodexAppServerIncomingNotification) =>
      notification.method === "serverRequest/resolved" &&
      isObject(notification.params) &&
      isJsonRpcId(notification.params.requestId)
        ? FiberMap.remove(requestHandlers, notification.params.requestId)
        : Effect.void;

    const handleNotification = (notification: CodexAppServerIncomingNotification, bytes: number) =>
      releaseResolvedRequest(notification).pipe(
        Effect.andThen(incomingNotifications.offer(notification, bytes)),
        Effect.andThen(options.onNotification ? options.onNotification(notification) : Effect.void),
        Effect.asVoid,
      );

    // The transport is shared by every thread; a stray stdout line (a wrapper's
    // warning, say) costs only that line. A stdout that is only noise still ends it.
    const skipStrayLine = (error: CodexError.CodexAppServerProtocolParseError) => {
      consecutiveStrayLines += 1;
      if (consecutiveStrayLines > MAX_CONSECUTIVE_STRAY_LINES) return Effect.fail(error);
      return Effect.logWarning("Skipped a Codex App Server stdout line that is not JSON-RPC").pipe(
        Effect.annotateLogs({
          operation: error.operation,
          ...(error.payloadKind === undefined ? {} : { payloadKind: error.payloadKind }),
          ...(error.presentFields === undefined ? {} : { presentFields: error.presentFields }),
        }),
      );
    };

    const logDecodeFailure = (error: CodexError.CodexAppServerProtocolParseError) =>
      logProtocol({
        direction: "incoming",
        stage: "decode_failed",
        payload: {
          operation: error.operation,
          ...(error.method === undefined ? {} : { method: error.method }),
          ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
          ...(error.issueCount === undefined ? {} : { issueCount: error.issueCount }),
          ...(error.issueKinds === undefined ? {} : { issueKinds: error.issueKinds }),
          ...(error.maximumPathDepth === undefined
            ? {}
            : { maximumPathDepth: error.maximumPathDepth }),
        },
      });

    // Every Codex frame passes through here on the shared reader, so only invalid JSON
    // takes the schema path, for its sanitized diagnostics.
    const handleLine = Effect.fnUntraced(function* (
      line: string,
      bytes: number,
      finalFragment = false,
    ) {
      if (line.trim().length === 0) return;
      yield* logProtocol({ direction: "incoming", stage: "raw", payload: line });
      const parsed = parseJsonLine(line);
      let value: unknown;
      if (Option.isSome(parsed)) {
        value = parsed.value;
      } else {
        const decoded = yield* Effect.result(decodeWireMessage(line));
        if (Result.isFailure(decoded)) {
          yield* logDecodeFailure(decoded.failure);
          // An incomplete frame at EOF cannot be followed by a valid response.
          if (finalFragment) return yield* decoded.failure;
          return yield* skipStrayLine(decoded.failure);
        }
        value = decoded.success;
      }
      yield* logProtocol({ direction: "incoming", stage: "decoded", payload: value });

      if (Option.isSome(yield* Ref.get(terminationFailure))) return;
      // Notifications carry no id and responses no method, so only requests can match twice.
      if (isIncomingNotification(value)) {
        consecutiveStrayLines = 0;
        return yield* handleNotification(value, bytes);
      }
      if (isIncomingRequest(value)) {
        consecutiveStrayLines = 0;
        return yield* handleRequest(value, bytes);
      }
      // Both envelope fields are optional in the schema. An ID alone may be a wrapper log.
      const responseShaped = isObject(value) && ("result" in value || "error" in value);
      if (responseShaped && isIncomingResponse(value)) {
        consecutiveStrayLines = 0;
        return yield* handleResponse(value);
      }
      const error = CodexError.CodexAppServerProtocolParseError.fromUnroutableMessage(value);
      if (
        responseShaped &&
        isObject(value) &&
        typeof value.id === "number" &&
        (yield* Ref.get(pending)).has(value.id)
      ) {
        consecutiveStrayLines = 0;
        return yield* resolvePending(value.id, ({ deferred }) => Deferred.fail(deferred, error));
      }
      return yield* skipStrayLine(error);
    });

    // Closing the scope interrupts the reader and writer without a termination, so callers in an
    // outer scope would wait forever. Registered before both fibers, so it runs after they stop.
    yield* Effect.addFinalizer(() =>
      Ref.getAndSet(terminationHandled, true).pipe(
        Effect.flatMap((handled) =>
          handled
            ? Effect.void
            : closeConnection(new CodexError.CodexAppServerInputStreamEndedError({})),
        ),
      ),
    );

    const input =
      options.watchTermination === undefined
        ? options.stdio.stdin
        : options.stdio.stdin.pipe(
            Stream.interruptWhen(
              options.watchTermination.pipe(Effect.andThen(Effect.sleep(EXIT_STATUS_GRACE))),
            ),
          );
    yield* input.pipe(
      Stream.interruptWhen(Deferred.await(terminationSignal)),
      Stream.decodeText(),
      Stream.runForEach(
        Effect.fnUntraced(function* (chunk) {
          let start = 0;
          while (start < chunk.length) {
            const newline = chunk.indexOf("\n", start);
            const fragment = chunk.slice(start, newline === -1 ? chunk.length : newline);
            // decodeText holds back split UTF-8 sequences, so fragment byte sums are exact.
            remainderBytes += Buffer.byteLength(fragment, "utf8");
            if (remainderBytes > maxIncomingMessageBytes) {
              remainder.length = 0;
              return yield* new CodexError.CodexAppServerTransportError({
                operation: "read-input-stream",
                cause: new Error(`Incoming message exceeded ${maxIncomingMessageBytes} bytes.`),
              });
            }
            remainder.push(fragment);
            if (newline === -1) break;
            const line = remainder.join("").replace(/\r$/, "");
            const lineBytes = remainderBytes;
            remainder.length = 0;
            remainderBytes = 0;
            yield* handleLine(line, lineBytes);
            start = newline + 1;
          }
        }),
      ),
      Effect.matchEffect({
        onFailure: (error) => handleTermination(normalizeIncomingError(error, "read-input-stream")),
        onSuccess: () =>
          Effect.sync(() => {
            const line = remainder.join("");
            const lineBytes = remainderBytes;
            remainder.length = 0;
            remainderBytes = 0;
            return [line, lineBytes] as const;
          }).pipe(
            Effect.flatMap(([line, lineBytes]) => handleLine(line, lineBytes, true)),
            Effect.matchEffect({
              onFailure: (error) => handleTermination(error),
              onSuccess: () => {
                const ended = new CodexError.CodexAppServerInputStreamEndedError({});
                return handleTermination(ended, exitStatusOr(ended, "read-input-stream"));
              },
            }),
          ),
      }),
      Effect.catchCause((cause) =>
        handleTermination(
          new CodexError.CodexAppServerTransportError({
            operation: "read-input-stream",
            cause: Cause.squash(cause),
          }),
        ),
      ),
      Effect.forkScoped,
    );

    // False for a write whose request was cancelled or whose response was already settled.
    const beginWrite = (write: CodexAppServerOutgoingWrite) => {
      if (
        Option.isSome(Ref.getUnsafe(terminationFailure)) ||
        !outstandingWrites.has(write) ||
        (write.requestId !== undefined && !Ref.getUnsafe(pending).has(write.requestId)) ||
        (write.written !== undefined && Deferred.isDoneUnsafe(write.written))
      ) {
        releaseWrite(write);
        return false;
      }
      write.started = true;
      return true;
    };
    const finishWrite = (write: CodexAppServerOutgoingWrite) =>
      Effect.sync(() => releaseWrite(write));
    // Pull one frame at a time so a blocked sink cannot pre-validate the next request.
    const writes = Stream.fromEffectRepeat(Queue.take(outgoing));
    const writeOutgoing: Effect.Effect<
      void,
      CodexError.CodexAppServerError | PlatformError.PlatformError
    > =
      writeFrame === undefined
        ? writes.pipe(
            Stream.flatMap((write) =>
              beginWrite(write)
                ? Stream.make(write.encoded).pipe(
                    Stream.concat(Stream.fromEffect(finishWrite(write)).pipe(Stream.drain)),
                  )
                : Stream.empty,
            ),
            Stream.run(options.stdio.stdout()),
          )
        : Stream.runForEach(writes, (write) =>
            Effect.suspend(() => {
              if (!beginWrite(write)) return Effect.void;
              const { written } = write;
              const sent = writeFrame(write.encoded).pipe(Effect.tap(() => finishWrite(write)));
              if (written === undefined) return sent;
              return sent.pipe(
                Effect.tap(() => Deferred.succeed(written, undefined)),
                Effect.tapError((error) => Deferred.fail(written, error)),
              );
            }),
          );
    // Only finished writes move the deadline, so more producers cannot hide a stalled sink.
    const watchWrites = Effect.suspend(() =>
      outstandingWrites.size === 0
        ? Queue.take(writeProgress)
        : Queue.take(writeProgress).pipe(
            Effect.timeoutOrElse({
              duration: WRITE_STALL_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new CodexError.CodexAppServerTransportError({
                    operation: "write-output-stream",
                    cause: new Error(
                      `Codex App Server did not accept output for ${WRITE_STALL_TIMEOUT}.`,
                    ),
                  }),
                ),
            }),
          ),
    ).pipe(Effect.forever);
    yield* writeOutgoing.pipe(
      Effect.raceFirst(watchWrites),
      Effect.catchCause((cause) => {
        const error = normalizeIncomingError(Cause.squash(cause), "write-output-stream");
        // Writing to a process that already exited fails with EPIPE; report the exit.
        return handleTermination(error, exitStatusOr(error, "write-output-stream"));
      }),
      Effect.forkScoped,
    );

    const request = Effect.fn("CodexAppServerProtocol.request")(function* (
      method: string,
      payload?: unknown,
    ) {
      const requestId = yield* Ref.modify(
        nextRequestId,
        (current) => [current, current + 1] as const,
      );
      const attributes = {
        "rpc.system": "jsonrpc",
        "rpc.method": method,
        "rpc.request_id": requestId,
      };
      yield* Effect.annotateCurrentSpan(attributes);
      const deferred = yield* Deferred.make<unknown, CodexError.CodexAppServerError>();
      return yield* Effect.acquireUseRelease(
        Ref.update(pending, (current) => new Map(current).set(requestId, { deferred, method })),
        () =>
          Effect.gen(function* () {
            yield* offerOutgoing(
              {
                id: requestId,
                method,
                ...(payload !== undefined ? { params: payload } : {}),
              },
              { requestId },
            ).pipe(Effect.withSpan("CodexAppServerProtocol.request.enqueue", { attributes }));
            // Includes queue/stdin delivery, Codex work and response routing, not just T3 CPU.
            return yield* Deferred.await(deferred).pipe(
              Effect.withSpan("CodexAppServerProtocol.request.awaitResponse", { attributes }),
            );
          }),
        () => removePending(requestId),
      );
    });

    const notify = (method: string, payload?: unknown) =>
      offerOutgoing({
        method,
        ...(payload !== undefined ? { params: payload } : {}),
      });

    return {
      incomingNotifications: incomingNotifications.stream,
      incomingRequests: incomingRequests.stream,
      request,
      notify,
      respond,
      respondError,
    } satisfies CodexAppServerPatchedProtocol;
  },
);

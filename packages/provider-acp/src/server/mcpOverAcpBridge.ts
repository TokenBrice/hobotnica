// @effect-diagnostics globalJsonInEffect:off -- measures the serialized message size before sending
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as AcpSchema from "effect-acp/compat";

import { MCP_TOOL_EXPOSURE_HEADER, type McpToolExposureMode } from "@hobotnica/shared/mcpApp";
import { discardResponseBody, responsePayloads } from "@hobotnica/shared/mcpResponsePayloads";

const MAX_CONNECTIONS = 16;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
// Runtime teardown waits on disconnect, so an endpoint that never answers must not hold it.
const DISCONNECT_TIMEOUT = "5 seconds";

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

interface OutgoingMessage {
  readonly jsonrpc: "2.0";
  readonly id?: number;
  readonly method: string;
  readonly params?: unknown;
}

interface ServerBinding {
  readonly endpoint: string;
  readonly authorization: string;
  readonly toolExposure?: McpToolExposureMode;
}

interface Connection {
  readonly server: ServerBinding;
  readonly mutex: Semaphore.Semaphore;
  readonly closed: Deferred.Deferred<void>;
  readonly transport: ConnectionTransport | undefined;
  sessionId: string | null;
  protocolVersion: string | null;
  nextRequestId: number;
}

export class AcpMcpOverAcpError extends Schema.TaggedError<AcpMcpOverAcpError>()(
  "AcpMcpOverAcpError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const isAcpMcpOverAcpError = Schema.is(AcpMcpOverAcpError);

const bridgeError = (cause: unknown): AcpMcpOverAcpError =>
  isAcpMcpOverAcpError(cause)
    ? cause
    : new AcpMcpOverAcpError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      });

const asEnvelope = (value: unknown): JsonRpcEnvelope | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRpcEnvelope)
    : null;

function protocolVersionOf(payload: unknown): string | null {
  const result = asEnvelope(payload)?.result;
  if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
  const protocolVersion = (result as { readonly protocolVersion?: unknown }).protocolVersion;
  return typeof protocolVersion === "string" && protocolVersion.length > 0 ? protocolVersion : null;
}

function errorMessage(error: unknown): string {
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    return "The MCP server returned an error.";
  }
  const message = (error as { readonly message?: unknown }).message;
  return typeof message === "string" && message.length > 0
    ? message
    : "The MCP server returned an error.";
}

export interface AcpMcpOverAcpBridgeOptions {
  readonly allocateConnectionId: Effect.Effect<string>;
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

interface ConnectionTransport {
  readonly notify: (message: {
    readonly connectionId: string;
    readonly method: string;
    readonly params?: unknown;
  }) => Effect.Effect<void, Error>;
}

export interface AcpMcpOverAcpBridge {
  readonly registerServer: (
    threadId: string,
    serverId: string,
    resolve: Effect.Effect<ServerBinding | undefined>,
    watchCredential?: (onInvalidated: () => void) => (() => void) | undefined,
  ) => Effect.Effect<void>;
  readonly connect: (
    request: AcpSchema.ConnectMcpRequest,
    transport?: ConnectionTransport,
  ) => Effect.Effect<AcpSchema.ConnectMcpResponse, AcpMcpOverAcpError>;
  readonly message: (
    request: AcpSchema.MessageMcpRequest,
  ) => Effect.Effect<AcpSchema.MessageMcpResponse, AcpMcpOverAcpError>;
  readonly notification: (
    request: AcpSchema.MessageMcpNotification,
  ) => Effect.Effect<void, AcpMcpOverAcpError>;
  readonly disconnect: (
    request: AcpSchema.DisconnectMcpRequest,
  ) => Effect.Effect<AcpSchema.DisconnectMcpResponse, AcpMcpOverAcpError>;
  /** Fails every call in flight, so Stop releases their HTTP responses. */
  readonly stopCalls: Effect.Effect<void>;
  readonly dispose: Effect.Effect<void>;
}

export const makeAcpMcpOverAcpBridge = Effect.fn("AcpMcpOverAcpBridge.make")(function* (
  options: AcpMcpOverAcpBridgeOptions,
): Effect.fn.Return<AcpMcpOverAcpBridge> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const connections = new Map<string, Connection>();
  const servers = new Map<
    string,
    { readonly resolve: Effect.Effect<ServerBinding | undefined>; readonly remove: () => void }
  >();
  const serverIdsByThread = new Map<string, string>();
  let disposed = false;
  let callsStopped = yield* Deferred.make<void>();

  const connectionFor = (connectionId: string): Effect.Effect<Connection, AcpMcpOverAcpError> =>
    Effect.suspend(() => {
      const connection = connections.get(connectionId);
      return connection === undefined
        ? Effect.fail(
            new AcpMcpOverAcpError({
              message: `Unknown MCP-over-ACP connection "${connectionId}".`,
            }),
          )
        : Effect.succeed(connection);
    });

  // Only initialization needs ordering; negotiated calls may wait independently.
  const untilNegotiated = <A, E>(connection: Connection, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() =>
      connection.protocolVersion === null ? connection.mutex.withPermits(1)(effect) : effect,
    );

  const sendNow = (
    connectionId: string,
    connection: Connection,
    message: OutgoingMessage,
  ): Effect.Effect<JsonRpcEnvelope | undefined, AcpMcpOverAcpError> =>
    untilNegotiated(
      connection,
      Effect.gen(function* () {
        const body = JSON.stringify(message);
        if (Buffer.byteLength(body) > MAX_MESSAGE_BYTES) {
          return yield* new AcpMcpOverAcpError({ message: "MCP-over-ACP message exceeds 8 MiB." });
        }
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(connection.server.endpoint, {
              method: "POST",
              signal,
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: connection.server.authorization,
                ...(connection.server.toolExposure === undefined
                  ? {}
                  : { [MCP_TOOL_EXPOSURE_HEADER]: connection.server.toolExposure }),
                ...(connection.sessionId === null
                  ? {}
                  : { "mcp-session-id": connection.sessionId }),
                ...(connection.protocolVersion === null
                  ? {}
                  : { "mcp-protocol-version": connection.protocolVersion }),
              },
              body,
            }),
          catch: bridgeError,
        });
        connection.sessionId = response.headers.get("mcp-session-id") ?? connection.sessionId;
        if (!response.ok) {
          yield* discardResponseBody(response);
          return yield* new AcpMcpOverAcpError({
            message: `Hobotnica MCP endpoint responded with HTTP ${response.status}.`,
          });
        }
        const envelopes = responsePayloads(response, bridgeError).pipe(
          Stream.flatMap((payload) =>
            Stream.fromIterable(Array.isArray(payload) ? payload : [payload]),
          ),
          Stream.filterMapEffect((payload) => {
            const envelope = asEnvelope(payload);
            if (envelope === null) return Effect.succeed(Result.fail(undefined));
            if (envelope.id === undefined && typeof envelope.method === "string") {
              return (
                connection.transport?.notify({
                  connectionId,
                  method: envelope.method,
                  ...(envelope.params === undefined ? {} : { params: envelope.params }),
                }) ?? Effect.void
              ).pipe(Effect.as(Result.fail(undefined)));
            }
            if (
              message.id === undefined ||
              envelope.id !== message.id ||
              envelope.method !== undefined
            ) {
              return Effect.succeed(Result.fail(undefined));
            }
            connection.protocolVersion = protocolVersionOf(envelope) ?? connection.protocolVersion;
            return Effect.succeed(Result.succeed(envelope));
          }),
        );
        return Option.getOrUndefined(yield* Stream.runHead(envelopes));
      }).pipe(Effect.mapError(bridgeError)),
    );

  const send = (
    connectionId: string,
    connection: Connection,
    message: OutgoingMessage,
  ): Effect.Effect<JsonRpcEnvelope | undefined, AcpMcpOverAcpError> =>
    Effect.suspend(() =>
      Effect.raceFirst(
        sendNow(connectionId, connection, message),
        Effect.raceFirst(Deferred.await(connection.closed), Deferred.await(callsStopped)).pipe(
          Effect.andThen(
            Effect.fail(new AcpMcpOverAcpError({ message: "The MCP call was stopped." })),
          ),
        ),
      ),
    );

  const disconnect = Effect.fn("mcpOverAcpBridge.disconnect")(function* (
    request: AcpSchema.DisconnectMcpRequest,
  ): Effect.fn.Return<AcpSchema.DisconnectMcpResponse, AcpMcpOverAcpError> {
    const connection = yield* connectionFor(request.connectionId);
    connections.delete(request.connectionId);
    yield* Deferred.succeed(connection.closed, undefined);
    const sessionId = connection.sessionId;
    if (sessionId !== null) {
      yield* Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(connection.server.endpoint, {
              method: "DELETE",
              signal,
              headers: {
                authorization: connection.server.authorization,
                "mcp-session-id": sessionId,
                ...(connection.protocolVersion === null
                  ? {}
                  : { "mcp-protocol-version": connection.protocolVersion }),
              },
            }),
          catch: bridgeError,
        });
        yield* discardResponseBody(response);
        if (!response.ok && response.status !== 404 && response.status !== 401) {
          return yield* new AcpMcpOverAcpError({
            message: `Hobotnica MCP endpoint rejected disconnect with HTTP ${response.status}.`,
          });
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: DISCONNECT_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new AcpMcpOverAcpError({
                message: "Hobotnica MCP endpoint did not answer disconnect.",
              }),
            ),
        }),
        // Restore a session that failed to close, so a retry or dispose can close it.
        Effect.onError(() => Effect.sync(() => connections.set(request.connectionId, connection))),
      );
    }
    return {};
  });

  return {
    registerServer: (threadId, serverId, resolve, watchCredential) =>
      Effect.sync(() => {
        const previous = serverIdsByThread.get(threadId);
        if (disposed || servers.has(serverId)) return;
        const remove = () => {
          unwatch?.();
          servers.delete(serverId);
          serverIdsByThread.delete(threadId);
        };
        const unwatch = watchCredential?.(remove);
        if (watchCredential !== undefined && unwatch === undefined) return;
        if (previous !== undefined) servers.get(previous)?.remove();
        serverIdsByThread.set(threadId, serverId);
        servers.set(serverId, { resolve, remove });
      }),
    connect: Effect.fn("mcpOverAcpBridge.connect")(function* (request, transport) {
      const registration = servers.get(request.serverId);
      const server = yield* registration?.resolve ?? Effect.undefined;
      const connectionId = yield* options.allocateConnectionId;
      if (server === undefined || servers.get(request.serverId) !== registration) {
        return yield* new AcpMcpOverAcpError({
          message: `Unknown ACP MCP server "${request.serverId}".`,
        });
      }
      if (connections.size >= MAX_CONNECTIONS) {
        return yield* new AcpMcpOverAcpError({ message: "Too many MCP-over-ACP connections." });
      }
      connections.set(connectionId, {
        server,
        mutex: Semaphore.makeUnsafe(1),
        closed: Deferred.makeUnsafe(),
        transport,
        sessionId: null,
        protocolVersion: null,
        nextRequestId: 0,
      });
      return { connectionId };
    }),
    message: Effect.fn("mcpOverAcpBridge.message")(function* (request) {
      const connection = yield* connectionFor(request.connectionId);
      const id = ++connection.nextRequestId;
      const envelope = yield* send(request.connectionId, connection, {
        jsonrpc: "2.0",
        id,
        method: request.method,
        ...(request.params == null ? {} : { params: request.params }),
      });
      if (envelope === undefined) {
        return yield* new AcpMcpOverAcpError({
          message: "MCP server did not return a matching response.",
        });
      }
      if (envelope.error !== undefined) {
        return yield* new AcpMcpOverAcpError({ message: errorMessage(envelope.error) });
      }
      return (envelope.result ?? null) as AcpSchema.MessageMcpResponse;
    }),
    notification: Effect.fn("mcpOverAcpBridge.notification")(function* (request) {
      const connection = yield* connectionFor(request.connectionId);
      yield* send(request.connectionId, connection, {
        jsonrpc: "2.0",
        method: request.method,
        ...(request.params == null ? {} : { params: request.params }),
      });
    }),
    disconnect,
    stopCalls: Effect.suspend(() => {
      const stopped = callsStopped;
      callsStopped = Deferred.makeUnsafe();
      return Deferred.succeed(stopped, undefined);
    }).pipe(Effect.asVoid),
    dispose: Effect.suspend(() => {
      disposed = true;
      for (const server of servers.values()) server.remove();
      return Effect.forEach(
        [...connections.keys()],
        (connectionId) => disconnect({ connectionId }).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
    }),
  };
});

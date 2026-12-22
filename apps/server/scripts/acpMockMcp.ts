// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off globalFetchInEffect:off -- standalone mock drives the MCP server over a raw child stdio pipe and fetch with plain JSON
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { AcpAgent } from "effect-acp/testing/agent";
import { AcpRequestError } from "effect-acp/errors";
import * as AcpSchema from "effect-acp/schema";
import { discardResponseBody, responsePayloads } from "@hobotnica/shared/mcpResponsePayloads";

const schemaOfTools = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.Json })),
});
const envelopeSchema = Schema.Struct({
  id: Schema.optional(Schema.Number),
  method: Schema.optional(Schema.String),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
});
const httpServer = Schema.Struct({
  type: Schema.Literal("http"),
  url: Schema.String,
  headers: Schema.optional(Schema.Array(AcpSchema.HttpHeader)),
});
const nativeServer = Schema.Struct({ type: Schema.Literal("acp"), serverId: Schema.String });
const decodeCommand = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.Literals(["registry", "call", "disconnect"]),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    }),
  ),
);
const decodeEnvelope = Schema.decodeUnknownSync(envelopeSchema);
const decodeTools = Schema.decodeUnknownSync(schemaOfTools);
const isStdio = Schema.is(AcpSchema.McpServerStdio);
const isHttp = Schema.is(httpServer);
const isNative = Schema.is(nativeServer);
const fetchImplementation = fetch;
const error = (cause: unknown) => AcpRequestError.internalError(String(cause));

type Params = NonNullable<AcpSchema.MessageMcpRequest["params"]>;
type Call = (method: string, params?: Params) => Effect.Effect<unknown, AcpRequestError>;

export const makeMockMcp = Effect.fn("acpMockMcp.make")(function* (
  agent: AcpAgent["Service"],
  ignoreListChanged: boolean,
) {
  const agentScope = yield* Effect.scope;
  const nativeListeners = new Map<string, (method: string) => Effect.Effect<void>>();
  const sessions = new Map<string, { scope: Scope.Closeable; request: Call }>();
  yield* agent.handleExtNotification("mcp/message", AcpSchema.MessageMcpNotification, (message) =>
    Effect.suspend(
      () => nativeListeners.get(message.connectionId)?.(message.method) ?? Effect.void,
    ),
  );

  const open = Effect.fn("acpMockMcp.open")(function* (server: AcpSchema.McpServer) {
    const scope = yield* Effect.scope;
    let serial = 0;
    let listChanged = 0;
    let reload: Fiber.Fiber<void, AcpRequestError> | undefined;
    let tools: typeof schemaOfTools.Type.tools = [];
    const notify = Effect.fn("acpMockMcp.notify")(function* (method: string) {
      if (method !== "notifications/tools/list_changed") return;
      listChanged++;
      if (!ignoreListChanged) reload = yield* refresh().pipe(Effect.forkIn(scope));
    });

    let call: Call;
    if (isNative(server)) {
      const { connectionId } = yield* agent.client
        .connectMcp({ serverId: server.serverId })
        .pipe(Effect.mapError(error));
      nativeListeners.set(connectionId, notify);
      yield* Effect.addFinalizer(() => {
        nativeListeners.delete(connectionId);
        return agent.client.disconnectMcp({ connectionId }).pipe(Effect.ignore);
      });
      call = (method, params) =>
        (method === "notifications/initialized"
          ? agent.client.notifyMcp({ connectionId, method })
          : agent.client.messageMcp({ connectionId, method, ...(params ? { params } : {}) })
        ).pipe(Effect.mapError(error));
    } else if (isHttp(server)) {
      const headers = new Headers(server.headers?.map(({ name, value }) => [name, value]));
      headers.set("accept", "application/json, text/event-stream");
      headers.set("content-type", "application/json");
      yield* Effect.addFinalizer(() =>
        Effect.tryPromise({
          try: (signal) => fetchImplementation(server.url, { method: "DELETE", headers, signal }),
          catch: error,
        }).pipe(
          Effect.flatMap(discardResponseBody),
          Effect.ignore,
          Effect.timeoutOption("5 seconds"),
          Effect.interruptible,
        ),
      );
      call = Effect.fn("acpMockMcp.http")(function* (method, params) {
        const id = method === "notifications/initialized" ? undefined : ++serial;
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(server.url, {
              method: "POST",
              headers,
              body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
              signal,
            }),
          catch: error,
        });
        if (!response.ok) {
          yield* discardResponseBody(response);
          return yield* error(`HTTP ${response.status}`);
        }
        const sessionId = response.headers.get("mcp-session-id");
        if (sessionId !== null) headers.set("mcp-session-id", sessionId);
        if (id === undefined) return;
        const matched = yield* responsePayloads(response, error).pipe(
          Stream.map((payload) => decodeEnvelope(payload)),
          Stream.tap((entry) => (entry.method === undefined ? Effect.void : notify(entry.method))),
          Stream.filter((entry) => entry.id === id),
          Stream.runHead,
        );
        const reply = Option.getOrThrow(matched);
        if (reply.error !== undefined) return yield* error(reply.error);
        return reply.result;
      });
    } else if (isStdio(server)) {
      const child = yield* Effect.sync(() =>
        NodeChildProcess.spawn(server.command, [...(server.args ?? [])], {
          env: {
            ...process.env,
            ...Object.fromEntries(server.env?.map(({ name, value }) => [name, value]) ?? []),
          },
          stdio: ["pipe", "pipe", "inherit"],
        }),
      );
      const replies = new Map<number, Deferred.Deferred<unknown, AcpRequestError>>();
      const closed = yield* Deferred.make<void>();
      child.once("error", () => Deferred.doneUnsafe(closed, Effect.void));
      child.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => child.stdin.end()).pipe(
          Effect.andThen(Deferred.await(closed)),
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.sync(() => child.kill()),
          }),
          Effect.interruptible,
        ),
      );
      const lines = NodeReadline.createInterface({ input: child.stdout });
      yield* Stream.fromAsyncIterable(lines, error).pipe(
        Stream.map((line) => decodeEnvelope(JSON.parse(line))),
        Stream.runForEach((entry) => {
          if (entry.method !== undefined) return notify(entry.method);
          const reply = entry.id === undefined ? undefined : replies.get(entry.id);
          if (reply === undefined) return Effect.void;
          return entry.error === undefined
            ? Deferred.succeed(reply, entry.result)
            : Deferred.fail(reply, error(entry.error));
        }),
        Effect.ignore,
        Effect.forkIn(scope),
      );
      call = Effect.fn("acpMockMcp.stdio")(function* (method, params) {
        const id = method === "notifications/initialized" ? undefined : ++serial;
        if (id === undefined) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
          return;
        }
        const reply = yield* Deferred.make<unknown, AcpRequestError>();
        replies.set(id, reply);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        return yield* Effect.raceFirst(
          Deferred.await(reply),
          Deferred.await(closed).pipe(Effect.andThen(Effect.fail(error("stdio closed")))),
        ).pipe(Effect.ensuring(Effect.sync(() => replies.delete(id))));
      });
    } else {
      return yield* error("Unsupported mock MCP descriptor");
    }

    function refresh() {
      return call("tools/list").pipe(
        Effect.map((body) => {
          tools = decodeTools(body).tools;
        }),
      );
    }

    yield* call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "acp-mock-agent", version: "1" },
    });
    yield* call("notifications/initialized");
    yield* refresh();

    return ((method, params) =>
      Effect.gen(function* () {
        if (reload !== undefined) yield* Fiber.join(reload);
        if (method === "registry") return { tools, listChanged };
        const name = params?.name;
        if (typeof name !== "string" || !tools.some((tool) => tool.name === name)) {
          return yield* AcpRequestError.invalidParams(
            `Tool ${String(name)} is absent from the model registry`,
          );
        }
        const result = yield* call("tools/call", params);
        if (reload !== undefined) yield* Fiber.join(reload);
        return result;
      })) satisfies Call;
  });

  const close = Effect.fn("acpMockMcp.close")(function* (sessionId: string) {
    const session = sessions.get(sessionId);
    if (session === undefined) return;
    sessions.delete(sessionId);
    yield* Scope.close(session.scope, Exit.void);
  });

  const request = Effect.fn("acpMockMcp.request")(function* (sessionId: string, text: string) {
    const { method, params } = yield* decodeCommand(text).pipe(Effect.mapError(error));
    if (method === "disconnect") {
      yield* close(sessionId);
      return {};
    }
    const session = sessions.get(sessionId);
    if (session === undefined) return yield* error("Mock MCP session is disconnected");
    return yield* session
      .request(method, params)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)), Effect.mapError(error));
  });

  const setup = Effect.fn("acpMockMcp.setup")(function* (
    sessionId: string,
    descriptors: ReadonlyArray<AcpSchema.McpServer> | undefined,
  ) {
    yield* close(sessionId);
    const descriptor = descriptors?.find((entry) => entry.name === "hobotnica");
    if (descriptor === undefined) return;
    const scope = yield* Scope.fork(agentScope);
    const request = yield* open(descriptor).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    sessions.set(sessionId, { scope, request });
  });
  return { request, setup, close };
});

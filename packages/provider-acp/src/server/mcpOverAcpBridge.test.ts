import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@hobotnica/contracts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeAcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";

const makeTestBridge = (options: Parameters<typeof makeAcpMcpOverAcpBridge>[0]) =>
  makeAcpMcpOverAcpBridge(options).pipe(
    Effect.tap((bridge) =>
      bridge.registerServer(
        "thread",
        "hobotnica",
        Effect.succeed({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
        }),
      ),
    ),
  );

describe("AcpMcpOverAcpBridge", () => {
  it.effect("releases rotated and torn down thread registrations while keeping a sibling", () =>
    Effect.gen(function* () {
      const credentials = yield* McpProviderSessions.McpProviderSessions;
      let connectionCount = 0;
      const resolved: string[] = [];
      const bridge = yield* makeAcpMcpOverAcpBridge({
        allocateConnectionId: Effect.sync(() => String(++connectionCount)),
        fetchImplementation: async (_url, request) => {
          const { id } = JSON.parse(String(request?.body)) as { id: number };
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { authorization: new Headers(request?.headers).get("authorization") },
          });
        },
      });
      const parent = ThreadId.make("parent");
      const sibling = ThreadId.make("fork");
      const register = Effect.fnUntraced(function* (threadId: ThreadId, credentialId: string) {
        const serverId = `hobotnica:${credentialId}`;
        const endpoint = "http://127.0.0.1:1/mcp";
        const authorization = `Bearer ${credentialId}`;
        yield* credentials.set({
          threadId,
          providerSessionId: credentialId,
          environmentId: EnvironmentId.make("test"),
          providerInstanceId: ProviderInstanceId.make("acp"),
          endpoint,
          authorizationHeader: authorization,
          browserToolsAvailable: false,
        });
        yield* bridge.registerServer(
          threadId,
          serverId,
          Effect.sync(() => {
            resolved.push(serverId);
            return { endpoint, authorization };
          }),
          (invalidate) => credentials.watchCredential(threadId, credentialId, invalidate),
        );
        return serverId;
      });
      const call = (serverId: string) =>
        bridge
          .connect({ serverId })
          .pipe(
            Effect.flatMap(({ connectionId }) =>
              bridge
                .message({ connectionId, method: "tools/list" })
                .pipe(Effect.ensuring(bridge.disconnect({ connectionId }).pipe(Effect.orDie))),
            ),
          );
      const fork = yield* register(sibling, "fork");
      let obsolete = yield* register(parent, "first");
      for (const credential of ["second", "third", "fourth"]) {
        const active = yield* register(parent, credential);
        expect((yield* bridge.connect({ serverId: obsolete }).pipe(Effect.flip)).message).toContain(
          "Unknown ACP MCP server",
        );
        expect(resolved).not.toContain(obsolete);
        expect(yield* call(active)).toEqual({ authorization: `Bearer ${credential}` });
        expect(yield* call(fork)).toEqual({ authorization: "Bearer fork" });
        resolved.length = 0;
        obsolete = active;
      }
      yield* credentials.clear(parent);
      expect((yield* bridge.connect({ serverId: obsolete }).pipe(Effect.flip)).message).toContain(
        "Unknown ACP MCP server",
      );
      expect(resolved).not.toContain(obsolete);
      expect(yield* call(fork)).toEqual({ authorization: "Bearer fork" });
      yield* bridge.dispose;
      expect((yield* bridge.connect({ serverId: fork }).pipe(Effect.flip)).message).toContain(
        "Unknown ACP MCP server",
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("sends the exposure mode its server was registered with", () =>
    Effect.gen(function* () {
      const bridge = yield* makeAcpMcpOverAcpBridge({
        allocateConnectionId: Effect.succeed("connection"),
        fetchImplementation: async (_url, request) => {
          const { id } = JSON.parse(String(request?.body)) as { id: number };
          const exposure = new Headers(request?.headers).get(MCP_TOOL_EXPOSURE_HEADER);
          return Response.json({ jsonrpc: "2.0", id, result: { exposure } });
        },
      });
      const server = { endpoint: "http://127.0.0.1:1/mcp", authorization: "Bearer bridge-test" };
      for (const [serverId, binding, exposure] of [
        ["eager", server, null],
        ["proxying", { ...server, toolExposure: "deferred-proxy" }, "deferred-proxy"],
      ] as const) {
        yield* bridge.registerServer("thread", serverId, Effect.succeed(binding));
        const { connectionId } = yield* bridge.connect({ serverId });
        expect(yield* bridge.message({ connectionId, method: "tools/list" })).toEqual({ exposure });
        yield* bridge.disconnect({ connectionId });
      }
      yield* bridge.dispose;
    }),
  );

  it.effect("forwards authenticated MCP requests and closes the negotiated session", () =>
    Effect.gen(function* () {
      const initializeStarted = Promise.withResolvers<void>();
      const initializeResponse = Promise.withResolvers<void>();
      const listQueued = Promise.withResolvers<void>();
      const deleteStarted = Promise.withResolvers<void>();
      const deleteResponse = Promise.withResolvers<void>();
      const requests: Array<{
        readonly method: string;
        readonly headers: Headers;
        readonly body: unknown;
      }> = [];
      let deletes = 0;
      const bridge = yield* makeTestBridge({
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: async (_url, init) => {
          const method = init?.method ?? "GET";
          const headers = new Headers(init?.headers);
          const body = init?.body === undefined ? null : JSON.parse(String(init.body));
          requests.push({ method, headers, body });
          if (method === "DELETE") {
            if (++deletes > 1) return new Response(null, { status: 204 });
            deleteStarted.resolve();
            await deleteResponse.promise;
            return new Response(null, { status: 503 });
          }
          if (body === null || typeof body !== "object") return new Response(null, { status: 202 });
          const request = body as { readonly id?: unknown; readonly method?: unknown };
          if (request.method === "initialize") {
            initializeStarted.resolve();
            await initializeResponse.promise;
          }
          if (request.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result:
                request.method === "initialize"
                  ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: {} }
                  : { tools: [] },
            }),
            {
              headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
            },
          );
        },
      });

      const connected = yield* bridge.connect({ serverId: "hobotnica" });
      expect(connected).toEqual({ connectionId: "connection-1" });
      const initialize = yield* bridge
        .message({ connectionId: connected.connectionId, method: "initialize" })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => initializeStarted.promise);
      const list = yield* Effect.gen(function* () {
        listQueued.resolve();
        return yield* bridge.message({
          connectionId: connected.connectionId,
          method: "tools/list",
        });
      }).pipe(Effect.forkChild);
      yield* Effect.promise(() => listQueued.promise);
      initializeResponse.resolve();
      expect(yield* Fiber.join(initialize)).toMatchObject({ protocolVersion: "2025-06-18" });
      expect(yield* Fiber.join(list)).toEqual({ tools: [] });
      yield* bridge.notification({
        connectionId: connected.connectionId,
        method: "notifications/initialized",
      });
      // Calls during a close are refused; a rejected close restores the connection for a retry.
      const rejected = yield* bridge
        .disconnect({ connectionId: connected.connectionId })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => deleteStarted.promise);
      const closing = yield* bridge
        .message({ connectionId: connected.connectionId, method: "tools/list" })
        .pipe(Effect.flip);
      expect(closing.message).toContain("Unknown MCP-over-ACP connection");
      deleteResponse.resolve();
      expect((yield* Fiber.join(rejected)).message).toContain("HTTP 503");
      yield* bridge.disconnect({ connectionId: connected.connectionId });
      expect(deletes).toBe(2);

      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
      expect(requests.at(-1)?.method).toBe("DELETE");
      expect(requests.at(-1)?.headers.get("mcp-session-id")).toBe("session-42");
    }),
  );

  it.effect("aborts an in-flight HTTP request when the ACP call is interrupted", () =>
    Effect.gen(function* () {
      const started = Promise.withResolvers<AbortSignal>();
      const bridge = yield* makeTestBridge({
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: (_url, init) => {
          if (!init?.signal) throw new Error("Missing cancellation signal");
          started.resolve(init.signal);
          return new Promise<Response>(() => {});
        },
      });
      const connected = yield* bridge.connect({ serverId: "hobotnica" });
      const request = yield* bridge
        .message({ connectionId: connected.connectionId, method: "tools/list" })
        .pipe(Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(request);
      expect(signal.aborted).toBe(true);
    }),
  );

  it.effect("answers a call while a long call on the same connection is pending", () =>
    Effect.gen(function* () {
      const waitStarted = Promise.withResolvers<void>();
      const waitResponse = Promise.withResolvers<Response>();
      const reply = (id: unknown, result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
          headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
        });
      const bridge = yield* makeTestBridge({
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: (_url, init) => {
          const request = JSON.parse(String(init?.body)) as {
            readonly id?: unknown;
            readonly method?: unknown;
          };
          if (request.method === "initialize") {
            return Promise.resolve(reply(request.id, { protocolVersion: "2025-06-18" }));
          }
          if (request.method === "tools/call") {
            waitStarted.resolve();
            return waitResponse.promise;
          }
          return Promise.resolve(reply(request.id, { tools: [] }));
        },
      });
      const { connectionId } = yield* bridge.connect({ serverId: "hobotnica" });
      yield* bridge.message({ connectionId, method: "initialize" });

      const wait = yield* bridge
        .message({ connectionId, method: "tools/call", params: { name: "hobotnica_thread_wait" } })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => waitStarted.promise);
      expect(yield* bridge.message({ connectionId, method: "tools/list" })).toEqual({ tools: [] });

      waitResponse.resolve(reply(2, { content: [] }));
      expect(yield* Fiber.join(wait)).toEqual({ content: [] });
    }),
  );

  it.effect("relays notifications on the originating connection and closes active readers", () =>
    Effect.gen(function* () {
      const notified = yield* Deferred.make<void>();
      const pendingOpened = yield* Deferred.make<void>();
      const pendingCancelled = yield* Deferred.make<void>();
      const notifications: Array<{ method: string; connectionId: string }> = [];
      let connectionCount = 0;
      let searchResponse: ReadableStreamDefaultController<Uint8Array> | undefined;
      const encoder = new TextEncoder();
      const bridge = yield* makeTestBridge({
        allocateConnectionId: Effect.sync(() => `connection-${++connectionCount}`),
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
          if (method === "initialize") {
            return Response.json(
              { id, result: { protocolVersion: "2025-06-18" } },
              {
                headers: { "mcp-session-id": `http-session-${connectionCount}` },
              },
            );
          }
          if (method === "tools/list") return Response.json({ id, result: { tools: [] } });
          const body = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                if (method === "tools/call") {
                  searchResponse = controller;
                  controller.enqueue(
                    encoder.encode(
                      'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
                    ),
                  );
                }
              },
              pull() {
                if (method === "ping") Deferred.doneUnsafe(pendingOpened, Effect.void);
              },
              cancel() {
                if (method === "ping") Deferred.doneUnsafe(pendingCancelled, Effect.void);
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
      });
      const transport = {
        notify: (message: { method: string; connectionId: string }) =>
          Effect.sync(() => {
            notifications.push(message);
            Deferred.doneUnsafe(notified, Effect.void);
          }),
      };
      const first = yield* bridge.connect({ serverId: "hobotnica" }, transport);
      yield* bridge.message({ ...first, method: "initialize" });
      const second = yield* bridge.connect({ serverId: "hobotnica" }, transport);
      yield* bridge.message({ ...second, method: "initialize" });

      const search = yield* bridge
        .message({ ...first, method: "tools/call" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(notified);
      expect(notifications).toEqual([{ ...first, method: "notifications/tools/list_changed" }]);
      expect(yield* bridge.message({ ...first, method: "tools/list" })).toEqual({ tools: [] });
      searchResponse?.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":2,"result":{}}\n\n'));
      expect(yield* Fiber.join(search)).toEqual({});

      const pending = yield* bridge
        .message({ ...second, method: "ping" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(pendingOpened);
      yield* bridge.disconnect(second);
      yield* Deferred.await(pendingCancelled);
      expect((yield* Fiber.join(pending)).message).toContain("stopped");
      yield* bridge.disconnect(first);
    }),
  );

  it.effect("closes all MCP sessions within one disconnect timeout during runtime cleanup", () =>
    Effect.gen(function* () {
      const deleteStarted = Promise.withResolvers<void>();
      const deleteResponse = Promise.withResolvers<Response>();
      const deleteSignals: AbortSignal[] = [];
      let nextConnectionId = 0;
      const bridge = yield* makeTestBridge({
        allocateConnectionId: Effect.sync(() => `connection-${++nextConnectionId}`),
        fetchImplementation: (_url, init) => {
          if (init?.method === "DELETE") {
            if (!init.signal) throw new Error("Missing cancellation signal");
            deleteSignals.push(init.signal);
            deleteStarted.resolve();
            return deleteResponse.promise;
          }
          const request = JSON.parse(String(init?.body)) as { readonly id: number };
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: { protocolVersion: "2025-06-18" },
              }),
              {
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": `session-${nextConnectionId}`,
                },
              },
            ),
          );
        },
      });
      for (let index = 0; index < 16; index++) {
        const { connectionId } = yield* bridge.connect({ serverId: "hobotnica" });
        yield* bridge.message({ connectionId, method: "initialize" });
      }
      const scope = yield* Scope.make();
      yield* Scope.addFinalizer(scope, bridge.dispose);
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Effect.promise(() => deleteStarted.promise);
        yield* TestClock.adjust("5 seconds");
        expect(closing.pollUnsafe(), "All sessions must close within one timeout").toBeDefined();
        expect(deleteSignals).toHaveLength(16);
        expect(deleteSignals.every((signal) => signal.aborted)).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            deleteResponse.resolve(new Response(null, { status: 204 }));
            yield* Fiber.join(closing);
          }),
        ),
      );
    }),
  );

  it.effect("rejects unknown servers, connections, and oversized messages", () =>
    Effect.gen(function* () {
      const bridge = yield* makeTestBridge({
        allocateConnectionId: Effect.succeed("connection-1"),
        fetchImplementation: () => Promise.resolve(new Response(null, { status: 202 })),
      });

      expect(yield* bridge.connect({ serverId: "other" }).pipe(Effect.flip)).toMatchObject({
        _tag: "AcpMcpOverAcpError",
      });
      expect(
        yield* bridge.message({ connectionId: "missing", method: "tools/list" }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "AcpMcpOverAcpError" });

      const connected = yield* bridge.connect({ serverId: "hobotnica" });
      const failure = yield* bridge
        .message({
          connectionId: connected.connectionId,
          method: "tools/call",
          params: { payload: "x".repeat(8 * 1024 * 1024) },
        })
        .pipe(Effect.flip);
      expect(failure.message).toContain("exceeds 8 MiB");
    }),
  );
});

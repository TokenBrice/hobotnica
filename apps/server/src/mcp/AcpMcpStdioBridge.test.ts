import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import type * as Undici from "undici";
import { vi } from "vite-plus/test";

import { mcpToolSession, runAcpMcpCliFastPath, runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";

const agents = vi.hoisted(() => [] as Array<{ options: unknown; agent: Undici.Agent }>);
vi.mock("undici", async (importOriginal) => {
  const undici = await importOriginal<typeof Undici>();
  return {
    ...undici,
    Agent: class extends undici.Agent {
      constructor(options: Undici.Agent.Options) {
        super(options);
        agents.push({ options, agent: this });
      }
    },
  };
});

const listen = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server>((resume) => {
    const server = NodeHttp.createServer((request, response) => {
      if (request.method === "DELETE") return void response.writeHead(204).end();
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { id, method } = JSON.parse(body) as { id?: unknown; method: string };
        if (id === undefined) return void response.writeHead(202).end();
        response.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "session-42",
        });
        const result = method === "initialize" ? { protocolVersion: "2025-06-18" } : { ok: true };
        response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
      server.closeAllConnections();
    }),
);

function makeHarness(
  responder: (request: Request) => Promise<Response> | Response,
  input = new NodeStream.PassThrough(),
) {
  const written: Array<string> = [];
  const requests: Array<{ readonly headers: Headers; readonly body: string }> = [];
  const bridge = runAcpMcpStdioBridge({
    endpoint: "http://127.0.0.1:1/mcp",
    authorization: "Bearer bridge-test",
    toolExposure: "deferred",
    input,
    output: {
      write: (chunk: string) => {
        written.push(chunk);
      },
    },
    fetchImplementation: async (_url, init) => {
      const request = new Request("http://127.0.0.1:1/mcp", init);
      requests.push({ headers: request.headers, body: String(init?.body ?? "") });
      return responder(request);
    },
  });
  return { input, written, requests, bridge };
}

function pendingFetch(started: Deferred.Deferred<AbortSignal | undefined>) {
  return (_url: string, init?: RequestInit): Promise<Response> => {
    Deferred.doneUnsafe(started, Effect.succeed(init?.signal ?? undefined));
    return new Promise(() => {});
  };
}

describe("AcpMcpStdioBridge", () => {
  it("prints structured results once in the terminal while retaining other content and errors", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      HOBOTNICA_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      HOBOTNICA_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const structuredContent = { taskId: "task-1", status: "failed" };
    const explanation = { type: "text", text: "The command failed." };
    const image = { type: "image", data: "image-data", mimeType: "image/png" };
    const result = {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }, explanation, image],
      isError: true,
    };
    using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : result,
        },
        { headers: { "mcp-session-id": "session-42" } },
      );
    });
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    await runAcpMcpCliFastPath("acp-mcp-call", ["task_status", '{"taskId":"task-1"}']);

    expect(output).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ ...result, content: [explanation, image] })}\n`,
    );
    expect(fetch).toHaveBeenLastCalledWith(
      "http://127.0.0.1:1/mcp",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("reads the arguments from stdin when given -", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      HOBOTNICA_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      HOBOTNICA_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const calls: Array<unknown> = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as {
        id?: string;
        method: string;
        params?: unknown;
      };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (message.method === "tools/call") calls.push(message.params);
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { content: [] },
      });
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        NodeStream.Readable.from(['{"task":"say \\"hi\\"",', '"mode":"async"}\r\n']) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-call", ["delegate_task", "-"]);

    expect(calls).toEqual([
      { name: "delegate_task", arguments: { task: 'say "hi"', mode: "async" } },
    ]);
  });

  it.effect("forwards requests and replays the session id and protocol version", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness((request) => {
        const body = JSON.parse(String(requests.at(-1)?.body ?? "{}")) as { id?: number };
        void request;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            result: body.id === 1 ? { protocolVersion: "2025-06-18" } : { ok: true },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
          },
        );
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(2);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 1 });
      expect(JSON.parse(written[1]!)).toMatchObject({ id: 2, result: { ok: true } });
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get(MCP_TOOL_EXPOSURE_HEADER)).toBe("deferred");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
    }),
  );

  it.effect("acknowledges notifications silently and synthesizes errors for failed requests", () =>
    Effect.gen(function* () {
      let call = 0;
      const { input, written, bridge } = makeHarness(() => {
        call += 1;
        return call === 1
          ? new Response(null, { status: 202 })
          : new Response("upstream broke", { status: 500 });
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)).toMatchObject({
        id: 3,
        error: { code: -32603 },
      });
    }),
  );

  it.effect("emits parse errors for malformed JSON-RPC input", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => new Response(null, { status: 202 }),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end("{not-json}\n");
      yield* Fiber.join(fiber);

      expect(requests).toHaveLength(0);
      expect(JSON.parse(written[0]!)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }),
  );

  it.effect("keeps U+2028 and U+2029 inside a message instead of splitting it", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => Response.json({ jsonrpc: "2.0", id: 4, result: { ok: true } }),
        // Object mode keeps the two writes as separate chunks instead of one buffered read.
        new NodeStream.PassThrough({ objectMode: true }),
      );
      const fiber = yield* Effect.forkChild(bridge);
      // JSON.stringify leaves both separators unescaped, as MCP stdio clients send them.
      const message = JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "a\u2028b\u2029c\u{1f30d}" } },
      });

      // Split inside the emoji's UTF-8 bytes and leave the last line unterminated, as stdin may.
      const bytes = Buffer.from(message);
      const split = bytes.indexOf(Buffer.from("\u{1f30d}")) + 2;
      input.write(bytes.subarray(0, split));
      input.end(bytes.subarray(split));
      yield* Fiber.join(fiber);

      expect(requests.map((request) => request.body)).toEqual([message]);
      expect(written.map((chunk) => JSON.parse(chunk))).toEqual([
        { jsonrpc: "2.0", id: 4, result: { ok: true } },
      ]);
    }),
  );

  it.effect("relists tools while the search SSE response is still open", () =>
    Effect.gen(function* () {
      const notificationWritten = yield* Deferred.make<void>();
      const listWritten = yield* Deferred.make<void>();
      let responseController: ReadableStreamDefaultController<Uint8Array> | undefined;
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              const message = JSON.parse(chunk) as { method?: string; id?: number };
              if (message.method === "notifications/tools/list_changed") {
                Deferred.doneUnsafe(notificationWritten, Effect.void);
              }
              if (message.id === 8) Deferred.doneUnsafe(listWritten, Effect.void);
            },
          },
          fetchImplementation: async (_url, init) => {
            const call = JSON.parse(String(init?.body)) as { method: string };
            if (call.method === "tools/list") {
              return Response.json({ jsonrpc: "2.0", id: 8, result: { tools: [] } });
            }
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  responseController = controller;
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
                    ),
                  );
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          },
        }),
      );

      input.write('{"jsonrpc":"2.0","id":7,"method":"tools/call"}\n');
      yield* Deferred.await(notificationWritten);
      input.write('{"jsonrpc":"2.0","id":8,"method":"tools/list"}\n');
      yield* Deferred.await(listWritten);
      expect(written.map((line) => JSON.parse(line).id)).toEqual([undefined, 8]);
      responseController?.enqueue(
        new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
      );
      responseController?.close();
      input.end();
      yield* Fiber.join(fiber);
      expect(written.map((line) => JSON.parse(line).id)).toEqual([undefined, 8, 7]);
    }),
  );

  it.effect("forwards client responses while an SSE request is still open", () =>
    Effect.gen(function* () {
      let responseController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let serverRequestWritten: (() => void) | undefined;
      const serverRequestReachedClient = new Promise<void>((resolve) => {
        serverRequestWritten = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              if (JSON.parse(chunk).id === "server-request-1") serverRequestWritten?.();
            },
          },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly id?: unknown;
              readonly method?: unknown;
              readonly result?: unknown;
            };
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    responseController = controller;
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"jsonrpc":"2.0","id":"server-request-1","method":"elicitation/create","params":{}}\n\n',
                      ),
                    );
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            expect(body).toMatchObject({ id: "server-request-1", result: { action: "accept" } });
            responseController?.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            responseController?.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => serverRequestReachedClient);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "server-request-1", result: { action: "accept" } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(written.map((line) => JSON.parse(line).id)).toEqual(["server-request-1", 7]);
    }),
  );

  it.effect("forwards cancellation while a tool SSE response is still open", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      const methods: Array<string> = [];
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => written.push(chunk) },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly method?: string;
            };
            methods.push(body.method ?? "");
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: resolveResponseController,
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            const controller = await responseControllerReady;
            controller.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            controller.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => responseControllerReady);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(methods).toEqual(["tools/call", "notifications/cancelled"]);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 7, result: {} });
    }),
  );

  it.effect("rejects a second initialize and deletes the original HTTP session", () =>
    Effect.gen(function* () {
      const deleted: string[] = [];
      let connections = 0;
      const { input, written, bridge } = makeHarness(async (request) => {
        if (request.method === "DELETE") {
          deleted.push(request.headers.get("mcp-session-id")!);
          return new Response(null, { status: 204 });
        }
        const { id } = (await request.json()) as { id: number };
        return Response.json(
          { jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } },
          { headers: { "mcp-session-id": `session-${++connections}` } },
        );
      });
      input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
      input.end('{"jsonrpc":"2.0","id":2,"method":"initialize"}\n');
      yield* bridge;
      expect(connections).toBe(1);
      expect(JSON.parse(written[1]!)).toMatchObject({ id: 2, error: { code: -32600 } });
      expect(deleted).toEqual(["session-1"]);
    }),
  );

  it.effect("reinitializes a stale HTTP session and retries the rejected request once", () =>
    Effect.gen(function* () {
      const replayed = yield* Deferred.make<void>();
      let connections = 0;
      const { input, written, requests, bridge } = makeHarness(async (request) => {
        const session = request.headers.get("mcp-session-id");
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        const { method, id } = (await request.json()) as { method: string; id?: number };
        if (method === "initialize") {
          expect(session).toBeNull();
          return Response.json(
            {
              jsonrpc: "2.0",
              id,
              result: { protocolVersion: "2025-06-18" },
            },
            { headers: { "mcp-session-id": `session-${++connections}` } },
          );
        }
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        if (session === "session-1") return new Response(null, { status: 404 });
        expect(session).toBe("session-2");
        Deferred.doneUnsafe(replayed, Effect.void);
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
      });

      const fiber = yield* Effect.forkChild(bridge);
      input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
      input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
      yield* Deferred.await(replayed);
      input.end();
      yield* Fiber.join(fiber);

      expect(connections).toBe(2);
      expect(requests.map(({ headers }) => headers.get("mcp-session-id"))).toEqual([
        null,
        "session-1",
        "session-1",
        null,
        "session-2",
        "session-2",
        "session-2",
      ]);
      expect(written.map((text) => JSON.parse(text).id)).toEqual([1, 2]);
    }),
  );

  it.effect("aborts the pending fetch when a tool call is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const fiber = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-code-acp-cli",
        fetchImplementation: pendingFetch(started),
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
        Effect.forkChild,
      );

      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("answers a server ping that arrives before the tool result on its SSE stream", () =>
    Effect.gen(function* () {
      const sent: Array<{ id?: unknown; method?: string; result?: unknown }> = [];
      const result = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        toolExposure: "deferred",
        clientName: "t3-code-acp-cli",
        fetchImplementation: async (_url, init) => {
          expect(new Headers(init?.headers).get(MCP_TOOL_EXPOSURE_HEADER)).toBe("deferred");
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as (typeof sent)[number];
          sent.push(message);
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-42" } },
            );
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          const ping = { jsonrpc: "2.0", id: "server-ping", method: "ping" };
          const reply = { jsonrpc: "2.0", id: message.id, result: { content: [] } };
          return new Response(
            `data: ${JSON.stringify(ping)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
      );

      expect(result).toEqual({ content: [] });
      expect(sent).toContainEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
    }),
  );

  it.effect("keeps the server's JSON-RPC error on a failed tool call", () =>
    Effect.gen(function* () {
      const rpcError = { code: -32602, message: "Tool 't3_feedback' not found" };
      const error = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-thread-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as { id?: unknown; method?: string };
          if (message.method === "initialize") {
            return Response.json({ jsonrpc: "2.0", id: message.id, result: {} });
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          return Response.json({ jsonrpc: "2.0", id: message.id, error: rpcError });
        },
      }).pipe(
        Effect.flatMap((session) => session.call("t3_feedback", {})),
        Effect.scoped,
        Effect.asVoid,
        Effect.flip,
      );

      expect(error.rpcError).toEqual(rpcError);
    }),
  );

  it.effect.each(["session", "stdio"] as const)(
    "puts no undici deadline on a %s call and closes its connections afterwards",
    (kind) =>
      Effect.gen(function* () {
        agents.length = 0;
        const server = yield* listen;
        const connection = {
          endpoint: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/mcp`,
          authorization: "Bearer bridge-test",
        };
        if (kind === "session") {
          const result = yield* mcpToolSession({ ...connection, clientName: "test" }).pipe(
            Effect.flatMap((session) => session.call("request_secret", {})),
            Effect.scoped,
          );
          expect(result).toEqual({ ok: true });
        } else {
          const written: Array<string> = [];
          const input = new NodeStream.PassThrough();
          input.end('{"jsonrpc":"2.0","id":1,"method":"tools/call"}\n');
          yield* runAcpMcpStdioBridge({
            ...connection,
            input,
            output: { write: (chunk) => written.push(chunk) },
          });
          expect(written.map((line) => JSON.parse(line))).toEqual([
            { jsonrpc: "2.0", id: 1, result: { ok: true } },
          ]);
        }
        expect(agents.map(({ options }) => options)).toEqual([
          { headersTimeout: 0, bodyTimeout: 0, allowH2: false },
        ]);
        expect(agents[0]!.agent.destroyed).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect("gives up ending a session the server never acknowledges", () =>
    Effect.gen(function* () {
      const ending = yield* Deferred.make<AbortSignal | undefined>();
      const fiber = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "test",
        fetchImplementation: async (url, init) => {
          if (init?.method === "DELETE") return pendingFetch(ending)(url, init);
          const message = JSON.parse(String(init?.body)) as { id?: unknown };
          return message.id === undefined
            ? new Response(null, { status: 202 })
            : Response.json(
                { jsonrpc: "2.0", id: message.id, result: {} },
                { headers: { "mcp-session-id": "session-42" } },
              );
        },
      }).pipe(
        Effect.flatMap((session) => session.call("task_status", {})),
        Effect.scoped,
        Effect.forkChild,
      );

      const signal = yield* Deferred.await(ending);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({});
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect.each(["session", "stdio"] as const)(
    "still ends the server session when an interrupted %s closes",
    (kind) =>
      Effect.gen(function* () {
        const calling = yield* Deferred.make<AbortSignal | undefined>();
        const ended: Array<{ session: string | null; aborted: boolean | undefined }> = [];
        const connection = {
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          fetchImplementation: async (url: string, init?: RequestInit) => {
            if (init?.method === "DELETE") {
              // A real fetch rejects at once on an aborted signal and sends nothing.
              ended.push({
                session: new Headers(init.headers).get("mcp-session-id"),
                aborted: init.signal?.aborted,
              });
              return new Response(null, { status: 204 });
            }
            const message = JSON.parse(String(init?.body)) as { id?: unknown; method: string };
            if (message.method === "tools/call") return pendingFetch(calling)(url, init);
            return message.id === undefined
              ? new Response(null, { status: 202 })
              : Response.json(
                  { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
                  { headers: { "mcp-session-id": "session-42" } },
                );
          },
        };
        const input = new NodeStream.PassThrough();
        const fiber = yield* (
          kind === "session"
            ? mcpToolSession({ ...connection, clientName: "test" }).pipe(
                Effect.flatMap((session) => session.call("task_status", {})),
                Effect.scoped,
                Effect.asVoid,
              )
            : runAcpMcpStdioBridge({ ...connection, input, output: { write: () => undefined } })
        ).pipe(Effect.forkChild);
        if (kind === "stdio") {
          input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
          input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call"}\n');
        }
        yield* Deferred.await(calling);
        yield* Fiber.interrupt(fiber);
        expect(ended).toEqual([{ session: "session-42", aborted: false }]);
      }),
  );

  it.effect("aborts the pending fetch when the stdio bridge is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const input = new NodeStream.PassThrough();
      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        input,
        output: { write: () => undefined },
        fetchImplementation: pendingFetch(started),
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect(
    "emits exactly one reply on SSE post-response error and synthesizes an error on premature EOF",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const makeSseResponse = (chunks: ReadonlyArray<string>, failAfterChunks?: Error) => {
          let index = 0;
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (index < chunks.length) {
                  controller.enqueue(encoder.encode(chunks[index]!));
                  index += 1;
                } else if (failAfterChunks) {
                  controller.error(failAfterChunks);
                } else {
                  controller.close();
                }
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        };

        const written: Array<Record<string, unknown>> = [];
        const input = new NodeStream.PassThrough();
        const fetchImplementation: typeof fetch = async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            readonly id?: number;
            readonly method?: string;
          };
          if (parsed.method === "after-reply-error") {
            return makeSseResponse(
              [`data: {"jsonrpc":"2.0","id":${parsed.id},"result":{"ok":true}}\n\n`],
              new Error("socket reset after reply"),
            );
          }
          if (parsed.method === "notify-then-eof") {
            return makeSseResponse([
              'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1}}\n\n',
            ]);
          }
          if (parsed.method === "empty-eof") {
            return makeSseResponse([]);
          }
          // Client reply to a server-initiated request returns empty 200 and must stay silent.
          return new Response(null, { status: 202 });
        };

        input.write('{"jsonrpc":"2.0","id":10,"method":"after-reply-error"}\n');
        input.write('{"jsonrpc":"2.0","id":11,"method":"notify-then-eof"}\n');
        input.write('{"jsonrpc":"2.0","id":12,"method":"empty-eof"}\n');
        input.write('{"jsonrpc":"2.0","id":99,"result":{"accepted":true}}\n');
        input.end();

        yield* runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (line) => {
              written.push(JSON.parse(line) as Record<string, unknown>);
            },
          },
          fetchImplementation,
        });

        // Request 10: success emitted once, post-response stream error suppressed.
        expect(written.filter((msg) => msg.id === 10)).toEqual([
          { jsonrpc: "2.0", id: 10, result: { ok: true } },
        ]);
        // Request 11: notification forwarded + 1 transport -32603 error.
        expect(written.some((msg) => msg.method === "notifications/progress")).toBe(true);
        expect(written.filter((msg) => msg.id === 11)).toEqual([
          {
            jsonrpc: "2.0",
            id: 11,
            error: {
              code: -32603,
              message: "Hobotnica MCP endpoint closed the response stream before replying.",
            },
          },
        ]);
        // Request 12: empty 200 SSE stream emits 1 transport -32603 error.
        expect(written.filter((msg) => msg.id === 12)).toHaveLength(1);
        expect(written.find((msg) => msg.id === 12)).toMatchObject({
          id: 12,
          error: { code: -32603 },
        });
        // Client reply id 99 emits zero error replies.
        expect(written.filter((msg) => msg.id === 99)).toEqual([]);
      }),
  );
});

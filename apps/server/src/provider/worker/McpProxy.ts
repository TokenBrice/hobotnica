import {
  DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
  MAX_SECRET_REQUEST_TIMEOUT_MS,
} from "@hobotnica/contracts";
import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
// @effect-diagnostics nodeBuiltinImport:off -- The worker keeps the loopback MCP transport open across server restarts.
import * as NodeHttp from "node:http";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Agent, fetch, Headers, type Response } from "undici";
import {
  hashWorkerInvocationId,
  workerCallOutcomeUnknown,
  workerInvocationHeader,
} from "../../mcp/WorkerToolCalls.ts";

const MAX_FRAME = 16 * 1024 * 1024;
const RETRY_ATTEMPTS = 30;
const NORMAL_DEADLINE_MS = 120_000;
const SECRET_REPLY_MARGIN_MS = 10_000;
const RetryStatus = new Set([404, 408, 409, 500, 502, 503, 504]);

class McpProxyError extends Schema.TaggedError<McpProxyError>()("McpProxyError", {
  operation: Schema.Literals(["listen", "upstream"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Provider worker MCP proxy failed during ${this.operation}.`;
  }
}

type Target = {
  readonly endpoint: string;
  readonly sessions: Map<string, { initialize: string; upstreamSession: string }>;
};
type Frame = { readonly method?: unknown; readonly id?: unknown; readonly params?: unknown };
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function readRequest(request: NodeHttp.IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    bytes += chunk.byteLength;
    if (bytes > MAX_FRAME) throw new Error("MCP frame too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

async function readResponse(response: Response) {
  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > MAX_FRAME) throw new Error("MCP response too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export const makeWorkerMcpProxy = Effect.fn("ProviderWorker.McpProxy.make")(function* (
  canRetryTool: (tool: string) => boolean,
) {
  const dispatcher = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Agent({
          headersTimeout: MAX_SECRET_REQUEST_TIMEOUT_MS + SECRET_REPLY_MARGIN_MS,
          bodyTimeout: MAX_SECRET_REQUEST_TIMEOUT_MS + SECRET_REPLY_MARGIN_MS,
        }),
    ),
    (agent) => Effect.promise(() => agent.destroy()),
  );
  const targets = new Map<string, Target>();
  let port = 0;
  const server = NodeHttp.createServer((request, response) => {
    const disconnected = new AbortController();
    const abortOnClose = () => {
      if (!response.writableFinished) disconnected.abort();
    };
    response.once("close", abortOnClose);
    const handle = async () => {
      const authorization = request.headers.authorization;
      const target = authorization === undefined ? undefined : targets.get(authorization);
      const browserRequest =
        request.headers.origin !== undefined || request.headers.cookie !== undefined;
      if (target === undefined || browserRequest || request.headers.host !== `127.0.0.1:${port}`) {
        response.writeHead(403).end();
        return;
      }
      if (request.url !== "/mcp" || request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      const body = await readRequest(request);
      const parsed: unknown = JSON.parse(body);
      if (!isObject(parsed)) {
        response.writeHead(400).end();
        return;
      }
      const { method, id, params }: Frame = parsed;
      const tool = isObject(params) && typeof params.name === "string" ? params.name : undefined;
      const timeoutMs =
        isObject(params) && isObject(params.arguments) ? params.arguments.timeoutMs : undefined;
      const deadline =
        method === "tools/call" && tool === "request_secret"
          ? (typeof timeoutMs === "number" &&
            Number.isInteger(timeoutMs) &&
            timeoutMs >= 1_000 &&
            timeoutMs <= MAX_SECRET_REQUEST_TIMEOUT_MS
              ? timeoutMs
              : DEFAULT_SECRET_REQUEST_TIMEOUT_MS) + SECRET_REPLY_MARGIN_MS
          : NORMAL_DEADLINE_MS;
      const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(deadline)]);
      const validId = typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
      const replayableTool =
        validId && method === "tools/call" && tool !== undefined && canRetryTool(tool);
      const replayable =
        validId && (replayableTool || method === "initialize" || method === "tools/list");
      const clientSession = request.headers["mcp-session-id"];
      const session =
        typeof clientSession === "string" ? target.sessions.get(clientSession) : undefined;
      const headers = new Headers({
        authorization: authorization!,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      });
      const invocationId = method === "tools/call" ? hashWorkerInvocationId(id) : undefined;
      if (invocationId !== undefined) headers.set(workerInvocationHeader, invocationId);
      const version = request.headers["mcp-protocol-version"];
      if (typeof version === "string") headers.set("mcp-protocol-version", version);
      for (const key of [
        "mcp-method",
        "mcp-name",
        "mcp-tool-exposure",
        MCP_TOOL_EXPOSURE_HEADER,
        "t3-tool-exposure",
      ]) {
        const value = request.headers[key];
        if (typeof value === "string") headers.set(key, value);
      }
      if (session !== undefined) headers.set("mcp-session-id", session.upstreamSession);
      else if (typeof clientSession === "string") headers.set("mcp-session-id", clientSession);
      const requestUpstream = async (payload: string, upstreamHeaders: Headers) => {
        const upstream = await fetch(target.endpoint, {
          method: "POST",
          body: payload,
          headers: upstreamHeaders,
          redirect: "error",
          dispatcher,
          signal,
        });
        const data = await readResponse(upstream);
        if (RetryStatus.has(upstream.status)) throw new Error("MCP transport disconnected");
        return { upstream, data };
      };
      const restore = async () => {
        if (session === undefined) return;
        const initializeHeaders = new Headers(headers);
        initializeHeaders.delete(workerInvocationHeader);
        initializeHeaders.delete("x-hobotnica-worker-retry");
        initializeHeaders.delete("mcp-session-id");
        initializeHeaders.delete("mcp-protocol-version");
        initializeHeaders.delete("mcp-method");
        initializeHeaders.delete("mcp-name");
        const { upstream } = await requestUpstream(session.initialize, initializeHeaders);
        const newSession = upstream.headers.get("mcp-session-id");
        if (!upstream.ok || newSession === null)
          throw new Error("MCP session could not be renewed");
        session.upstreamSession = newSession;
        headers.set("mcp-session-id", newSession);
        const notificationHeaders = new Headers(headers);
        notificationHeaders.delete(workerInvocationHeader);
        notificationHeaders.delete("x-hobotnica-worker-retry");
        await requestUpstream(
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          notificationHeaders,
        );
      };
      const forward = async () => {
        let result = await requestUpstream(body, headers).catch(() => undefined);
        if (result === undefined && replayable) {
          if (replayableTool) headers.set("x-hobotnica-worker-retry", "1");
          for (
            let attempt = 0;
            attempt < RETRY_ATTEMPTS && result === undefined && !signal.aborted;
            attempt++
          ) {
            result = await restore()
              .then(() => requestUpstream(body, headers))
              .catch(() => undefined);
            if (result === undefined && !signal.aborted) {
              await NodeTimersPromises.setTimeout(100, undefined, { signal }).catch(
                () => undefined,
              );
            }
          }
        }
        return result;
      };
      const result = await forward();
      if (disconnected.signal.aborted) return;
      if (result === undefined) {
        if (method === "tools/call" && !replayableTool) {
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: validId ? id : null,
              result: {
                isError: true,
                content: [{ type: "text", text: workerCallOutcomeUnknown }],
                structuredContent: {
                  code: "server_restarted_outcome_unknown",
                  message: workerCallOutcomeUnknown,
                },
              },
            }),
          );
          return;
        }
        response.writeHead(503).end();
        return;
      }
      const { upstream, data } = result;
      const replyHeaders: Record<string, string> = {};
      const contentType = upstream.headers.get("content-type");
      const upstreamSession = upstream.headers.get("mcp-session-id");
      if (contentType !== null) replyHeaders["content-type"] = contentType;
      if (method === "initialize" && upstreamSession !== null) {
        if (target.sessions.size >= 128) target.sessions.clear();
        target.sessions.set(upstreamSession, { initialize: body, upstreamSession });
        replyHeaders["mcp-session-id"] = upstreamSession;
      }
      response.writeHead(upstream.status, replyHeaders).end(data);
    };
    void handle()
      .catch(() => {
        if (response.destroyed) return;
        if (!response.headersSent) response.writeHead(502);
        response.end();
      })
      .finally(() => response.off("close", abortOnClose));
  });

  port = yield* Effect.acquireRelease(
    Effect.callback<number, McpProxyError>((resume) => {
      const onError = (cause: Error) =>
        resume(Effect.fail(new McpProxyError({ operation: "listen", cause })));
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          resume(Effect.fail(new McpProxyError({ operation: "listen" })));
        } else resume(Effect.succeed(address.port));
      });
      return Effect.sync(() => server.off("error", onError));
    }),
    () =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
  );
  return {
    endpoint: `http://127.0.0.1:${port}/mcp`,
    configure: Effect.fn("ProviderWorker.McpProxy.configure")(function* (
      authorization: string,
      endpoint: string,
    ) {
      const url = yield* Effect.try({
        try: () => new NodeURL.URL(endpoint),
        catch: (cause) => new McpProxyError({ operation: "upstream", cause }),
      });
      if (
        url.protocol !== "http:" ||
        !["127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.pathname !== "/mcp" ||
        url.username !== "" ||
        url.password !== "" ||
        url.search !== "" ||
        url.hash !== "" ||
        url.port === String(port)
      ) {
        return yield* new McpProxyError({ operation: "upstream" });
      }
      const existing = targets.get(authorization);
      if (existing?.endpoint !== url.href)
        targets.set(authorization, { endpoint: url.href, sessions: new Map() });
    }),
  };
});

import { MCP_TOOL_EXPOSURE_HEADER } from "@hobotnica/shared/mcpApp";
// @effect-diagnostics nodeBuiltinImport:off -- The loopback fixture drops responses after the real MCP handler writes.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2Run,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
} from "@hobotnica/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { vi } from "vite-plus/test";
import { fetch } from "undici";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as SecretStore from "../../security/ServerSecretStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { hashWorkerInvocationId, workerInvocationHeader } from "../../mcp/WorkerToolCalls.ts";
import { makeWorkerMcpProxy } from "./McpProxy.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("thread:mcp-worker");
const workerRunId = RunId.make("run:mcp-test");
const shell = McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: workerRunId });
const workerRun: OrchestrationV2Run = {
  id: workerRunId,
  threadId,
  ordinal: 1,
  providerInstanceId: shell.providerInstanceId,
  modelSelection: shell.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("message:mcp-worker"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: shell.createdAt,
  startedAt: shell.createdAt,
  completedAt: null,
  contextHandoffId: null,
};
const projectionStoreLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
  getThreadShell: () => Effect.succeed(shell),
  getRun: (_threadId, id) => Effect.succeed(id === workerRunId ? workerRun : undefined),
});
const environment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:mcp-worker")),
  getDescriptor: Effect.die("unused"),
});
const nodeLayers = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.live(
  "retries an annotated read and refuses a duplicate PR response through the restarted MCP endpoint",
  () =>
    Effect.gen(function* () {
      const secrets = yield* SecretStore.ServerSecretStore;
      const worker = yield* makeWorkerMcpProxy(McpHttpServer.isWorkerToolRetryable);
      let posts = 0;
      let forwardedReads = 0;
      let forwardedUpdates = 0;
      let updates = 0;
      let upstreamEndpoint = "";
      let dropTool: string | undefined;
      const exposureHeaders: Array<string | string[] | undefined> = [];
      const invocationHeaders: Array<string | string[] | undefined> = [];
      const shim = NodeHttp.createServer((req, res) => {
        const forward = async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
          const tool = req.headers["mcp-name"];
          exposureHeaders.push(req.headers[MCP_TOOL_EXPOSURE_HEADER]);
          invocationHeaders.push(req.headers[workerInvocationHeader]);
          if (tool === "list_thread_pull_requests") forwardedReads++;
          if (tool === "pull_request_update") forwardedUpdates++;
          const headers = Object.fromEntries(
            Object.entries(req.headers).flatMap(([key, value]) =>
              typeof value === "string" && key !== "host" && key !== "connection"
                ? [[key, value]]
                : [],
            ),
          );
          const response = await fetch(upstreamEndpoint, {
            method: "POST",
            headers,
            body: Buffer.concat(chunks),
          });
          const body = await response.text();
          if (tool === dropTool) {
            dropTool = undefined;
            req.socket.destroy();
            return;
          }
          res.writeHead(response.status, {
            "content-type": response.headers.get("content-type") ?? "application/json",
          });
          res.end(body);
        };
        void forward().catch(() => res.writeHead(500).end());
      });
      const target = yield* Effect.acquireRelease(
        Effect.callback<string>((resume) => {
          shim.listen(0, "127.0.0.1", () => {
            const address = shim.address();
            if (address === null || typeof address === "string") {
              resume(Effect.die("Fixture did not bind an IP socket."));
            } else resume(Effect.succeed(`http://127.0.0.1:${address.port}/mcp`));
          });
        }),
        () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                shim.closeAllConnections();
                shim.close(() => resolve());
              }),
          ),
      );
      const registrations = McpHttpServer.layerPullRequestsToolkit.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectService.ProjectService)({}),
            ServerConfig.layerTest("/example", { prefix: "worker-mcp-registrations-" }),
            Layer.mock(GitManager.GitManager)({}),
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadShell: () => Effect.succeed(shell),
            }),
            projectionStoreLayer,
            Layer.mock(PullRequestService.PullRequestService)({
              servesProject: () => Effect.succeed(true),
              addressedProject: () =>
                Effect.succeed({
                  id: shell.projectId,
                  title: "Pilot",
                  workspaceRoot: "/example",
                  defaultModelSelection: null,
                  scripts: [],
                  repositoryIdentity: {
                    canonicalKey: "github.com/owner/repo",
                    locator: {
                      source: "git-remote",
                      remoteName: "origin",
                      remoteUrl: "git@github.com:owner/repo.git",
                    },
                    provider: SourceControlProviderKind.make("github"),
                    displayName: "owner/repo",
                    owner: "owner",
                    name: "repo",
                  },
                  createdAt: "2026-08-01T00:00:00.000Z",
                  updatedAt: "2026-08-01T00:00:00.000Z",
                }),
              update: () =>
                Effect.sync(() => {
                  updates++;
                }),
              comment: () =>
                Effect.sync(() => {
                  posts++;
                }),
            }),
            ServerSettings.layerTest(),
            McpToolAccessTestkit.liveThreadsLayer,
          ),
        ),
      );
      const serve = Effect.fn("WorkerMcpProxy.testServe")(function* () {
        const registry = yield* McpSessionRegistry.__testing
          .make({ persistence: secrets })
          .pipe(Effect.provideService(ServerEnvironment.ServerEnvironment, environment));
        const router = McpHttpServer.layerMcpTransport(registrations).pipe(
          Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(projectionStoreLayer),
        );
        yield* Layer.build(
          HttpRouter.serve(router, { disableListenLog: true, disableLogger: true }),
        );
        return registry;
      });
      const call = (
        authorization: string,
        tool: string,
        input: Record<string, unknown>,
        id: unknown = 7,
        spoofedId = "spoofed",
      ) =>
        Effect.promise(async () => {
          const response = await fetch(worker.endpoint, {
            method: "POST",
            headers: {
              authorization,
              [workerInvocationHeader]: spoofedId,
              [MCP_TOOL_EXPOSURE_HEADER]: "deferred",
              "content-type": "application/json",
              "mcp-method": "tools/call",
              "mcp-name": tool,
              "mcp-protocol-version": "2026-07-28",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: {
                name: tool,
                arguments: input,
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientCapabilities": {},
                  "io.modelcontextprotocol/clientInfo": { name: "worker-test", version: "1.0.0" },
                },
              },
            }),
          });
          return { status: response.status, result: await response.text() };
        });
      const input = { repository: "owner/repo", number: 8, body: "One reply" };
      const creds = yield* Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* serve();
          const active = yield* registry.issue({ threadId, providerInstanceId, workerRunId });
          const revoked = yield* registry.issue({ threadId, providerInstanceId, workerRunId });
          upstreamEndpoint = active.config.endpoint;
          yield* worker.configure(active.config.authorizationHeader, target);
          yield* worker.configure(revoked.config.authorizationHeader, target);
          dropTool = "pull_request_respond";
          const result = yield* call(
            active.config.authorizationHeader,
            "pull_request_respond",
            input,
          );
          assert.include(result.result, "server restarted during tool call; outcome unknown");
          assert.equal(posts, 1);
          assert.equal(invocationHeaders.at(-1), hashWorkerInvocationId(7));
          dropTool = "pull_request_update";
          const update = yield* call(active.config.authorizationHeader, "pull_request_update", {
            repository: "owner/repo",
            number: 8,
            title: "New title",
          });
          assert.include(update.result, "server restarted during tool call; outcome unknown");
          assert.equal(forwardedUpdates, 1);
          assert.equal(updates, 1);
          yield* registry.revokeProviderSession(revoked.config.providerSessionId);
          return {
            active: active.config.authorizationHeader,
            revoked: revoked.config.authorizationHeader,
          };
        }).pipe(Effect.provide(NodeHttpServer.layerTest)),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* serve();
          const entry = yield* registry.issue({ threadId, providerInstanceId });
          upstreamEndpoint = entry.config.endpoint;
          const repeat = yield* call(
            creds.active,
            "pull_request_respond",
            input,
            7,
            "different-spoof",
          );
          assert.include(repeat.result, "server restarted during tool call; outcome unknown");
          assert.equal(posts, 1);
          const second = yield* call(creds.active, "pull_request_respond", input, "7");
          assert.notInclude(second.result, "server restarted during tool call");
          assert.equal(posts, 2);

          const longId = "a".repeat(16_000);
          const long = yield* call(creds.active, "pull_request_respond", input, longId);
          assert.equal(long.status, 200);
          assert.include(long.result, longId);
          assert.equal(invocationHeaders.at(-1), hashWorkerInvocationId(longId));
          assert.equal(posts, 3);

          for (const invalid of [null, {}, [7]]) {
            yield* call(creds.active, "pull_request_respond", input, invalid);
            assert.isUndefined(invocationHeaders.at(-1));
            assert.equal(posts, 3);
          }

          const beforeRead = invocationHeaders.length;
          dropTool = "list_thread_pull_requests";
          const result = yield* call(creds.active, "list_thread_pull_requests", {});
          assert.equal(result.status, 200);
          assert.include(result.result, "pullRequests");
          assert.equal(forwardedReads, 2);
          assert.deepEqual(exposureHeaders.slice(beforeRead), ["deferred", "deferred"]);
          assert.deepEqual(
            invocationHeaders.slice(beforeRead),
            Array(2).fill(hashWorkerInvocationId(7)),
          );
          const beforeBatchLink = invocationHeaders.length;
          dropTool = "link_pull_request";
          const batchLink = yield* call(creds.active, "link_pull_request", { urls: ["not-a-pr"] });
          assert.equal(batchLink.status, 200);
          assert.include(batchLink.result, "invalidUrls");
          assert.deepEqual(
            invocationHeaders.slice(beforeBatchLink),
            Array(2).fill(hashWorkerInvocationId(7)),
          );
          const denied = yield* call(creds.revoked, "pull_request_respond", input);
          assert.equal(denied.status, 401);
          assert.equal(posts, 3);
        }).pipe(Effect.provide(NodeHttpServer.layerTest)),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        SecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest("/example", { prefix: "worker-mcp-proxy-" })),
          Layer.provideMerge(nodeLayers),
        ),
      ),
    ),
);

it.live("interrupts direct and proxied MCP POST calls when the caller disconnects", () =>
  Effect.gen(function* () {
    const secrets = yield* SecretStore.ServerSecretStore;
    const registry = yield* McpSessionRegistry.__testing
      .make({ persistence: secrets })
      .pipe(Effect.provideService(ServerEnvironment.ServerEnvironment, environment));
    const worker = yield* makeWorkerMcpProxy(() => true);
    const registered = yield* registry.issue({ threadId, providerInstanceId });
    const authorization = registered.config.authorizationHeader;
    const WaitToolkit = Toolkit.make(
      Tool.make("request_secret", {
        description: "Waits for a private card.",
        parameters: Schema.Struct({ timeoutMs: Schema.Number }),
        success: Schema.Void,
      }),
    );
    const entered = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const proxyEntered = yield* Deferred.make<void>();
    const proxyInterrupted = yield* Deferred.make<void>();
    let calls = 0;
    const registrations = McpHttpServer.toolkitRegistration(
      WaitToolkit,
      McpToolAccess.toLayer(WaitToolkit, {
        request_secret: McpToolAccess.reads(() =>
          Effect.gen(function* () {
            const direct = ++calls === 1;
            yield* Deferred.succeed(direct ? entered : proxyEntered, undefined);
            return yield* Effect.never;
          }).pipe(
            Effect.onInterrupt(() =>
              Deferred.succeed(calls === 1 ? interrupted : proxyInterrupted, undefined),
            ),
          ),
        ),
      }),
    );
    const router = McpHttpServer.layerMcpTransport(registrations).pipe(
      Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry)),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(projectionStoreLayer),
    );
    yield* Layer.build(HttpRouter.serve(router, { disableListenLog: true, disableLogger: true }));
    const { address } = yield* HttpServer.HttpServer;
    if (!NetAddress.isInetAddress(address)) return yield* Effect.die("Expected a TCP test server");
    const upstream = `http://127.0.0.1:${address.port}/mcp`;
    yield* worker.configure(authorization, upstream);
    const deadlines = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(AbortSignal, "timeout")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    for (const [url, started, stopped] of [
      [upstream, entered, interrupted],
      [worker.endpoint, proxyEntered, proxyInterrupted],
    ] as const) {
      const client = yield* Effect.promise((signal) =>
        fetch(url, {
          method: "POST",
          signal,
          headers: {
            authorization,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-method": "tools/call",
            "mcp-name": "request_secret",
            "mcp-protocol-version": "2026-07-28",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: {
              name: "request_secret",
              arguments: { timeoutMs: 3_600_000 },
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "worker-test", version: "1.0.0" },
              },
            },
          }),
        }).catch(() => undefined),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(client);
      yield* Deferred.await(stopped);
    }
    assert.isTrue(deadlines.mock.calls.some(([ms]) => ms === 3_610_000));
    assert.equal(calls, 2);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(
        NodeHttpServer.layerTest,
        SecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest("/example", { prefix: "worker-mcp-disconnect-" })),
          Layer.provideMerge(nodeLayers),
        ),
      ),
    ),
  ),
);

import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

const environmentId = EnvironmentId.make("environment-1");
const makeFakeHttpServer = (hostname: string, port = 43123) =>
  HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe(hostname, port),
    serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
  });
const fakeHttpServer = makeFakeHttpServer("127.0.0.1");
const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

it.live("never rehydrates persisted v0.2.8 worker credentials with the pilot opted in", () =>
  Effect.gen(function* () {
    const store = yield* ServerSecretStore.ServerSecretStore;
    const legacyToken = "legacy-worker-token";
    const digest = yield* Digest.Digest;
    const tokenHash = Buffer.from(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(legacyToken)),
    ).toString("hex");
    yield* store.set(
      "codex-worker-mcp-credentials-v1",
      new TextEncoder().encode(
        JSON.stringify({
          records: [
            {
              tokenHash,
              environmentId,
              providerSessionId: "legacy-session",
              providerInstanceId: "codex",
              threadId: "thread:legacy",
              workerRunId: "run:legacy",
              subagent: false,
              capabilities: ["orchestration"],
              issuedAt: 0,
              lastAliveWallMs: 0,
              expired: false,
            },
          ],
          revoked: [],
        }),
      ),
    );
    const registry = yield* McpSessionRegistry.McpSessionRegistry.pipe(
      Effect.provide(McpSessionRegistry.layer),
      Effect.provideService(HttpServer.HttpServer, fakeHttpServer),
      Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
      Effect.provideService(HostProcess.Environment, { HOBOTNICA_PROVIDER_WORKER_PILOT: "codex" }),
    );
    expect(yield* registry.resolve(legacyToken)).toBeUndefined();
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread:legacy"),
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    const scope = yield* registry.resolve(
      issued.config.authorizationHeader.slice("Bearer ".length),
    );
    expect(scope?.thread).not.toHaveProperty("workerRunId");
    expect(scope?.toolExposure?.revoked).toBe(false);
  }).pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest("/example", { prefix: "hb-legacy-mcp-" })),
        Layer.provideMerge(layerNodePlatform),
      ),
    ),
  ),
);

// Without `now`, the registry reads the Effect Clock (TestClock in these tests).
const makeRegistry = (now: (() => number) | undefined, httpServer = fakeHttpServer) =>
  McpSessionRegistry.make({
    ...(now ? { now } : {}),
    livenessWindowMs: 100,
  }).pipe(
    Effect.provideService(HttpServer.HttpServer, httpServer),
    Effect.provideService(ServerEnvironment.ServerEnvironment, fakeEnvironment),
    Effect.provide(layerNodePlatform),
  );

it.effect("stores only a token hash, resolves the bearer token, and revokes by thread", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-1");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    expect(issued.config.endpoint).toBe("http://127.0.0.1:43123/mcp");
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    expect(token.length).toBeGreaterThan(20);

    const resolved = yield* registry.resolve(token);
    expect(resolved?.thread.threadId).toBe(threadId);
    expect(resolved?.capabilities).toEqual(new Set(["preview"]));

    yield* registry.revokeThread(threadId);
    expect(yield* registry.resolve(token)).toBeUndefined();

    timestamp += 2_000;
  }),
);

it.effect(
  "respects narrowed capabilities, browserToolsAvailable=false, and defaults when omitted",
  () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry(() => 1_000);
      const defaultFull = yield* registry.issue({
        threadId: ThreadId.make("thread-default-full"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const defaultNoPreview = yield* registry.issue({
        threadId: ThreadId.make("thread-default-no-preview"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        browserToolsAvailable: false,
      });
      const previewOnly = yield* registry.issue({
        threadId: ThreadId.make("thread-preview"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      const strippedPreview = yield* registry.issue({
        threadId: ThreadId.make("thread-stripped-preview"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        browserToolsAvailable: false,
        capabilities: new Set(["preview", "issues"]),
      });
      const empty = yield* registry.issue({
        threadId: ThreadId.make("thread-empty"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(),
      });
      const capabilitiesOf = (issued: typeof defaultFull) =>
        registry
          .resolve(issued.config.authorizationHeader.replace(/^Bearer\s+/, ""))
          .pipe(Effect.map((scope) => [...(scope?.capabilities ?? [])].sort()));

      expect(yield* capabilitiesOf(defaultFull)).toEqual([
        "issues",
        "orchestration",
        "preview",
        "pull-requests",
        "worktree",
      ]);
      expect(yield* capabilitiesOf(defaultNoPreview)).toEqual([
        "issues",
        "orchestration",
        "pull-requests",
        "worktree",
      ]);
      expect(yield* capabilitiesOf(previewOnly)).toEqual(["preview"]);
      expect(yield* capabilitiesOf(strippedPreview)).toEqual(["issues"]);
      expect(strippedPreview.config.browserToolsAvailable).toBe(false);
      expect(yield* capabilitiesOf(empty)).toEqual([]);
    }),
);

// regression: #3114 use bound host for MCP endpoint
it.effect("builds MCP endpoints from the bound server host", () =>
  Effect.gen(function* () {
    const cases = [
      ["100.64.0.40", "http://100.64.0.40:43123/mcp"],
      ["0.0.0.0", "http://127.0.0.1:43123/mcp"],
      ["::", "http://127.0.0.1:43123/mcp"],
      ["::1", "http://[::1]:43123/mcp"],
      ["127.0.0.1", "http://127.0.0.1:43123/mcp"],
    ] as const;

    for (const [hostname, expectedEndpoint] of cases) {
      const registry = yield* makeRegistry(() => 1_000, makeFakeHttpServer(hostname));
      const issued = yield* registry.issue({
        threadId: ThreadId.make(`thread-${hostname}`),
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      expect(issued.config.endpoint).toBe(expectedEndpoint);
    }
  }),
);

it.effect("expires credentials once their session stops showing signs of life", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-2"),
      providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
    // Once a request found it expired, clocks moving back don't bring it back; a provider turn does.
    timestamp = 1_000;
    expect(yield* registry.resolve(token)).toBeUndefined();
    yield* registry.touch(ThreadId.make("thread-2"));
    expect((yield* registry.resolve(token))?.thread.threadId).toBe("thread-2");
  }),
);

it.effect("a backward wall clock step neither extends nor revives credentials", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(undefined);
    const issueToken = (threadId: string) =>
      registry
        .issue({
          threadId: ThreadId.make(threadId),
          providerInstanceId: ProviderInstanceId.make("codex"),
          capabilities: new Set(["preview"]),
        })
        .pipe(Effect.map((issued) => issued.config.authorizationHeader.replace(/^Bearer\s+/, "")));

    yield* TestClock.setTime(10_000);
    const extended = yield* issueToken("thread-extended");
    // setTime backwards moves wall time only; adjust moves both clocks.
    yield* TestClock.setTime(1_000);
    yield* TestClock.adjust(101);
    expect(yield* registry.resolve(extended)).toBeUndefined();

    const revived = yield* issueToken("thread-revived");
    yield* TestClock.adjust(101);
    expect(yield* registry.resolve(revived)).toBeUndefined();
    const active = yield* issueToken("thread-active");
    yield* TestClock.setTime(0);
    expect(yield* registry.resolve(revived)).toBeUndefined();
    expect((yield* registry.resolve(active))?.thread.threadId).toBe("thread-active");
  }),
);

it.effect("does not keep credentials of other threads alive", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const issued = yield* registry.issue({
      threadId: ThreadId.make("thread-4"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

    timestamp += 99;
    yield* registry.touch(ThreadId.make("thread-unrelated"));
    timestamp += 2;

    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("only a trusted touch restores an expired token with its original scope", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const registry = yield* makeRegistry(() => timestamp);
    const threadId = ThreadId.make("thread-idle");
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: ProviderInstanceId.make("claude"),
      capabilities: new Set(["preview"]),
    });
    const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
    const scope = yield* registry.resolve(token);
    expect(scope).toBeDefined();

    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
    const otherThreadId = ThreadId.make("thread-active");
    const other = yield* registry.issue({
      threadId: otherThreadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities: new Set(["preview"]),
    });
    yield* registry.touch(otherThreadId);
    expect(
      (yield* registry.resolve(other.config.authorizationHeader.replace(/^Bearer\s+/, "")))?.thread
        .threadId,
    ).toBe(otherThreadId);
    expect(yield* registry.resolve("unknown-token")).toBeUndefined();
    expect(yield* registry.resolve(token)).toBeUndefined();

    yield* registry.touch(threadId);
    expect(yield* registry.resolve(token)).toEqual(scope);
    timestamp += 101;
    expect(yield* registry.resolve(token)).toBeUndefined();
  }),
);

it.effect("resolves a token without walking the other credentials", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry(() => 1_000);
    const issued = yield* Effect.forEach(Array.from({ length: 40 }), (_, index) =>
      registry.issue({
        threadId: ThreadId.make(`thread-${index}`),
        providerInstanceId: ProviderInstanceId.make("codex"),
      }),
    );
    const token = issued[7]!.config.authorizationHeader.replace(/^Bearer\s+/, "");
    let walks = 0;
    const iterate = Map.prototype[Symbol.iterator];
    using _iterator = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (
      this: Map<unknown, unknown>,
    ) {
      if (this.size === issued.length) walks += 1;
      return iterate.call(this);
    });
    expect((yield* registry.resolve(token))?.thread.threadId).toBe("thread-7");
    expect(walks).toBe(0);
  }),
);

it.effect.each(["provider-session", "thread", "all"] as const)(
  "never restores an expired token after %s revocation",
  (revocation) =>
    Effect.gen(function* () {
      let timestamp = 1_000;
      const registry = yield* makeRegistry(() => timestamp);
      const threadId = ThreadId.make("thread-revoked");
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["preview"]),
      });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");

      timestamp += 101;
      yield* {
        "provider-session": registry.revokeProviderSession(issued.config.providerSessionId),
        thread: registry.revokeThread(threadId),
        all: registry.revokeAll,
      }[revocation];
      yield* registry.touch(threadId);
      expect(yield* registry.resolve(token)).toBeUndefined();
    }),
);

it.effect("a starting run revives its thread's token only in its own server's registry", () =>
  Effect.gen(function* () {
    let timestamp = 1_000;
    const threadId = ThreadId.make("thread-registry-isolation");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const issueExpired = Effect.fnUntraced(function* () {
      const registry = yield* makeRegistry(() => timestamp);
      const issued = yield* registry.issue({ threadId, providerInstanceId });
      const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
      return { registry, resolve: registry.resolve(token) };
    });
    const own = yield* issueExpired();
    // Built last, so a registry shared through module state would be this one.
    const other = yield* issueExpired();
    timestamp += 101;
    expect(yield* own.resolve).toBeUndefined();
    expect(yield* other.resolve).toBeUndefined();

    const attemptId = RunAttemptId.make("attempt-registry-isolation");
    const start = RunExecutionService.RunExecutionServiceV2.use((runs) =>
      runs.startRootRun({
        commandId: CommandId.make("command-registry-isolation"),
        appThread: {
          id: threadId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        } as OrchestrationV2AppThread,
        providerSessionId: ProviderSessionId.make("session-registry-isolation"),
        session: {
          events: Stream.never,
          startTurn: () => Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
        run: {
          id: RunId.make("run-registry-isolation"),
          threadId,
          ordinal: 1,
          providerInstanceId,
        } as OrchestrationV2Run,
        rootNode: { id: NodeId.make("node-registry-isolation") } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make("checkpoint-registry-isolation"),
        } as OrchestrationV2CheckpointScope,
        providerThread: {
          id: ProviderThreadId.make("provider-thread-registry-isolation"),
          driver: ProviderDriverKind.make("codex"),
        } as OrchestrationV2ProviderThread,
        attempt: { id: attemptId, providerTurnId: null } as OrchestrationV2RunAttempt,
        attemptId,
        providerTurnOrdinal: 1,
        message: {
          messageId: MessageId.make("message-registry-isolation"),
          text: "Continue the work",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
      }),
    );
    yield* start.pipe(
      Effect.provide(
        RunExecutionService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
              Layer.mock(EventSink.EventSinkV2)({
                consumeProviderEvents: (source) => Stream.runDrain(source),
              }),
              IdAllocator.layer,
              ThreadCommandExecutor.layer,
              Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({}),
              ServerSettings.layerTest(),
            ),
          ),
          Layer.provide(Layer.succeed(McpSessionRegistry.McpSessionRegistry, own.registry)),
        ),
      ),
    );

    expect((yield* own.resolve)?.thread.threadId).toBe(threadId);
    expect(yield* other.resolve).toBeUndefined();
  }).pipe(Effect.provide(layerNodePlatform)),
);

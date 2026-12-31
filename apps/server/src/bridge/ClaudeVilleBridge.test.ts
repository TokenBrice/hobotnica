import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type CockpitUiCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ChiefOfStaffScope,
  type OrchestrationV2SubagentTelemetryFrame,
  type SubagentTelemetryEntry,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  HttpRouter,
} from "effect/http";

import * as ServerConfig from "../config.ts";
import { COCKPIT_FOCUS_PATH, layerCockpitFocusRoute } from "../http.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as SubagentActivityHub from "../orchestration-v2/SubagentActivityHub.ts";
import * as ClaudeVilleBridge from "./ClaudeVilleBridge.ts";
import * as ClaudeVilleProtocol from "./claudeVilleProtocol.ts";
import * as CockpitUiCommandHub from "./CockpitUiCommandHub.ts";
import * as HyprlandFocus from "./HyprlandFocus.ts";
import {
  runFixture,
  subagentFixture,
  threadFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { configTest } from "../testUtils/layers.ts";

function makeEntry(
  index: number,
  snippet = "working",
  overrides: Partial<SubagentTelemetryEntry> = {},
): SubagentTelemetryEntry {
  const key = overrides.key ?? `child-${index}`;
  return {
    key,
    subagentId: `sub-${index}`,
    owningThreadId: ThreadId.make("thread-1"),
    parentThreadId: ThreadId.make("thread-1"),
    childThreadId: ThreadId.make(key),
    origin: "app_owned",
    waveId: "run-1:wave-1",
    role: "worker",
    title: `Worker ${index}`,
    providerDriver: "claudeAgent",
    providerInstanceId: "claudeAgent",
    model: "claude-sonnet-4-5",
    nativeSessionId: `native-${index}`,
    cwd: "/workspace/repo",
    projectName: "hobotnica",
    phase: "tool_running",
    activeToolName: "file_change",
    currentActivityLabel: "Editing files",
    latestSnippet: snippet,
    workingSet: [
      {
        path: `/workspace/repo/src/file-${index}.ts`,
        op: "edit",
        at: 1_700_000_000_000,
        source: "push",
      },
    ],
    planProgress: { completed: 1, total: 3, currentStep: "Run tests" },
    tokenUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    pendingActions: [],
    startedAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    completedAtMs: null,
    ...overrides,
  };
}

it.each([
  { lifecycle: { phase: "paused", atMs: 1 }, phase: "starting", mood: "paused" },
  {
    lifecycle: { phase: "working", atMs: 2 },
    phase: "starting",
    workState: "paused",
    mood: "working",
  },
  { phase: "starting", workState: "paused", mood: "paused" },
] as const)("uses the durable pause in the bridge mood ($mood)", ({ mood, ...entry }) => {
  assert.equal(
    ClaudeVilleProtocol.toClaudeVilleAgentPayload(makeEntry(1, "working", entry)).mood,
    mood,
  );
});

function listenLoopback(
  handler: NodeHttp.RequestListener,
  onConnection?: (socket: NodeNet.Socket) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = NodeHttp.createServer(handler);
    if (onConnection !== undefined) server.on("connection", onConnection);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected TCP address"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

it("pins additive ClaudeVille v1 fields without deriving turn activity from metadata", () => {
  const [snapshot] = ClaudeVilleProtocol.chunkTelemetrySnapshot({
    snapshotId: "phase-5",
    serverTimeMs: 1_700_000_000_080,
    entries: [
      makeEntry(1, "reviewing", {
        rosterName: "Core\u202E Review\u0000",
        role: "Reviewer",
        lastTurnActivityAtMs: 1_700_000_000_025,
        updatedAtMs: 1_700_000_000_071,
      }),
    ],
  });
  assert.equal(snapshot?.protocol, "hobotnica-telemetry.v1");
  const agent = snapshot?.agents[0];
  assert.deepEqual(
    {
      teamName: agent?.teamName,
      lastTurnActivityAtMs: agent?.lastTurnActivityAtMs,
      updatedAtMs: agent?.updatedAtMs,
      mood: agent?.mood,
    },
    {
      teamName: "Core Review",
      lastTurnActivityAtMs: 1_700_000_000_025,
      updatedAtMs: 1_700_000_000_071,
      mood: "reviewing",
    },
  );
  assert.equal(
    ClaudeVilleProtocol.toClaudeVilleAgentPayload(makeEntry(2)).lastTurnActivityAtMs,
    undefined,
  );
});

it("carries the Chief of Staff scope in v1 snapshots and deltas, with an explicit null for others", () => {
  const entries = [
    makeEntry(1, "working", { origin: "root", chiefOfStaffScope: "project" }),
    makeEntry(2, "working", { origin: "root", chiefOfStaffScope: "global" }),
    makeEntry(3),
  ];
  const [snapshot] = ClaudeVilleProtocol.chunkTelemetrySnapshot({
    snapshotId: "chief-of-staff",
    serverTimeMs: 1_700_000_000_000,
    entries,
  });
  const [delta] = ClaudeVilleProtocol.chunkTelemetryDelta({
    instanceId: "local",
    bootId: "boot",
    mode: "dev",
    startSeq: 2,
    serverTimeMs: 1_700_000_000_000,
    upserts: entries,
    removes: [],
  });
  for (const [envelope, agents] of [
    [snapshot, snapshot?.agents],
    [delta, delta?.upserts],
  ] as const) {
    assert.equal(envelope?.protocol, "hobotnica-telemetry.v1");
    assert.deepEqual(
      agents?.map((agent) => agent.chiefOfStaffScope),
      ["project", "global", null],
    );
  }
});

describe("ClaudeVilleBridge & CockpitUiCommandHub", () => {
  it("restricts ClaudeVille base URL strictly to loopback HTTP origins and defaults push to opt-in", () => {
    assert.equal(
      ClaudeVilleProtocol.resolveLoopbackClaudeVilleUrl(undefined),
      ClaudeVilleProtocol.DEFAULT_CLAUDEVILLE_BASE_URL,
    );
    assert.equal(
      ClaudeVilleProtocol.resolveLoopbackClaudeVilleUrl("http://127.0.0.1:4123/extra"),
      "http://127.0.0.1:4123",
    );
    assert.equal(
      ClaudeVilleProtocol.resolveLoopbackClaudeVilleUrl("http://localhost:4000"),
      "http://localhost:4000",
    );
    assert.equal(
      ClaudeVilleProtocol.resolveLoopbackClaudeVilleUrl("http://[::1]:4000"),
      "http://[::1]:4000",
    );
    // Reject off-loopback, https, and malformed URLs
    assert.equal(
      ClaudeVilleProtocol.resolveLoopbackClaudeVilleUrl("http://192.168.1.50:4000"),
      ClaudeVilleProtocol.DEFAULT_CLAUDEVILLE_BASE_URL,
    );
    assert.equal(
      ClaudeVilleProtocol.resolveLoopbackClaudeVilleUrl("https://evil.example.com"),
      ClaudeVilleProtocol.DEFAULT_CLAUDEVILLE_BASE_URL,
    );
    assert.equal(
      ClaudeVilleProtocol.resolveLoopbackClaudeVilleUrl("not-a-url"),
      ClaudeVilleProtocol.DEFAULT_CLAUDEVILLE_BASE_URL,
    );

    // Background telemetry push is opt-in (HOBOTNICA_CLAUDEVILLE_BRIDGE=1)
    assert.isFalse(ClaudeVilleProtocol.resolveDefaultPushEnabled({ bridgeFlag: undefined }));
    assert.isFalse(ClaudeVilleProtocol.resolveDefaultPushEnabled({ bridgeFlag: "0" }));
    assert.isFalse(ClaudeVilleProtocol.resolveDefaultPushEnabled({ bridgeFlag: "true" }));
    assert.isTrue(ClaudeVilleProtocol.resolveDefaultPushEnabled({ bridgeFlag: "1" }));

    // Explicit phase -> ClaudeVille turnState mapping
    assert.equal(ClaudeVilleProtocol.mapPhaseToClaudeVilleTurnState("starting"), "working");
    assert.equal(ClaudeVilleProtocol.mapPhaseToClaudeVilleTurnState("thinking"), "working");
    assert.equal(
      ClaudeVilleProtocol.mapPhaseToClaudeVilleTurnState("tool_running"),
      "tool_pending",
    );
    assert.equal(
      ClaudeVilleProtocol.mapPhaseToClaudeVilleTurnState("awaiting_approval"),
      "awaiting_input",
    );
    assert.equal(ClaudeVilleProtocol.mapPhaseToClaudeVilleTurnState("completed"), "awaiting_input");
    assert.equal(ClaudeVilleProtocol.mapPhaseToClaudeVilleTurnState("failed"), "unknown");
    assert.equal(ClaudeVilleProtocol.mapPhaseToClaudeVilleTurnState("interrupted"), "unknown");

    // Provider normalization matches ClaudeVille canonical providers (including GLM/ZAI ACP)
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("claude"), "claude");
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("claudeAgent"), "claude");
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("claude-agent"), "claude");
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("claude_agent"), "claude");
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("codex"), "codex");
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("antigravity"), "antigravity");
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("zai"), "zai");
    assert.equal(ClaudeVilleProtocol.normalizeClaudeVilleProvider("glm"), "zai");
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "glm-5", "acpRegistry_glm"),
      "zai",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "glm4.7", "acpRegistry"),
      "zai",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "auto", "acpRegistry_zai"),
      "zai",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("grok", "grok-4.7", "grok"),
      "grok",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "grok-3", "acpRegistry_grok"),
      "acpregistry",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acp-registry", "glm-5", "acp-registry"),
      "zai",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acp-registry", "glm4.7", "custom"),
      "zai",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acp", null, "glm-lifecycle"),
      "zai",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acp_registry", "auto", "zai-coding"),
      "zai",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acp-registry", "gemini-2.5", "gemini-acp"),
      "acp-registry",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("replay", "glm-5", "replay"),
      "replay",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("deepseek", "deepseek-flash", "deepseek"),
      "deepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("DeepSeek", "deepseek-v4-pro", "ds-work"),
      "deepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("dsh", "deepseek-reasoner", null),
      "deepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "deepseek-flash", "custom"),
      "deepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acp-registry", "auto", "acp-deepseek"),
      "deepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "auto", "deepseek_work"),
      "deepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acp", "deepseek/deepseek-flash", null),
      "deepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider(
        "acpRegistry",
        "notdeepseek-flash",
        "custom",
      ),
      "acpregistry",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "auto", "notdeepseek"),
      "acpregistry",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("notdeepseek", "notdeepseek-flash", null),
      "notdeepseek",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("codex", "deepseek-flash", "deepseek"),
      "codex",
    );
    assert.equal(
      ClaudeVilleProtocol.normalizeClaudeVilleProvider("acpRegistry", "glm-5", "deepseek"),
      "zai",
    );
    assert.isNull(ClaudeVilleProtocol.normalizeClaudeVilleProvider(null));
    assert.isNull(ClaudeVilleProtocol.normalizeClaudeVilleProvider("   "));

    const glmWire = ClaudeVilleProtocol.toClaudeVilleAgentPayload(
      makeEntry(77, "glm run", {
        providerDriver: "acpRegistry",
        providerInstanceId: "acpRegistry_glm",
        model: "glm-5",
      }),
    );
    assert.equal(glmWire.provider, "zai");
    assert.equal(glmWire.providerDriver, "acpRegistry");
    assert.equal(glmWire.providerInstanceId, "acpRegistry_glm");
    assert.equal(glmWire.model, "glm-5");

    for (const model of ["deepseek-flash", "deepseek-v4-pro", "deepseek-reasoner"]) {
      const deepseekWire = ClaudeVilleProtocol.toClaudeVilleAgentPayload(
        makeEntry(78, "deepseek run", {
          providerDriver: "deepseek",
          providerInstanceId: "deepseek",
          model,
        }),
      );
      assert.equal(deepseekWire.provider, "deepseek");
      assert.equal(deepseekWire.providerDriver, "deepseek");
      assert.equal(deepseekWire.model, model);
    }
  });

  it("excludes provider_native entries, bounds oversized 300 KB entries, and keeps every snapshot and delta batch strictly under 256 KiB", () => {
    const nativeExcluded = makeEntry(999, "native", {
      key: "thread-1:sub-native-999",
      origin: "provider_native",
      childThreadId: null,
    });
    const oversizedSingle = makeEntry(0, "s".repeat(10_000), {
      title: "T".repeat(300 * 1024),
      currentActivityLabel: "L".repeat(20_000),
      workingSet: Array.from({ length: 40 }, (_, i) => ({
        path: `/${"p".repeat(500)}/file-${i}.ts`,
        op: "edit" as const,
        at: 1_700_000_000_000 + i,
        source: "push" as const,
      })),
    });

    const singleChunks = ClaudeVilleProtocol.chunkTelemetrySnapshot({
      snapshotId: "snap-single",
      serverTimeMs: 1_700_000_000_000,
      entries: [oversizedSingle, nativeExcluded],
      instanceId: "env-test",
      bootId: "boot-test",
      startSeq: 1,
      mode: "dev",
    });
    assert.equal(singleChunks.length, 1);
    assert.equal(singleChunks[0]!.agents.length, 1);
    const wireAgent = singleChunks[0]!.agents[0]!;
    assert.isAtMost(
      wireAgent.title!.length,
      ClaudeVilleProtocol.CLAUDEVILLE_BRIDGE_TITLE_MAX_CHARS,
    );
    assert.isAtMost(
      wireAgent.currentActivityLabel!.length,
      ClaudeVilleProtocol.CLAUDEVILLE_BRIDGE_ACTIVITY_LABEL_MAX_CHARS,
    );
    assert.isAtMost(
      wireAgent.latestSnippet!.length,
      ClaudeVilleProtocol.CLAUDEVILLE_BRIDGE_SNIPPET_MAX_CHARS,
    );
    assert.isAtMost(
      wireAgent.workingSet.length,
      ClaudeVilleProtocol.CLAUDEVILLE_BRIDGE_WORKING_SET_MAX_ENTRIES,
    );
    assert.equal(wireAgent.provider, "claude");
    assert.equal(wireAgent.turnState, "tool_pending");
    const singleBytes = new TextEncoder().encode(JSON.stringify(singleChunks[0]!)).byteLength;
    assert.isBelow(singleBytes, ClaudeVilleProtocol.CLAUDEVILLE_SNAPSHOT_HARD_LIMIT_BYTES);

    // 400 eligible entries + 50 provider_native entries -> chunked snapshot AND chunked delta both strictly < 256 KiB
    const eligibleEntries = Array.from({ length: 400 }, (_, i) => makeEntry(i, "x".repeat(120)));
    const nativeEntries = Array.from({ length: 50 }, (_, i) =>
      makeEntry(1000 + i, "native", {
        key: `thread-1:native-${i}`,
        origin: "provider_native",
        childThreadId: null,
      }),
    );
    const chunks = ClaudeVilleProtocol.chunkTelemetrySnapshot({
      snapshotId: "snap-1",
      serverTimeMs: 1_700_000_000_000,
      entries: [...eligibleEntries, ...nativeEntries],
      maxBytes: 64 * 1024,
      instanceId: "env-test",
      bootId: "boot-test",
      startSeq: 10,
      mode: "prod",
    });
    assert.isAbove(chunks.length, 2);
    let totalAgents = 0;
    for (const [index, chunk] of chunks.entries()) {
      assert.equal(chunk.protocol, ClaudeVilleProtocol.CLAUDEVILLE_PROTOCOL_VERSION);
      assert.equal(chunk.instanceId, "env-test");
      assert.equal(chunk.bootId, "boot-test");
      assert.equal(chunk.seq, 10 + index);
      assert.equal(chunk.mode, "prod");
      assert.equal(chunk.chunkIndex, index);
      assert.equal(chunk.totalChunks, chunks.length);
      const serializedBytes = new TextEncoder().encode(JSON.stringify(chunk)).byteLength;
      assert.isBelow(serializedBytes, ClaudeVilleProtocol.CLAUDEVILLE_SNAPSHOT_HARD_LIMIT_BYTES);
      assert.isAtMost(serializedBytes, 64 * 1024);
      assert.isTrue(chunk.agents.every((agent) => agent.origin !== "provider_native"));
      totalAgents += chunk.agents.length;
    }
    assert.equal(totalAgents, eligibleEntries.length);

    // Large delta batch also packs strictly under 256 KiB (and maxBytes)
    const deltaBatches = ClaudeVilleProtocol.chunkTelemetryDelta({
      instanceId: "env-test",
      bootId: "boot-test",
      mode: "dev",
      startSeq: 100,
      serverTimeMs: 1_700_000_000_000,
      upserts: [oversizedSingle, ...eligibleEntries, ...nativeEntries],
      removes: Array.from({ length: 100 }, (_, i) => `removed-${i}`),
      maxBytes: 64 * 1024,
    });
    assert.isAbove(deltaBatches.length, 2);
    let deltaUpserts = 0;
    let deltaRemoves = 0;
    for (const [index, batch] of deltaBatches.entries()) {
      assert.equal(batch.seq, 100 + index);
      const serializedBytes = new TextEncoder().encode(JSON.stringify(batch)).byteLength;
      assert.isBelow(serializedBytes, ClaudeVilleProtocol.CLAUDEVILLE_SNAPSHOT_HARD_LIMIT_BYTES);
      assert.isAtMost(serializedBytes, 64 * 1024);
      assert.isTrue(batch.upserts.every((agent) => agent.origin !== "provider_native"));
      deltaUpserts += batch.upserts.length;
      deltaRemoves += batch.removes.length;
    }
    assert.equal(deltaUpserts, eligibleEntries.length + 1);
    assert.equal(deltaRemoves, 100);
  });

  it.live(
    "blocks HTTP 307 redirects without following to target origin and times out stalled response bodies",
    () =>
      Effect.gen(function* () {
        let targetHits = 0;
        const targetServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            listenLoopback((_req, res) => {
              targetHits += 1;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        const redirectServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            listenLoopback((_req, res) => {
              res.writeHead(307, { location: `${targetServer.url}/steal-token` });
              res.end();
            }),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        const redirectBridge = yield* ClaudeVilleBridge.make({
          baseUrl: redirectServer.url,
          pushEnabled: false,
          focusTimeoutMs: 1_000,
          portraitTimeoutMs: 1_000,
        });
        const redirectResult = yield* redirectBridge.focus({
          threadId: ThreadId.make("t-redirect"),
        });
        assert.equal(redirectResult.ok, false);
        assert.equal(redirectResult.status, "unreachable");
        const redirectStatus = yield* redirectBridge.getPortraitStatus();
        assert.deepStrictEqual(redirectStatus, {
          available: false,
          assetVersion: null,
          bridgeConfigured: false,
        });
        const redirectPortrait = yield* redirectBridge.fetchPortrait({ provider: "claude" });
        assert.deepStrictEqual(redirectPortrait, { status: "unreachable" });
        assert.equal(targetHits, 0);

        // Server sends 200 headers immediately then stalls response body forever -> must timeout cleanly!
        const stalledServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            listenLoopback((_req, res) => {
              res.writeHead(200, { "content-type": "image/png" });
              res.flushHeaders();
            }),
          ),
          (srv) => Effect.promise(() => srv.close()),
        );

        const stalledBridge = yield* ClaudeVilleBridge.make({
          baseUrl: stalledServer.url,
          pushEnabled: false,
          focusTimeoutMs: 120,
          portraitTimeoutMs: 120,
        });
        const stalledResult = yield* stalledBridge.focus({
          threadId: ThreadId.make("t-stalled"),
        });
        assert.equal(stalledResult.ok, false);
        assert.equal(stalledResult.status, "unreachable");
        const stalledPortrait = yield* stalledBridge.fetchPortrait({ provider: "claude" });
        assert.deepStrictEqual(stalledPortrait, { status: "unreachable" });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            FetchHttpClient.layer,
            configTest("hobotnica-bridge-http-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reuses one verified connection for consecutive POSTs and closes it with the bridge",
    () =>
      Effect.gen(function* () {
        const closed = Promise.withResolvers<void>();
        let connections = 0;
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            listenLoopback(
              (request, response) => {
                request.resume();
                request.on("end", () => response.end(JSON.stringify({ focused: true })));
              },
              (socket) => {
                connections += 1;
                socket.once("close", () => closed.resolve());
              },
            ),
          ),
          (server) => Effect.promise(() => server.close()),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* ClaudeVilleBridge.make({
              baseUrl: server.url,
              pushEnabled: false,
            });
            for (const id of ["first", "second", "third"]) {
              assert.deepEqual(yield* bridge.focus({ threadId: ThreadId.make(id) }), {
                ok: true,
                status: "focused",
              });
            }
          }),
        );
        assert.equal(connections, 1);
        yield* Effect.promise(() => closed.promise);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            FetchHttpClient.layer,
            configTest("hobotnica-bridge-reuse-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "sends zero HTTP bytes when asynchronous verification rejects the connected TCP peer",
    () =>
      Effect.gen(function* () {
        const uid = yield* HostProcess.UserId;
        assert.isDefined(uid);
        if (uid === undefined) return;
        const rejectedSocketBytes = Promise.withResolvers<number>();
        let observeRejectedSocket = false;
        const requests: Array<{ authorization: string | undefined; body: string }> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            listenLoopback(
              (request, response) => {
                request.setEncoding("utf8");
                let body = "";
                request.on("data", (chunk: string) => {
                  body += chunk;
                });
                request.on("end", () => {
                  requests.push({ authorization: request.headers.authorization, body });
                  response.end(JSON.stringify({ focused: true }));
                });
              },
              (socket) => {
                if (observeRejectedSocket) {
                  socket.once("close", () => rejectedSocketBytes.resolve(socket.bytesRead));
                }
              },
            ),
          ),
          (server) => Effect.promise(() => server.close()),
        );
        const bridge = yield* ClaudeVilleBridge.make({ baseUrl: server.url, pushEnabled: false });
        const input = { threadId: ThreadId.make("test-thread") };
        assert.deepEqual(yield* bridge.focus(input), { ok: true, status: "focused" });
        assert.deepEqual(requests, [
          {
            authorization: `Bearer ${NodeFS.readFileSync(bridge.tokenPath, "utf8").trim()}`,
            body: JSON.stringify({ sessionId: input.threadId, threadId: input.threadId }),
          },
        ]);

        observeRejectedSocket = true;
        const rejected = yield* bridge
          .focus(input)
          .pipe(Effect.provideService(HostProcess.UserId, uid + 1));
        assert.equal(rejected.status, "unreachable");
        assert.equal(yield* Effect.promise(() => rejectedSocketBytes.promise), 0);
        assert.lengthOf(requests, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            FetchHttpClient.layer,
            configTest("hobotnica-bridge-peer-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "creates a 0600 bridge token file, handles focus responses, targets most recently focused window, and protects POST /api/cockpit/focus",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const focusRequests: Array<{
          readonly url: string;
          readonly auth: string | undefined;
          readonly body: unknown;
        }> = [];
        let focusStatus = 200;
        let focusResponseBody: Record<string, unknown> | null = null;
        let focusResponse: Response | undefined;
        let focusFailNetwork = false;

        const mockHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (focusFailNetwork) {
              return yield* new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request }),
              });
            }
            const rawBody =
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : undefined;
            focusRequests.push({
              url: request.url,
              auth: request.headers.authorization,
              body: rawBody,
            });
            return HttpClientResponse.fromWeb(
              request,
              focusResponse ??
                new Response(JSON.stringify(focusResponseBody ?? { ok: focusStatus === 200 }), {
                  status: focusStatus,
                  headers: { "content-type": "application/json" },
                }),
            );
          }),
        );

        const bridge = yield* ClaudeVilleBridge.make({ pushEnabled: false }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
        );
        const uiCommands = yield* CockpitUiCommandHub.make;

        // Verify 0600 token file was created inside isolated config.secretsDir
        const expectedTokenPath = NodePath.join(
          config.secretsDir,
          ClaudeVilleBridge.CLAUDEVILLE_TOKEN_FILENAME,
        );
        assert.equal(bridge.tokenPath, expectedTokenPath);
        const stat = NodeFS.statSync(expectedTokenPath);
        assert.equal(stat.mode & 0o777, 0o600);
        const diskToken = NodeFS.readFileSync(expectedTokenPath, "utf8").trim();
        assert.isTrue(diskToken.length >= 32);
        assert.isTrue(yield* bridge.verifyBridgeToken(diskToken));
        assert.isFalse(yield* bridge.verifyBridgeToken("wrong-token"));

        // Startup must degrade only the optional bridge to disabled mode (with a logged error)
        // when pre-existing token files are unsafe (0644 permissions, symlink, directory).
        const unsafeBase = NodePath.join(config.secretsDir, "unsafe-token-cases");
        NodeFS.mkdirSync(unsafeBase, { recursive: true });
        const looseTokenPath = NodePath.join(unsafeBase, "loose-token");
        NodeFS.writeFileSync(looseTokenPath, "secret-token-loose\n", { mode: 0o644 });
        NodeFS.chmodSync(looseTokenPath, 0o644);

        const symlinkTargetPath = NodePath.join(unsafeBase, "symlink-target");
        NodeFS.writeFileSync(symlinkTargetPath, "secret-token-target\n", { mode: 0o600 });
        NodeFS.chmodSync(symlinkTargetPath, 0o600);
        const symlinkTokenPath = NodePath.join(unsafeBase, "symlink-token");
        NodeFS.symlinkSync(symlinkTargetPath, symlinkTokenPath);

        const dirTokenPath = NodePath.join(unsafeBase, "dir-token");
        NodeFS.mkdirSync(dirTokenPath, { mode: 0o700 });

        for (const unsafeCase of [
          {
            tokenPath: looseTokenPath,
            candidateToken: "secret-token-loose",
            expectedReason: "0600",
          },
          {
            tokenPath: symlinkTokenPath,
            candidateToken: "secret-token-target",
            expectedReason: "symlink",
          },
          {
            tokenPath: dirTokenPath,
            candidateToken: "secret-token-dir",
            expectedReason: "regular file",
          },
        ]) {
          const loggedErrors: Array<string> = [];
          const captureLogger = Logger.make(({ logLevel, message }) => {
            if (logLevel === "Error") {
              loggedErrors.push(
                Array.isArray(message) ? message.map(String).join(" ") : String(message),
              );
            }
          });
          const requestCountBefore = focusRequests.length;
          const disabledBridge = yield* ClaudeVilleBridge.make({
            tokenPath: unsafeCase.tokenPath,
            pushEnabled: true,
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, mockHttpClient),
            Effect.provide(Logger.layer([captureLogger], { mergeWithExisting: false })),
          );
          assert.equal(disabledBridge.mode, "disabled");
          assert.isTrue(
            loggedErrors.some(
              (entry) =>
                entry.includes(unsafeCase.tokenPath) && entry.includes(unsafeCase.expectedReason),
            ),
          );
          assert.isFalse(yield* disabledBridge.verifyBridgeToken(unsafeCase.candidateToken));
          const disabledFocus = yield* disabledBridge.focus({ threadId: ThreadId.make("t-1") });
          assert.equal(disabledFocus.ok, false);
          assert.equal(disabledFocus.status, "unreachable");
          assert.deepStrictEqual(yield* disabledBridge.getPortraitStatus({ force: true }), {
            available: false,
            assetVersion: null,
            bridgeConfigured: false,
          });
          assert.deepStrictEqual(yield* disabledBridge.fetchPortrait({ provider: "claude" }), {
            status: "unreachable",
          });
          assert.equal(focusRequests.length, requestCountBefore);
        }

        // claudeville.focus -> 200 focused (normalized provider), 200 focused:false -> unreachable, 404 rejected, 307 unreachable, network error unreachable
        const okRes = yield* bridge.focus({
          threadId: ThreadId.make("t-1"),
          mode: "follow",
          nativeSessionId: "native-1",
          provider: "claudeAgent",
        });
        assert.deepStrictEqual(okRes, { ok: true, status: "focused" });
        assert.equal(focusRequests[0]?.url, "http://127.0.0.1:4000/api/focus");
        assert.equal(focusRequests[0]?.auth, `Bearer ${diskToken}`);
        assert.equal((focusRequests[0]?.body as Record<string, unknown>)?.provider, "claude");
        assert.equal((focusRequests[0]?.body as Record<string, unknown>)?.mode, "follow");

        focusResponseBody = { ok: true, focused: false };
        const noConnectedWindowRes = yield* bridge.focus({ threadId: ThreadId.make("t-1") });
        assert.deepStrictEqual(noConnectedWindowRes, {
          ok: false,
          status: "unreachable",
          detail: "No ClaudeVille window is connected.",
        });
        focusResponseBody = null;

        for (const contentLength of [undefined, "65537"]) {
          let pulls = 0;
          let cancelled = false;
          const body = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulls += 1;
                if (pulls === 1) controller.enqueue(new Uint8Array(65_536));
                else if (pulls === 2) controller.enqueue(new Uint8Array(1));
                else controller.close();
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          );
          focusResponse = new Response(body, {
            headers: contentLength === undefined ? {} : { "content-length": contentLength },
          });
          assert.equal(
            (yield* bridge.focus({ threadId: ThreadId.make("t-1") })).status,
            "unreachable",
          );
          assert.equal(pulls, contentLength === undefined ? 2 : 0);
          if (contentLength === undefined) assert.isTrue(cancelled);
        }
        focusResponse = new Response(null, { status: 204 });
        assert.deepEqual(yield* bridge.focus({ threadId: ThreadId.make("t-1") }), {
          ok: true,
          status: "focused",
        });
        focusResponse = undefined;

        focusStatus = 307;
        const redirectRes = yield* bridge.focus({ threadId: ThreadId.make("t-1") });
        assert.equal(redirectRes.ok, false);
        assert.equal(redirectRes.status, "unreachable");

        focusStatus = 404;
        const rejectedRes = yield* bridge.focus({ threadId: ThreadId.make("t-1") });
        assert.equal(rejectedRes.ok, false);
        assert.equal(rejectedRes.status, "rejected");

        focusFailNetwork = true;
        const unreachableRes = yield* bridge.focus({ threadId: ThreadId.make("t-1") });
        assert.equal(unreachableRes.ok, false);
        assert.equal(unreachableRes.status, "unreachable");

        const ownerToken = "fixture-owner-token";
        const threadId = ThreadId.make("owner-thread");
        const provider = ProviderInstanceId.make("codex");
        const now = yield* DateTime.now;
        const thread: OrchestrationV2AppThread = {
          id: threadId,
          projectId: ProjectId.make("focus-project"),
          title: "Focus target",
          providerInstanceId: provider,
          modelSelection: { instanceId: provider, model: "test" },
          createdBy: "user",
          creationSource: "web",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledAt: null,
          settledOverride: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        const routeLayer = layerCockpitFocusRoute.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig.ServerConfig, { ...config, port: 3873 }),
              Layer.succeed(ClaudeVilleBridge.ClaudeVilleBridge, bridge),
              Layer.succeed(CockpitUiCommandHub.CockpitUiCommandHub, uiCommands),
              Layer.mock(LocalAuth.LocalAuth)({
                verifyOwnerToken: (token) => Effect.succeed(token === ownerToken),
              }),
              Layer.mock(ProjectionStoreV2)({
                findThread: (id) =>
                  Effect.succeed(
                    id === threadId
                      ? thread
                      : id === "deleted-thread"
                        ? { ...thread, id, deletedAt: now }
                        : null,
                  ),
              }),
            ),
          ),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const ownerRequest = (
          body: string | ReadableStream<Uint8Array>,
          headers: Record<string, string> = {},
        ) =>
          Effect.promise(() =>
            handler(
              new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
                method: "POST",
                headers: {
                  host: "127.0.0.1:3873",
                  authorization: `Bearer ${ownerToken}`,
                  ...headers,
                },
                body,
                duplex: "half",
              }),
            ),
          );
        const ownerBody = JSON.stringify({ threadId });
        assert.equal((yield* ownerRequest(ownerBody, { cookie: "other=1" })).status, 403);
        assert.equal(
          (yield* ownerRequest(ownerBody, { authorization: "Bearer mcp_fixture" })).status,
          401,
        );
        for (const missing of ["missing-thread", "deleted-thread"]) {
          assert.equal((yield* ownerRequest(JSON.stringify({ threadId: missing }))).status, 404);
        }
        const largeBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(8192));
            controller.enqueue(new Uint8Array(1));
            controller.close();
          },
        });
        assert.equal((yield* ownerRequest(largeBody)).status, 413);
        assert.equal((yield* ownerRequest(ownerBody, { "content-length": "8193" })).status, 413);

        const guestQueue = yield* Queue.unbounded<CockpitUiCommand>();
        const guest = yield* uiCommands.subscribe({ windowId: "win-1", visible: true }).pipe(
          Stream.runForEach((cmd) => Queue.offer(guestQueue, cmd)),
          Effect.forkScoped,
        );
        yield* TestClock.adjust(1);
        assert.isFalse(
          yield* uiCommands.markWindowPresence(Symbol(), {
            windowId: "win-1",
            visible: true,
            focused: true,
          }),
        );
        const ownerMiss = yield* ownerRequest(ownerBody);
        assert.equal(ownerMiss.status, 202);
        assert.equal(ownerMiss.headers.get("cache-control"), "no-store");
        assert.deepEqual(yield* Effect.promise(() => ownerMiss.json()), {
          ok: true,
          delivered: false,
        });
        assert.equal(yield* Queue.size(guestQueue), 0);
        yield* Fiber.interrupt(guest);

        // 1. Non-loopback Host -> 421
        const badHost = yield* Effect.promise(() =>
          handler(
            new Request(`http://evil.example${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "evil.example:3873",
                authorization: `Bearer ${diskToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-1" }),
            }),
          ),
        );
        assert.equal(badHost.status, 421);

        // 2. Cross-origin Origin -> 403
        const badOrigin = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                origin: "https://evil.example",
                authorization: `Bearer ${diskToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-1" }),
            }),
          ),
        );
        assert.equal(badOrigin.status, 403);

        // 3a. Cookie auth without Origin -> 403 from LoopbackGuard
        const cookieNoOrigin = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                cookie: "hobotnica_session=fake-cookie",
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-1" }),
            }),
          ),
        );
        assert.equal(cookieNoOrigin.status, 403);

        // 3b. Even a same-origin cookie request is forbidden.
        const unauth = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                origin: "http://127.0.0.1:3873",
                cookie: "hobotnica_session=fake-cookie",
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-1" }),
            }),
          ),
        );
        assert.equal(unauth.status, 403);

        // 4. Invalid body -> 400
        const badBody = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                authorization: `Bearer ${diskToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ wrong: 123 }),
            }),
          ),
        );
        assert.equal(badBody.status, 400);

        // 5. Valid request with NO connected cockpit window -> 202 delivered:false (ephemeral, no replay!)
        const noWindow = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                authorization: `Bearer ${diskToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-missed" }),
            }),
          ),
        );
        assert.equal(noWindow.status, 202);
        assert.deepStrictEqual(yield* Effect.promise(() => noWindow.json()), {
          ok: true,
          delivered: false,
        });

        // Only a visible owner window is eligible for an owner focus request.
        const win1Queue = yield* Queue.unbounded<CockpitUiCommand>();
        const win2Queue = yield* Queue.unbounded<CockpitUiCommand>();
        const ownerConnection = Symbol();
        const f1 = yield* uiCommands
          .subscribe({ windowId: "win-1", ownerConnection, focused: true })
          .pipe(
            Stream.runForEach((cmd) => Queue.offer(win1Queue, cmd)),
            Effect.forkScoped,
          );
        yield* TestClock.adjust(10);
        const secondConnection = Symbol();
        const f2 = yield* uiCommands
          .subscribe({ windowId: "win-2", ownerConnection: secondConnection, visible: false })
          .pipe(
            Stream.runForEach((cmd) => Queue.offer(win2Queue, cmd)),
            Effect.forkScoped,
          );
        yield* TestClock.adjust(10);

        // Reconnecting a visible background window must not steal focus.
        const reconnected = yield* uiCommands
          .subscribe({
            windowId: "win-3",
            ownerConnection: Symbol(),
            visible: true,
            focused: false,
          })
          .pipe(
            Stream.runForEach((cmd) => Queue.offer(win2Queue, cmd)),
            Effect.forkScoped,
          );
        yield* TestClock.adjust(0);
        assert.equal((yield* ownerRequest(ownerBody)).status, 200);
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(win2Queue), 0);
        yield* Queue.take(win1Queue);
        yield* Fiber.interrupt(reconnected);

        const hidden = { windowId: "win-1", visible: false, focused: false };
        assert.isTrue(yield* uiCommands.markWindowPresence(ownerConnection, hidden));
        assert.equal((yield* ownerRequest(ownerBody)).status, 202);
        assert.isTrue(
          yield* uiCommands.markWindowPresence(ownerConnection, {
            ...hidden,
            visible: true,
            focused: true,
          }),
        );
        const ownerHit = yield* ownerRequest(ownerBody);
        assert.equal(ownerHit.status, 200);
        assert.deepEqual(yield* Effect.promise(() => ownerHit.json()), {
          ok: true,
          delivered: true,
        });
        const ownerCommand = yield* Queue.take(win1Queue);
        assert(ownerCommand.type === "focus");
        assert.equal(ownerCommand.threadId, threadId);

        assert.isTrue(
          yield* uiCommands.markWindowPresence(secondConnection, {
            windowId: "win-2",
            visible: true,
            focused: true,
          }),
        );
        const delivered = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                authorization: `Bearer ${diskToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                threadId: "thread-live",
                subagentId: "sub-42",
                childThreadId: "thread-child-42",
              }),
            }),
          ),
        );
        assert.equal(delivered.status, 200);
        assert.deepStrictEqual(yield* Effect.promise(() => delivered.json()), {
          ok: true,
          delivered: true,
        });
        yield* TestClock.adjust(0);

        assert.equal(yield* Queue.size(win1Queue), 0);
        const received = yield* Queue.take(win2Queue);
        assert(received.type === "focus");
        assert.equal(received.threadId, "thread-live");
        assert.equal(received.subagentId, "sub-42");
        assert.equal(received.childThreadId, "thread-child-42");

        // Mark win-1 as most recently focused -> next focus targets win-1!
        yield* TestClock.adjust(50);
        assert.isTrue(
          yield* uiCommands.markWindowPresence(ownerConnection, {
            windowId: "win-1",
            visible: true,
            focused: true,
          }),
        );
        assert.isFalse(
          yield* uiCommands.markWindowPresence(ownerConnection, {
            windowId: "win-2",
            visible: false,
            focused: false,
          }),
        );
        const focusDispatch = yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(HyprlandFocus, "triggerHyprlandFocus")),
          (spy) =>
            Effect.sync(() => {
              spy.mockRestore();
            }),
        );
        const focusRequestsBeforeCallback = focusRequests.length;
        const deliveredToWin1 = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                authorization: `Bearer ${diskToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-focused-win1", mode: "follow" }),
            }),
          ),
        );
        assert.equal(deliveredToWin1.status, 200);
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(win2Queue), 0);
        const followed = yield* Queue.take(win1Queue);
        assert(followed.type === "focus");
        assert.equal(followed.threadId, "thread-focused-win1");
        assert.equal(followed.mode, "follow");
        assert.equal(focusRequests.length, focusRequestsBeforeCallback);
        assert.equal(focusDispatch.mock.calls.length, 0);

        // 7. Live 0600 token-file revocation: loosening perms, replacing with symlink, or deleting file immediately invalidates verifyBridgeToken & POST /api/cockpit/focus!
        NodeFS.chmodSync(expectedTokenPath, 0o644);
        assert.isFalse(yield* bridge.verifyBridgeToken(diskToken));
        const loosePermsFocus = yield* Effect.promise(() =>
          handler(
            new Request(`http://127.0.0.1:3873${COCKPIT_FOCUS_PATH}`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3873",
                authorization: `Bearer ${diskToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ threadId: "thread-revoked-perms" }),
            }),
          ),
        );
        assert.equal(loosePermsFocus.status, 401);

        // Restoring 0600 restores live verification cleanly.
        NodeFS.chmodSync(expectedTokenPath, 0o600);
        assert.isTrue(yield* bridge.verifyBridgeToken(diskToken));

        // Replacing token file with a symlink (even pointing to a 0600 copy with the same token) immediately revokes auth.
        const copyTokenPath = NodePath.join(config.secretsDir, "token-copy");
        NodeFS.writeFileSync(copyTokenPath, `${diskToken}\n`, { mode: 0o600 });
        NodeFS.chmodSync(copyTokenPath, 0o600);
        NodeFS.unlinkSync(expectedTokenPath);
        NodeFS.symlinkSync(copyTokenPath, expectedTokenPath);
        assert.isFalse(yield* bridge.verifyBridgeToken(diskToken));

        // Removing the token file completely immediately revokes auth.
        NodeFS.unlinkSync(expectedTokenPath);
        assert.isFalse(yield* bridge.verifyBridgeToken(diskToken));

        yield* Fiber.interrupt(f1);
        yield* Fiber.interrupt(f2);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-test-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "serializes heartbeat and telemetry and skips snapshot reads during ingest backoff",
    () =>
      Effect.gen(function* () {
        const frames = yield* Queue.unbounded<OrchestrationV2SubagentTelemetryFrame>();
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const entries = [makeEntry(1)];
        const reads = vi.fn(() => Effect.succeed(entries));
        const hub = yield* SubagentActivityHub.make();
        const sequences: number[] = [];
        const client = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON bytes");
            sequences.push(JSON.parse(new TextDecoder().decode(request.body.body)).seq);
            const initial = sequences.length === 1;
            if (initial) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({}, { status: initial ? 503 : 200 }),
            );
          }),
        );
        yield* ClaudeVilleBridge.make({
          pushEnabled: true,
          heartbeatIntervalMs: 500,
          pushTimeoutMs: 5000,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(SubagentActivityHub.SubagentActivityHub, {
            ...hub,
            getSnapshot: reads,
            subscribeBridge: () => Stream.fromQueue(frames),
          }),
        );
        yield* Queue.offer(frames, { type: "snapshot", entries, serverTimeMs: 0 });
        yield* Deferred.await(started);
        yield* TestClock.adjust(500);
        assert.deepEqual(sequences, [1]);
        yield* Deferred.succeed(release, undefined);
        yield* TestClock.adjust(0);
        yield* Queue.offer(frames, { type: "upsert", entries, serverTimeMs: 600 });
        yield* TestClock.adjust(1000);
        assert.equal(reads.mock.calls.length, 0);
        assert.deepEqual(sequences, [1]);
        yield* TestClock.adjust(500);
        assert.equal(reads.mock.calls.length, 1);
        assert.deepEqual(sequences, [1, 2]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-serial-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "pushes Level 0.5 hooks (sessionId, normalized provider, ingest token header, retry until 2xx), recovers full snapshot when ClaudeVille starts late, filters provider_native, re-snapshots on bootId change, and drops to heartbeat when wsClients === 0",
    () =>
      Effect.gen(function* () {
        const hub = yield* SubagentActivityHub.make({ bridgeThrottleMs: 100 });
        const posted: Array<{
          readonly pathname: string;
          readonly headers: Record<string, string | undefined>;
          readonly body: Record<string, unknown>;
          readonly status: number;
        }> = [];
        let bootId = "boot-A";
        let wsClients = 1;
        let ingestOnline = false;
        let hookStatus = 503;

        const mockHttpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            const rawBody =
              request.body._tag === "Uint8Array"
                ? (JSON.parse(new TextDecoder().decode(request.body.body)) as Record<
                    string,
                    unknown
                  >)
                : {};
            const headers = {
              authorization: request.headers.authorization,
              "x-claudeville-ingest-token": request.headers["x-claudeville-ingest-token"],
            };
            if (url.pathname === "/api/ingest/hook") {
              const status = hookStatus;
              posted.push({ pathname: url.pathname, headers, body: rawBody, status });
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ ok: status === 200 }), {
                  status,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (!ingestOnline) {
              posted.push({ pathname: url.pathname, headers, body: rawBody, status: 503 });
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ ok: false }), {
                  status: 503,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            posted.push({ pathname: url.pathname, headers, body: rawBody, status: 200 });
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ ok: true, claudevilleBootId: bootId, wsClients }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );

        const bridge = yield* ClaudeVilleBridge.make({
          pushEnabled: true,
          heartbeatIntervalMs: 5_000,
          instanceId: "env-push-1",
          bootId: "hobotnica-boot-1",
          mode: "dev",
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
          Effect.provideService(SubagentActivityHub.SubagentActivityHub, hub),
        );
        const diskToken = NodeFS.readFileSync(bridge.tokenPath, "utf8").trim();

        // Initial snapshot attempt fails because ClaudeVille is NOT up yet!
        yield* TestClock.adjust(0);
        assert.equal(
          posted.filter(
            (req) =>
              req.pathname === "/api/ingest/hobotnica" &&
              req.body.type === "snapshot" &&
              req.status === 503,
          ).length,
          1,
        );

        const threadId = ThreadId.make("thread-push-1");
        const childAppId = ThreadId.make("thread-child-app-1");
        const now = DateTime.makeUnsafe("2026-11-27T02:00:00.000Z");

        // Assign nativeSessionId + open operator-facing approval while hook endpoint returns 503 -> hook MUST NOT be marked notified!
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-1"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId,
          event: {
            type: "provider_thread.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            providerThread: {
              id: ProviderThreadId.make("pt-push-1"),
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              providerSessionId: ProviderSessionId.make("ps-1"),
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "claude-native-sess-99",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-1"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId,
          event: {
            type: "runtime_request.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            threadId,
            runtimeRequest: {
              id: RuntimeRequestId.make("rreq-hook-1"),
              nodeId: NodeId.make("node-root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps-1"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        });

        // While initial snapshot failed and bridge is in backoff (t=0 < nextRetryAtMs=2000),
        // upserts MUST NOT hammer /api/ingest/hook!
        yield* TestClock.adjust(0);
        assert.equal(posted.filter((req) => req.pathname === "/api/ingest/hook").length, 0);

        // Now ingest comes online while /api/ingest/hook still returns 503 -> hook is attempted once at heartbeat,
        // NOT marked notified, and respects hook backoff on subsequent upserts until retry succeeds!
        ingestOnline = true;
        yield* TestClock.adjust(5_000);

        const failedHookCalls = posted.filter(
          (req) => req.pathname === "/api/ingest/hook" && req.status === 503,
        );
        assert.equal(failedHookCalls.length, 1);

        const recoveredSnapshots = posted.filter(
          (req) =>
            req.pathname === "/api/ingest/hobotnica" &&
            req.body.type === "snapshot" &&
            req.status === 200,
        );
        assert.isAtLeast(recoveredSnapshots.length, 1);
        const firstOkSnapshot = recoveredSnapshots[0]!;
        assert.equal(firstOkSnapshot.body.instanceId, "env-push-1");
        assert.equal(firstOkSnapshot.body.bootId, "hobotnica-boot-1");
        assert.equal(firstOkSnapshot.body.mode, "dev");
        assert.isAbove(Number(firstOkSnapshot.body.seq), 0);
        const snapshotAgents = firstOkSnapshot.body.agents as ReadonlyArray<
          Record<string, unknown>
        >;
        assert.equal(snapshotAgents.length, 1);
        assert.equal(snapshotAgents[0]?.turnState, "awaiting_input");

        // Now /api/ingest/hook recovers (200) -> next heartbeat after hook backoff retries and delivers exact Level 0.5 payload!
        hookStatus = 200;
        yield* TestClock.adjust(5_000);

        const succeededHooks = posted.filter(
          (req) => req.pathname === "/api/ingest/hook" && req.status === 200,
        );
        assert.equal(succeededHooks.length, 1);
        const hookBody = succeededHooks[0]?.body;
        assert.equal(hookBody?.provider, "claude");
        assert.equal(hookBody?.sessionId, "claude-native-sess-99");
        assert.isUndefined(hookBody?.session_id);
        assert.equal(hookBody?.kind, "PermissionRequest");
        assert.equal(hookBody?.tool, "Approval");
        assert.isNumber(hookBody?.ts);
        assert.isString(hookBody?.message);
        assert.isAbove(String(hookBody?.message).length, 0);
        assert.deepStrictEqual(hookBody?.input, { message: hookBody?.message });
        assert.equal(hookBody?.threadId, threadId);
        assert.equal(hookBody?.subagentId, threadId);
        assert.equal(succeededHooks[0]?.headers["x-claudeville-ingest-token"], diskToken);

        // User-input prompt emits kind: "Notification" and tool: "Prompt" (when no activeToolName)
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-1"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId,
          event: {
            type: "runtime_request.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            threadId,
            runtimeRequest: {
              id: RuntimeRequestId.make("rreq-hook-q-1"),
              nodeId: NodeId.make("node-root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps-1"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        });
        yield* TestClock.adjust(200);
        const notificationHooks = posted.filter(
          (req) =>
            req.pathname === "/api/ingest/hook" &&
            req.status === 200 &&
            req.body.kind === "Notification",
        );
        assert.equal(notificationHooks.length, 1);
        assert.equal(notificationHooks[0]?.body.tool, "Prompt");
        assert.deepStrictEqual(notificationHooks[0]?.body.input, {
          message: notificationHooks[0]?.body.message,
        });

        // Resolving rreq-hook-1 immediately emits a PostToolUse resolution hook so ClaudeVille clears the wait bell!
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-1"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId,
          event: {
            type: "runtime_request.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            threadId,
            runtimeRequest: {
              id: RuntimeRequestId.make("rreq-hook-1"),
              nodeId: NodeId.make("node-root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "resolved",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps-1"),
              },
              createdAt: now,
              resolvedAt: now,
            },
          },
        });
        yield* TestClock.adjust(200);
        const resolutionHooks = posted.filter(
          (req) =>
            req.pathname === "/api/ingest/hook" &&
            req.status === 200 &&
            req.body.kind === "PostToolUse",
        );
        assert.equal(resolutionHooks.length, 1);
        assert.equal(resolutionHooks[0]?.body.provider, "claude");
        assert.equal(resolutionHooks[0]?.body.sessionId, "claude-native-sess-99");
        assert.isNumber(resolutionHooks[0]?.body.ts);

        // GLM ("acpRegistry" + glm instanceId -> "zai") and non-GLM ACP ("acpRegistry" + grok -> "acpregistry")
        // BOTH skip Level 0.5 /api/ingest/hook (strict allowlist: claude/codex/antigravity only) and ride Level 1!
        const glmThreadId = ThreadId.make("thread-glm-1");
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-glm-1"),
          providerInstanceId: ProviderInstanceId.make("acpRegistry_glm"),
          threadId: glmThreadId,
          event: {
            type: "provider_thread.updated",
            driver: ProviderDriverKind.make("acpRegistry"),
            providerThread: {
              id: ProviderThreadId.make("pt-glm-1"),
              driver: ProviderDriverKind.make("acpRegistry"),
              providerInstanceId: ProviderInstanceId.make("acpRegistry_glm"),
              providerSessionId: ProviderSessionId.make("ps-glm-1"),
              appThreadId: glmThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("acpRegistry"),
                nativeId: "glm-native-sess-1",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-glm-1"),
          providerInstanceId: ProviderInstanceId.make("acpRegistry_glm"),
          threadId: glmThreadId,
          event: {
            type: "runtime_request.updated",
            driver: ProviderDriverKind.make("acpRegistry"),
            threadId: glmThreadId,
            runtimeRequest: {
              id: RuntimeRequestId.make("rreq-glm-1"),
              nodeId: NodeId.make("node-glm-root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps-glm-1"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        });

        const grokAcpThreadId = ThreadId.make("thread-grok-acp-1");
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-grok-1"),
          providerInstanceId: ProviderInstanceId.make("acpRegistry_grok"),
          threadId: grokAcpThreadId,
          event: {
            type: "provider_thread.updated",
            driver: ProviderDriverKind.make("acpRegistry"),
            providerThread: {
              id: ProviderThreadId.make("pt-grok-1"),
              driver: ProviderDriverKind.make("acpRegistry"),
              providerInstanceId: ProviderInstanceId.make("acpRegistry_grok"),
              providerSessionId: ProviderSessionId.make("ps-grok-1"),
              appThreadId: grokAcpThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("acpRegistry"),
                nativeId: "grok-native-sess-1",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-grok-1"),
          providerInstanceId: ProviderInstanceId.make("acpRegistry_grok"),
          threadId: grokAcpThreadId,
          event: {
            type: "runtime_request.updated",
            driver: ProviderDriverKind.make("acpRegistry"),
            threadId: grokAcpThreadId,
            runtimeRequest: {
              id: RuntimeRequestId.make("rreq-grok-1"),
              nodeId: NodeId.make("node-grok-root"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps-grok-1"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        });

        yield* TestClock.adjust(200);
        assert.equal(
          posted.filter(
            (req) =>
              req.pathname === "/api/ingest/hook" &&
              (req.body.sessionId === "glm-native-sess-1" ||
                req.body.sessionId === "grok-native-sess-1"),
          ).length,
          0,
        );
        const level1DeltaAgents = posted
          .filter((req) => req.pathname === "/api/ingest/hobotnica" && req.body.type === "delta")
          .flatMap((req) => (req.body.upserts as ReadonlyArray<Record<string, unknown>>) ?? []);
        const glmLevel1Agents = level1DeltaAgents.filter(
          (agent) => agent.owningThreadId === glmThreadId,
        );
        assert.isAtLeast(glmLevel1Agents.length, 1);
        assert.equal(glmLevel1Agents.at(-1)?.provider, "zai");
        assert.equal(glmLevel1Agents.at(-1)?.providerDriver, "acpRegistry");

        const grokLevel1Agents = level1DeltaAgents.filter(
          (agent) => agent.owningThreadId === grokAcpThreadId,
        );
        assert.isAtLeast(grokLevel1Agents.length, 1);
        assert.equal(grokLevel1Agents.at(-1)?.provider, "acpregistry");

        // Another heartbeat tick does NOT re-send already-acknowledged hooks or resolved PostToolUse!
        const okHookCountBeforeHeartbeat = posted.filter(
          (req) => req.pathname === "/api/ingest/hook" && req.status === 200,
        ).length;
        yield* TestClock.adjust(5_000);
        assert.equal(
          posted.filter((req) => req.pathname === "/api/ingest/hook" && req.status === 200).length,
          okHookCountBeforeHeartbeat,
        );

        // Emit a provider_native subagent -> MUST be excluded from bridge deltas!
        const postedBeforeNative = posted.length;
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-1"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId,
          runId: RunId.make("run-push-1"),
          event: {
            type: "subagent.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            subagent: {
              id: NodeId.make("sub-native-excluded"),
              threadId,
              runId: RunId.make("run-push-1"),
              parentNodeId: NodeId.make("node-root"),
              origin: "provider_native",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Native internal child",
              title: "Native child",
              model: "claude-sonnet-4-5",
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
        });
        yield* TestClock.adjust(200);
        assert.equal(
          posted
            .slice(postedBeforeNative)
            .filter((req) => req.pathname === "/api/ingest/hobotnica" && req.body.type === "delta")
            .length,
          0,
        );

        // Simulate ClaudeVille restart (new claudevilleBootId) on an app_owned delegate -> triggers fresh snapshot!
        const snapshotCountBeforeRestart = posted.filter(
          (req) =>
            req.pathname === "/api/ingest/hobotnica" &&
            req.body.type === "snapshot" &&
            req.status === 200,
        ).length;
        bootId = "boot-B";
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-1"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId,
          runId: RunId.make("run-push-1"),
          event: {
            type: "subagent.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            subagent: {
              id: NodeId.make("sub-push-app-1"),
              threadId,
              runId: RunId.make("run-push-1"),
              parentNodeId: NodeId.make("node-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              providerThreadId: null,
              childThreadId: childAppId,
              nativeTaskRef: null,
              prompt: "Check logs",
              title: "Log checker",
              model: "claude-sonnet-4-5",
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
        });
        yield* TestClock.adjust(0);
        const snapshotCountAfterRestart = posted.filter(
          (req) =>
            req.pathname === "/api/ingest/hobotnica" &&
            req.body.type === "snapshot" &&
            req.status === 200,
        ).length;
        assert.isAbove(snapshotCountAfterRestart, snapshotCountBeforeRestart);

        // Verify strictly monotonic seq across all /api/ingest/hobotnica envelopes!
        const ingestSeqs = posted
          .filter((req) => req.pathname === "/api/ingest/hobotnica")
          .map((req) => Number(req.body.seq));
        for (let i = 1; i < ingestSeqs.length; i += 1) {
          assert.isAbove(ingestSeqs[i]!, ingestSeqs[i - 1]!);
        }

        // Report wsClients = 0 -> drops delta pushes and sends heartbeat only
        wsClients = 0;
        yield* TestClock.adjust(5_000);
        const postedBeforeZeroClients = posted.length;
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-1"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId,
          runId: RunId.make("run-push-1"),
          event: {
            type: "subagent.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            subagent: {
              id: NodeId.make("sub-push-app-2"),
              threadId,
              runId: RunId.make("run-push-1"),
              parentNodeId: NodeId.make("node-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              providerThreadId: null,
              childThreadId: ThreadId.make("thread-child-app-2"),
              nativeTaskRef: null,
              prompt: "Silent while no viewers",
              title: "Silent worker",
              model: "claude-sonnet-4-5",
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
        });
        yield* TestClock.adjust(200);
        const deltaCallsAfterZeroClients = posted
          .slice(postedBeforeZeroClients)
          .filter((req) => req.pathname === "/api/ingest/hobotnica" && req.body.type === "delta");
        assert.equal(deltaCallsAfterZeroClients.length, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-push-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "probes portrait status with TTL/backoff, updates live status from ingest ack, validates PNG responses, and caches portraits in a bounded LRU",
    () =>
      Effect.gen(function* () {
        const makePng = (fill: number, totalBytes = 32): Uint8Array => {
          const bytes = new Uint8Array(totalBytes).fill(fill);
          bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
          return bytes;
        };

        const seenRequests: Array<{
          readonly pathname: string;
          readonly searchParams: URLSearchParams;
          readonly auth: string | undefined;
        }> = [];
        let statusMode: "ok" | "unreachable" = "ok";
        let currentAssetVersion = "v1";
        let portraitHandler: (url: URL) => Response = (url) =>
          new Response(makePng(url.searchParams.get("size") === "32" ? 0x20 : 0x40), {
            status: 200,
            headers: {
              "content-type": "image/png",
              etag: `"etag-${currentAssetVersion}-${url.searchParams.get("provider") ?? "any"}-${url.searchParams.get("agentId") ?? "none"}"`,
              "x-claudeville-asset-version": currentAssetVersion,
              "x-claudeville-sprite-id": `sprite-${url.searchParams.get("provider") ?? "default"}`,
            },
          });

        const mockHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            seenRequests.push({
              pathname: url.pathname,
              searchParams: url.searchParams,
              auth: request.headers.authorization,
            });
            if (url.pathname === "/api/portrait/status") {
              if (statusMode === "unreachable") {
                return yield* new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request }),
                });
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ available: true, assetVersion: currentAssetVersion }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                ),
              );
            }
            if (url.pathname === "/api/portrait") {
              return HttpClientResponse.fromWeb(request, portraitHandler(url));
            }
            if (url.pathname === "/api/ingest/hobotnica") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    ok: true,
                    claudevilleBootId: "boot-portrait",
                    wsClients: 1,
                    portraitApi: true,
                    assetVersion: "v-from-ingest",
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                ),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }),
        );

        // Passive reads work even when pushEnabled: false (bridgeConfigured: false).
        const bridge = yield* ClaudeVilleBridge.make({ pushEnabled: false }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
        );
        const diskToken = NodeFS.readFileSync(bridge.tokenPath, "utf8").trim();

        const firstStatus = yield* bridge.getPortraitStatus();
        assert.deepStrictEqual(firstStatus, {
          available: true,
          assetVersion: "v1",
          bridgeConfigured: false,
        });
        assert.equal(seenRequests.length, 1);
        assert.equal(seenRequests[0]?.pathname, "/api/portrait/status");
        assert.equal(seenRequests[0]?.auth, undefined);

        // Fresh cache hit within 10s makes zero extra requests; force: true bypasses the cache TTL.
        yield* TestClock.adjust(9_999);
        assert.deepStrictEqual(yield* bridge.getPortraitStatus(), firstStatus);
        assert.equal(seenRequests.length, 1);
        assert.deepStrictEqual(yield* bridge.getPortraitStatus({ force: true }), firstStatus);
        assert.equal(seenRequests.length, 2);

        // After 10s TTL expires -> re-probes; simulate unreachable and check 5s -> 10s exponential backoff.
        statusMode = "unreachable";
        yield* TestClock.adjust(10_000);
        assert.deepStrictEqual(yield* bridge.getPortraitStatus(), {
          available: false,
          assetVersion: null,
          bridgeConfigured: false,
        });
        assert.equal(seenRequests.length, 3);

        // During 5s unreachable backoff, both getPortraitStatus and fetchPortrait fail fast with 0 network calls.
        yield* TestClock.adjust(4_999);
        assert.deepStrictEqual(yield* bridge.getPortraitStatus(), {
          available: false,
          assetVersion: null,
          bridgeConfigured: false,
        });
        assert.deepStrictEqual(yield* bridge.fetchPortrait({ provider: "claude" }), {
          status: "unreachable",
        });
        assert.equal(seenRequests.length, 3);

        // At 5s -> probes again, fails, next backoff is 10s.
        yield* TestClock.adjust(1);
        assert.deepStrictEqual(yield* bridge.getPortraitStatus(), {
          available: false,
          assetVersion: null,
          bridgeConfigured: false,
        });
        assert.equal(seenRequests.length, 4);
        yield* TestClock.adjust(9_999);
        assert.deepStrictEqual(yield* bridge.getPortraitStatus(), {
          available: false,
          assetVersion: null,
          bridgeConfigured: false,
        });
        assert.equal(seenRequests.length, 4);

        // force: true bypasses the active unreachable backoff window immediately.
        statusMode = "ok";
        assert.deepStrictEqual(yield* bridge.getPortraitStatus({ force: true }), {
          available: true,
          assetVersion: "v1",
          bridgeConfigured: false,
        });
        assert.equal(seenRequests.length, 5);

        // Query validation: rejects control chars/null bytes without hitting upstream.
        const countBeforeInvalid = seenRequests.length;
        assert.deepStrictEqual(yield* bridge.fetchPortrait({ model: "claude\0bad" }), {
          status: "not_found",
        });
        assert.deepStrictEqual(yield* bridge.fetchPortrait({ agentId: "agent\r\nevil" }), {
          status: "not_found",
        });
        assert.equal(seenRequests.length, countBeforeInvalid);

        // Query normalization & bounding: provider normalized, lengths capped, size defaults to 64, NO auth header.
        const fetched = yield* bridge.fetchPortrait({
          provider: "claudeAgent",
          model: `claude-${"m".repeat(200)}`,
          effort: `high-${"e".repeat(60)}`,
          agentId: `agent-${"a".repeat(300)}`,
        });
        assert.equal(fetched.status, "ok");
        if (fetched.status === "ok") {
          assert.equal(fetched.assetVersion, "v1");
          assert.equal(fetched.spriteId, "sprite-claude");
          assert.equal(fetched.bytes.byteLength, 32);
        }
        const portraitReq = seenRequests.at(-1)!;
        assert.equal(portraitReq.pathname, "/api/portrait");
        assert.equal(portraitReq.auth, undefined);
        assert.equal(portraitReq.searchParams.get("provider"), "claude");
        assert.equal(portraitReq.searchParams.get("model")?.length, 128);
        assert.equal(portraitReq.searchParams.get("effort")?.length, 32);
        assert.equal(portraitReq.searchParams.get("agentId")?.length, 256);
        assert.equal(portraitReq.searchParams.get("size"), "64");

        // Second call with canonical equivalent params hits LRU cache (0 extra requests) within 60s TTL.
        const countBeforeCacheHit = seenRequests.length;
        const cached = yield* bridge.fetchPortrait({
          provider: "claude",
          model: `claude-${"m".repeat(200)}`,
          effort: `high-${"e".repeat(60)}`,
          agentId: `agent-${"a".repeat(300)}`,
          size: 64,
        });
        assert.equal(cached.status, "ok");
        assert.equal(seenRequests.length, countBeforeCacheHit);

        // HTTP 500 on fetchPortrait returns unreachable without poisoning the portrait cache or escalating backoff.
        portraitHandler = () => new Response("internal error", { status: 500 });
        assert.deepStrictEqual(
          yield* bridge.fetchPortrait({ provider: "codex", agentId: "err500" }),
          {
            status: "unreachable",
          },
        );
        const countAfter500 = seenRequests.length;
        // Cached portrait still serves without hitting upstream, and another uncached request is NOT blocked by backoff.
        assert.equal(
          (yield* bridge.fetchPortrait({
            provider: "claude",
            model: `claude-${"m".repeat(200)}`,
            effort: `high-${"e".repeat(60)}`,
            agentId: `agent-${"a".repeat(300)}`,
            size: 64,
          })).status,
          "ok",
        );
        assert.equal(seenRequests.length, countAfter500);
        portraitHandler = () =>
          new Response(makePng(0x33, 32), {
            status: 200,
            headers: {
              "content-type": "image/png",
              "x-claudeville-asset-version": currentAssetVersion,
            },
          });
        assert.equal(
          (yield* bridge.fetchPortrait({ provider: "codex", agentId: "after-500" })).status,
          "ok",
        );
        assert.equal(seenRequests.length, countAfter500 + 1);

        // Rejects invalid content-type, bad PNG magic bytes, empty body, and >64 KiB body; returns not_found on 404 without poisoning backoff.
        portraitHandler = () =>
          new Response("<svg></svg>", {
            status: 200,
            headers: { "content-type": "image/svg+xml" },
          });
        assert.deepStrictEqual(yield* bridge.fetchPortrait({ provider: "codex", agentId: "svg" }), {
          status: "unreachable",
        });

        portraitHandler = () =>
          new Response(new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        assert.deepStrictEqual(
          yield* bridge.fetchPortrait({ provider: "codex", agentId: "bad-magic" }),
          { status: "unreachable" },
        );

        portraitHandler = () =>
          new Response(makePng(0x11, 65_537), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        assert.deepStrictEqual(
          yield* bridge.fetchPortrait({ provider: "codex", agentId: "oversized" }),
          { status: "unreachable" },
        );

        portraitHandler = () => new Response(null, { status: 404 });
        assert.deepStrictEqual(
          yield* bridge.fetchPortrait({ provider: "codex", agentId: "missing" }),
          { status: "not_found" },
        );

        // 404 did not trigger unreachable backoff: next valid request succeeds immediately and respects LRU max 256 cap.
        portraitHandler = () =>
          new Response(makePng(0x55, 64), {
            status: 200,
            headers: {
              "content-type": "image/png",
              "x-claudeville-asset-version": currentAssetVersion,
            },
          });
        for (let i = 0; i < 260; i += 1) {
          const res = yield* bridge.fetchPortrait({ provider: "codex", agentId: `lru-${i}` });
          assert.equal(res.status, "ok");
        }
        // lru-0 was evicted (>256 entries), while lru-259 is still cached.
        const countBeforeLruCheck = seenRequests.length;
        assert.equal(
          (yield* bridge.fetchPortrait({ provider: "codex", agentId: "lru-259" })).status,
          "ok",
        );
        assert.equal(seenRequests.length, countBeforeLruCheck);
        assert.equal(
          (yield* bridge.fetchPortrait({ provider: "codex", agentId: "lru-0" })).status,
          "ok",
        );
        assert.equal(seenRequests.length, countBeforeLruCheck + 1);

        // Byte-budget cap (<= 8 MiB): 130 x 64 KiB entries (> 8 MiB) evicts the oldest even below 256 entries.
        const maxValidPng = makePng(0x77, 65_536);
        portraitHandler = () =>
          new Response(maxValidPng, {
            status: 200,
            headers: {
              "content-type": "image/png",
              "x-claudeville-asset-version": "v2",
            },
          });
        for (let i = 0; i < 130; i += 1) {
          const res = yield* bridge.fetchPortrait({ provider: "codex", agentId: `big-${i}` });
          assert.equal(res.status, "ok");
        }
        const countBeforeByteCapCheck = seenRequests.length;
        assert.equal(
          (yield* bridge.fetchPortrait({ provider: "codex", agentId: "big-129" })).status,
          "ok",
        );
        assert.equal(seenRequests.length, countBeforeByteCapCheck);
        assert.equal(
          (yield* bridge.fetchPortrait({ provider: "codex", agentId: "big-0" })).status,
          "ok",
        );
        assert.equal(seenRequests.length, countBeforeByteCapCheck + 1);

        // postIngest 200 ack with portraitApi:true + assetVersion immediately populates live portrait status with 0 /api/portrait/status probe!
        const hub = yield* SubagentActivityHub.make({ bridgeThrottleMs: 100 });
        const countBeforePushBridge = seenRequests.length;
        const pushBridge = yield* ClaudeVilleBridge.make({ pushEnabled: true }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
          Effect.provideService(SubagentActivityHub.SubagentActivityHub, hub),
        );
        yield* TestClock.adjust(0);
        const ingestBackedStatus = yield* pushBridge.getPortraitStatus();
        assert.deepStrictEqual(ingestBackedStatus, {
          available: true,
          assetVersion: "v-from-ingest",
          bridgeConfigured: true,
        });
        assert.equal(
          seenRequests
            .slice(countBeforePushBridge)
            .filter((req) => req.pathname === "/api/portrait/status").length,
          0,
        );
        // Verify zero portrait GETs carried an Authorization header, while ingest carried the bridge token.
        assert.isTrue(
          seenRequests
            .filter((req) => req.pathname.startsWith("/api/portrait"))
            .every((req) => req.auth === undefined),
        );
        assert.isTrue(
          seenRequests
            .filter((req) => req.pathname === "/api/ingest/hobotnica")
            .every((req) => req.auth === `Bearer ${diskToken}`),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-portrait-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "deduplicates concurrent portrait misses, caps status JSON body size, bounds concurrent backoff escalation, and evicts fallback portraits after TTL or ingest",
    () =>
      Effect.gen(function* () {
        const makePng = (fill: number): Uint8Array => {
          const bytes = new Uint8Array(32).fill(fill);
          bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
          return bytes;
        };

        const gate = yield* Deferred.make<void>();
        const failGate = yield* Deferred.make<void>();
        let portraitHits = 0;
        let statusBody = JSON.stringify({ available: true, assetVersion: "v1" });
        let identityMode: "fallback" | "matched" = "fallback";
        let portraitBehavior: "gated_ok" | "gated_transport_error" | "immediate_ok" = "gated_ok";

        const mockHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (url.pathname === "/api/portrait/status") {
              assert.equal(request.headers.authorization, undefined);
              return HttpClientResponse.fromWeb(
                request,
                new Response(statusBody, {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (url.pathname === "/api/portrait") {
              assert.equal(request.headers.authorization, undefined);
              portraitHits += 1;
              if (portraitBehavior === "gated_ok") {
                yield* Deferred.await(gate);
              } else if (portraitBehavior === "gated_transport_error") {
                yield* Deferred.await(failGate);
                return yield* new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request }),
                });
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(makePng(identityMode === "matched" ? 0xaa : 0x55), {
                  status: 200,
                  headers: {
                    "content-type": "image/png",
                    etag: `"${identityMode}-${portraitHits}"`,
                    "x-claudeville-asset-version": "v1",
                    "x-claudeville-identity": identityMode,
                  },
                }),
              );
            }
            if (url.pathname === "/api/ingest/hobotnica") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    ok: true,
                    claudevilleBootId: "boot-dedup",
                    wsClients: 1,
                    portraitApi: true,
                    assetVersion: "v1",
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }),
        );

        const bridge = yield* ClaudeVilleBridge.make({ pushEnabled: false }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
        );

        // 1. Oversized status JSON (>4 KiB) is rejected safely.
        statusBody = JSON.stringify({
          available: true,
          assetVersion: "v1",
          pad: "x".repeat(5_000),
        });
        assert.deepStrictEqual(yield* bridge.getPortraitStatus({ force: true }), {
          available: false,
          assetVersion: null,
          bridgeConfigured: false,
        });
        statusBody = JSON.stringify({ available: true, assetVersion: "v1" });
        assert.deepStrictEqual(yield* bridge.getPortraitStatus({ force: true }), {
          available: true,
          assetVersion: "v1",
          bridgeConfigured: false,
        });

        // 2. Concurrent identical cache misses deduplicate to 1 upstream request.
        const dedupFiber = yield* Effect.all(
          [
            bridge.fetchPortrait({ provider: "claude", agentId: "shared-agent" }),
            bridge.fetchPortrait({ provider: "claudeAgent", agentId: "shared-agent" }),
            bridge.fetchPortrait({ provider: "claude", agentId: "shared-agent", size: 64 }),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped);
        yield* TestClock.adjust(0);
        assert.equal(portraitHits, 1);
        yield* Deferred.succeed(gate, undefined);
        const dedupResults = yield* Fiber.join(dedupFiber);
        assert.equal(portraitHits, 1);
        for (const res of dedupResults) {
          assert.equal(res.status, "ok");
          if (res.status === "ok") {
            assert.equal(res.etag, '"fallback-1"');
          }
        }

        // 3. Fallback identity expires after 5s TTL and upgrades to matched (which stays cached past 5s).
        portraitBehavior = "immediate_ok";
        yield* TestClock.adjust(4_999);
        const stillFallback = yield* bridge.fetchPortrait({
          provider: "claude",
          agentId: "shared-agent",
        });
        assert.equal(portraitHits, 1);
        assert.equal(stillFallback.status, "ok");

        identityMode = "matched";
        yield* TestClock.adjust(1);
        const upgraded = yield* bridge.fetchPortrait({
          provider: "claude",
          agentId: "shared-agent",
        });
        assert.equal(portraitHits, 2);
        assert.equal(upgraded.status, "ok");
        if (upgraded.status === "ok") {
          assert.equal(upgraded.etag, '"matched-2"');
        }
        // Matched entry remains cached beyond 5s (up to 60s TTL).
        yield* TestClock.adjust(30_000);
        assert.equal(
          (yield* bridge.fetchPortrait({ provider: "claude", agentId: "shared-agent" })).status,
          "ok",
        );
        assert.equal(portraitHits, 2);

        // 4. Concurrent burst of distinct transport failures escalates backoff only once (5s, not 10s/20s).
        portraitBehavior = "gated_transport_error";
        const burstFiber = yield* Effect.all(
          [
            bridge.fetchPortrait({ provider: "codex", agentId: "burst-1" }),
            bridge.fetchPortrait({ provider: "codex", agentId: "burst-2" }),
            bridge.fetchPortrait({ provider: "codex", agentId: "burst-3" }),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkScoped);
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(failGate, undefined);
        const burstResults = yield* Fiber.join(burstFiber);
        assert.deepStrictEqual(burstResults, [
          { status: "unreachable" },
          { status: "unreachable" },
          { status: "unreachable" },
        ]);
        const hitsAfterBurst = portraitHits;
        // Still backed off at +4_999ms, but open again at +5_000ms (proving backoff did NOT double to 10s/20s).
        portraitBehavior = "immediate_ok";
        yield* TestClock.adjust(4_999);
        assert.deepStrictEqual(
          yield* bridge.fetchPortrait({ provider: "codex", agentId: "burst-recover" }),
          { status: "unreachable" },
        );
        assert.equal(portraitHits, hitsAfterBurst);
        yield* TestClock.adjust(1);
        assert.equal(
          (yield* bridge.fetchPortrait({ provider: "codex", agentId: "burst-recover" })).status,
          "ok",
        );
        assert.equal(portraitHits, hitsAfterBurst + 1);

        // 5. Successful postIngest evicts cached fallback portraits immediately.
        const hub = yield* SubagentActivityHub.make({ bridgeThrottleMs: 100 });
        const pushBridge = yield* ClaudeVilleBridge.make({
          pushEnabled: true,
          heartbeatIntervalMs: 5_000,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
          Effect.provideService(SubagentActivityHub.SubagentActivityHub, hub),
        );
        yield* TestClock.adjust(0);
        identityMode = "fallback";
        const hitsBeforeFallback = portraitHits;
        const prePush = yield* pushBridge.fetchPortrait({
          provider: "claude",
          agentId: "evict-on-ingest",
        });
        assert.equal(prePush.status, "ok");
        assert.equal(portraitHits, hitsBeforeFallback + 1);

        // Trigger a heartbeat ingest at +5_000ms? Test within <5s by pushing an upsert event into hub!
        identityMode = "matched";
        yield* hub.ingestProviderEvent({
          providerSessionId: ProviderSessionId.make("ps-evict"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId: ThreadId.make("th-evict"),
          event: {
            type: "subagent.updated",
            driver: ProviderDriverKind.make("claudeAgent"),
            subagent: subagentFixture({
              id: NodeId.make("sub-evict"),
              threadId: ThreadId.make("th-evict"),
              runId: RunId.make("run-evict"),
              parentNodeId: NodeId.make("root-evict"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              childThreadId: ThreadId.make("th-evict-child"),
              prompt: "Evict fallback test",
              title: "Evict Worker",
              model: "claude-sonnet-4-5",
              status: "running",
              startedAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
              updatedAt: DateTime.makeUnsafe("2026-11-28T00:00:00.000Z"),
            }),
          },
        });
        // Advance only 100ms (well below the 5s fallback TTL) so eviction MUST come from postIngest.
        yield* TestClock.adjust(100);
        const postPush = yield* pushBridge.fetchPortrait({
          provider: "claude",
          agentId: "evict-on-ingest",
        });
        assert.equal(portraitHits, hitsBeforeFallback + 2);
        assert.equal(postPush.status, "ok");
        if (postPush.status === "ok") {
          assert.isTrue(postPush.etag?.startsWith('"matched-'));
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-dedup-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "re-reads rotated/deleted outbound tokens, preserves custom parent dir mode, scopes GETs, and guards out-of-order portrait status & initial chunked boot change",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const customDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-custom-token-" });
        yield* fs.chmod(customDir, 0o755);
        const customTokenPath = path.join(customDir, "bridge.token");

        const seenAuthHeaders: Array<string | undefined> = [];
        const scopeClosedEvents: Array<string> = [];
        const slowProbeGate = yield* Deferred.make<void>();
        const slowProbeStarted = yield* Deferred.make<void>();
        let statusProbeCount = 0;

        const mockHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            const maybeScope = yield* Effect.serviceOption(Scope.Scope);
            if (Option.isSome(maybeScope)) {
              yield* Scope.addFinalizer(
                maybeScope.value,
                Effect.sync(() => void scopeClosedEvents.push(url.pathname)),
              );
            }
            if (url.pathname === "/api/focus") {
              seenAuthHeaders.push(request.headers["authorization"]);
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ focused: true }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (url.pathname === "/api/portrait") {
              return HttpClientResponse.fromWeb(
                request,
                new Response("not found", { status: 404 }),
              );
            }
            if (url.pathname === "/api/portrait/status") {
              const call = ++statusProbeCount;
              if (call === 1) {
                yield* Deferred.succeed(slowProbeStarted, undefined);
                yield* Deferred.await(slowProbeGate);
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ available: true, assetVersion: "v1-old" }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ available: true, assetVersion: "v2-new" }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
          }),
        );

        const bridge = yield* ClaudeVilleBridge.make({
          pushEnabled: false,
          tokenPath: customTokenPath,
        }).pipe(Effect.provideService(HttpClient.HttpClient, mockHttpClient));

        // 1. Pre-existing 0755 custom token parent directory retains mode 0755.
        const dirStat = yield* fs.stat(customDir);
        assert.equal(dirStat.mode & 0o777, 0o755);

        // 2. Rotated token is honored on outbound focus(); deleted token fails closed.
        const rotatedToken = "rotated-secret-token-value-123456";
        yield* fs.writeFileString(customTokenPath, `${rotatedToken}\n`, { mode: 0o600 });
        yield* fs.chmod(customTokenPath, 0o600);
        const focusRotated = yield* bridge.focus({ threadId: ThreadId.make("t-rot") });
        assert.equal(focusRotated.ok, true);
        assert.equal(seenAuthHeaders.at(-1), `Bearer ${rotatedToken}`);

        yield* fs.remove(customTokenPath);
        const focusDeleted = yield* bridge.focus({ threadId: ThreadId.make("t-del") });
        assert.equal(focusDeleted.ok, false);
        assert.equal(seenAuthHeaders.length, 1);

        // 3. GET requests close their HTTP scope on early returns (e.g. 404 portrait).
        const notFoundPortrait = yield* bridge.fetchPortrait({
          provider: "claude",
          agentId: "missing",
        });
        assert.equal(notFoundPortrait.status, "not_found");
        assert.include(scopeClosedEvents, "/api/portrait");

        // 4. Out-of-order force:true portrait status probes keep the newer assetVersion.
        const firstProbe = yield* Effect.forkChild(bridge.getPortraitStatus({ force: true }));
        yield* Deferred.await(slowProbeStarted);
        const secondResult = yield* bridge.getPortraitStatus({ force: true });
        assert.equal(secondResult.assetVersion, "v2-new");
        yield* Deferred.succeed(slowProbeGate, undefined);
        const firstResult = yield* Fiber.join(firstProbe);
        assert.equal(firstResult.assetVersion, "v1-old");
        const cachedStatus = yield* bridge.getPortraitStatus();
        assert.equal(cachedStatus.assetVersion, "v2-new");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-hardening-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "resends the full snapshot when ClaudeVille restarts mid-batch during the initial chunked snapshot",
    () =>
      Effect.gen(function* () {
        const postedSnapshots: Array<{ readonly snapshotId: string; readonly chunkIndex: number }> =
          [];
        let chunkCall = 0;
        const mockHttpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            if (url.pathname === "/api/ingest/hobotnica") {
              const body = JSON.parse(
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "{}",
              ) as { type?: string; snapshotId?: string; chunkIndex?: number };
              if (body.type === "snapshot") {
                chunkCall += 1;
                postedSnapshots.push({
                  snapshotId: body.snapshotId ?? "",
                  chunkIndex: body.chunkIndex ?? 0,
                });
                // Chunk 0 sees Boot A; Chunk 1 sees Boot B on the very first snapshot.
                const claudevilleBootId = chunkCall === 1 ? "boot-A" : "boot-B";
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ ok: true, claudevilleBootId, wsClients: 1 }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ ok: true, claudevilleBootId: "boot-B", wsClients: 1 }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
          }),
        );

        const hub = yield* SubagentActivityHub.make({ bridgeThrottleMs: 50 });
        const now = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");
        for (const index of [1, 2]) {
          yield* hub.ingestProviderEvent({
            providerSessionId: ProviderSessionId.make(`ps-boot-${index}`),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            threadId: ThreadId.make(`th-boot-${index}`),
            event: {
              type: "subagent.updated",
              driver: ProviderDriverKind.make("claudeAgent"),
              subagent: subagentFixture({
                id: NodeId.make(`sub-boot-${index}`),
                threadId: ThreadId.make(`th-boot-${index}`),
                runId: RunId.make(`run-boot-${index}`),
                parentNodeId: NodeId.make(`root-boot-${index}`),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                childThreadId: ThreadId.make(`th-boot-child-${index}`),
                prompt: `Prompt ${"p".repeat(120)}`,
                title: `Worker ${index} ${"w".repeat(80)}`,
                model: "claude-sonnet-4-5",
                status: "running",
                startedAt: now,
                updatedAt: now,
              }),
            },
          });
        }

        yield* ClaudeVilleBridge.make({
          pushEnabled: true,
          heartbeatIntervalMs: 1_000,
          maxChunkBytes: 700,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
          Effect.provideService(SubagentActivityHub.SubagentActivityHub, hub),
        );

        yield* TestClock.adjust(100);
        const firstSnapshotIds = new Set(postedSnapshots.map((s) => s.snapshotId));
        assert.equal(firstSnapshotIds.size, 1);
        assert.isAtLeast(postedSnapshots.length, 2);

        // Next heartbeat must resend a fresh full snapshot for Boot B because Boot A->B changed mid-batch.
        yield* TestClock.adjust(1_000);
        const allSnapshotIds = new Set(postedSnapshots.map((s) => s.snapshotId));
        assert.equal(allSnapshotIds.size, 2);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-boot-split-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.effect("pushes a replaced Chief of Staff to ClaudeVille without a new turn", () =>
    Effect.gen(function* () {
      const ingested = yield* Queue.unbounded<{
        readonly type: string;
        readonly agents?: ReadonlyArray<ClaudeVilleProtocol.ClaudeVilleAgentWirePayload>;
        readonly upserts?: ReadonlyArray<ClaudeVilleProtocol.ClaudeVilleAgentWirePayload>;
      }>();
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag !== "Uint8Array") return yield* Effect.die("Expected JSON bytes");
          yield* Queue.offer(ingested, JSON.parse(new TextDecoder().decode(request.body.body)));
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ ok: true, claudevilleBootId: "boot-A", wsClients: 1 }),
          );
        }),
      );
      const hub = yield* SubagentActivityHub.make();
      const holder = ThreadId.make("thread-chief-holder");
      const successor = ThreadId.make("thread-chief-successor");
      const now = DateTime.makeUnsafe("2026-12-30T00:00:00.000Z");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-5",
      };
      const setRole = (
        type: "thread.created" | "thread.chief-of-staff-updated",
        threadId: ThreadId,
        scope: OrchestrationV2ChiefOfStaffScope | null,
      ) =>
        hub.ingestDomainEvent({
          id: EventId.make(`evt-${type}-${threadId}-${scope}`),
          type,
          threadId,
          occurredAt: now,
          payload: threadFixture({
            id: threadId,
            projectId: ProjectId.make("project-chief"),
            title: threadId,
            modelSelection,
            createdAt: now,
            ...(scope === null ? {} : { chiefOfStaffScope: scope }),
          }),
        });
      for (const [threadId, scope] of [
        [holder, "project"],
        [successor, null],
      ] as const) {
        yield* setRole("thread.created", threadId, scope);
        const run = runFixture({
          id: RunId.make(`run-${threadId}`),
          threadId,
          userMessageId: MessageId.make(`msg-${threadId}`),
          modelSelection,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
        });
        yield* hub.ingestDomainEvent({
          id: EventId.make(`evt-${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: run,
        });
      }

      yield* ClaudeVilleBridge.make({ pushEnabled: true }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(SubagentActivityHub.SubagentActivityHub, hub),
      );
      const roles = (
        agents: ReadonlyArray<ClaudeVilleProtocol.ClaudeVilleAgentWirePayload> | undefined,
      ) => agents?.map((agent) => [agent.key, agent.chiefOfStaffScope]);
      const snapshot = yield* Queue.take(ingested);
      assert.equal(snapshot.type, "snapshot");
      assert.deepEqual(roles(snapshot.agents), [
        [holder, "project"],
        [successor, null],
      ]);

      // The clock never advances, so each delta arrives ahead of the bridge throttle and heartbeat.
      for (const [threadId, scope] of [
        [holder, null],
        [successor, "project"],
        [successor, "global"],
        [successor, null],
      ] as const) {
        yield* setRole("thread.chief-of-staff-updated", threadId, scope);
        const delta = yield* Queue.take(ingested);
        assert.equal(delta.type, "delta");
        assert.deepEqual(roles(delta.upserts), [[threadId, scope]]);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          configTest("hobotnica-bridge-chief-").pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );

  it.effect(
    "normalizes chiefOfStaffScope and project slugs safely and isolates portraitCache keys across scope and project changes",
    () =>
      Effect.gen(function* () {
        assert.equal(
          ClaudeVilleProtocol.normalizePortraitQuery({
            provider: "antigravity",
            model: "gemini-4-neon",
            chiefOfStaffScope: "global",
            project: "HQ",
            threadId: "thread-roger",
            size: 32,
          }),
          "model=gemini-4-neon&provider=antigravity&chiefOfStaffScope=global&project=hq&threadId=thread-roger&size=32",
        );
        // Raw host paths and traversal strings in project must be dropped rather than forwarded.
        assert.equal(
          ClaudeVilleProtocol.normalizePortraitQuery({
            provider: "antigravity",
            project: "/home/user/git/hq",
            size: 32,
          }),
          "provider=antigravity&size=32",
        );
        assert.equal(
          ClaudeVilleProtocol.normalizePortraitQuery({
            provider: "antigravity",
            project: "../etc/passwd",
            size: 32,
          }),
          "provider=antigravity&size=32",
        );
        assert.isNull(
          ClaudeVilleProtocol.normalizePortraitQuery({
            provider: "antigravity",
            project: "hq\u0000evil",
            size: 32,
          }),
        );
        assert.isNull(
          ClaudeVilleProtocol.normalizePortraitQuery({
            provider: "antigravity",
            chiefOfStaffScope: "global\n" as OrchestrationV2ChiefOfStaffScope,
            size: 32,
          }),
        );

        const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        const requestedUrls: Array<URL> = [];
        const mockHttpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = new URL(request.url);
            requestedUrls.push(url);
            const scope = url.searchParams.get("chiefOfStaffScope") ?? "none";
            const proj = url.searchParams.get("project") ?? "none";
            const spriteId = `sprite-${scope}-${proj}`;
            return HttpClientResponse.fromWeb(
              request,
              new Response(new Uint8Array([...pngHeader, requestedUrls.length]), {
                status: 200,
                headers: {
                  "content-type": "image/png",
                  etag: `"etag-${spriteId}"`,
                  "x-claudeville-asset-version": "v7",
                  "x-claudeville-sprite-id": spriteId,
                  "x-claudeville-identity": "matched",
                },
              }),
            );
          }),
        );

        const bridge = yield* ClaudeVilleBridge.make({ pushEnabled: false }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
        );

        const base = {
          provider: "antigravity",
          model: "gemini-4-neon",
          threadId: "thread-cos",
          size: 32 as const,
        };
        const first = yield* bridge.fetchPortrait({ ...base, project: "hq" });
        const secondCached = yield* bridge.fetchPortrait({ ...base, project: "hq" });
        const promotedGlobal = yield* bridge.fetchPortrait({
          ...base,
          chiefOfStaffScope: "global",
          project: "hq",
        });
        const movedProject = yield* bridge.fetchPortrait({
          ...base,
          chiefOfStaffScope: "project",
          project: "claude-ville",
        });
        const pharosProject = yield* bridge.fetchPortrait({
          ...base,
          chiefOfStaffScope: "project",
          project: "pharos-watch",
        });

        assert.equal(requestedUrls.length, 4);
        assert.equal(first.status, "ok");
        assert.equal(secondCached.status, "ok");
        assert.equal(promotedGlobal.status, "ok");
        assert.equal(movedProject.status, "ok");
        assert.equal(pharosProject.status, "ok");
        if (
          first.status === "ok" &&
          promotedGlobal.status === "ok" &&
          movedProject.status === "ok" &&
          pharosProject.status === "ok"
        ) {
          assert.equal(first.spriteId, "sprite-none-hq");
          assert.equal(promotedGlobal.spriteId, "sprite-global-hq");
          assert.equal(movedProject.spriteId, "sprite-project-claude-ville");
          assert.equal(pharosProject.spriteId, "sprite-project-pharos-watch");
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            configTest("hobotnica-bridge-portrait-scope-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "verifies loopback peer UID before sending unauthenticated portrait status or portrait GETs",
    () =>
      Effect.gen(function* () {
        const uid = yield* HostProcess.UserId;
        assert.isDefined(uid);
        if (uid === undefined) return;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
        const rejectedBytes: Array<Promise<number>> = [];
        let observeRejected = false;
        const received: Array<{ url: string; authorization: string | undefined }> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            listenLoopback(
              (request, response) => {
                received.push({
                  url: request.url ?? "",
                  authorization: request.headers.authorization,
                });
                if (request.url?.startsWith("/api/portrait/status")) {
                  response.writeHead(200, { "content-type": "application/json" });
                  response.end(JSON.stringify({ available: true, assetVersion: "v-uid-1" }));
                  return;
                }
                if (request.url?.startsWith("/api/portrait?")) {
                  response.writeHead(200, {
                    "content-type": "image/png",
                    "x-claudeville-asset-version": "v-uid-1",
                    "x-claudeville-sprite-id": "agent.sovereign",
                    "x-claudeville-identity": "matched",
                  });
                  response.end(pngBytes);
                  return;
                }
                response.writeHead(404);
                response.end();
              },
              (socket) => {
                if (observeRejected) {
                  const resolver = Promise.withResolvers<number>();
                  rejectedBytes.push(resolver.promise);
                  socket.once("close", () => resolver.resolve(socket.bytesRead));
                }
              },
            ),
          ),
          (server) => Effect.promise(() => server.close()),
        );

        const bridge = yield* ClaudeVilleBridge.make({ baseUrl: server.url, pushEnabled: false });
        const statusOk = yield* bridge.getPortraitStatus({ force: true });
        assert.equal(statusOk.available, true);
        const portraitOk = yield* bridge.fetchPortrait({
          provider: "antigravity",
          chiefOfStaffScope: "global",
          project: "hq",
          nativeSessionId: "uuid-secret-native",
          size: 32,
        });
        assert.equal(portraitOk.status, "ok");
        assert.equal(received.length, 2);
        // Portrait GETs never attach the bridge bearer token.
        assert.isUndefined(received[0]?.authorization);
        assert.isUndefined(received[1]?.authorization);

        // Wrong peer UID must fail closed with zero HTTP bytes transmitted on the wire.
        observeRejected = true;
        const rejectedStatus = yield* bridge
          .getPortraitStatus({ force: true })
          .pipe(Effect.provideService(HostProcess.UserId, uid + 1));
        assert.equal(rejectedStatus.available, false);
        const rejectedPortrait = yield* bridge
          .fetchPortrait({
            provider: "antigravity",
            chiefOfStaffScope: "project",
            project: "claude-ville",
            nativeSessionId: "uuid-other-native",
            size: 64,
          })
          .pipe(Effect.provideService(HostProcess.UserId, uid + 1));
        assert.equal(rejectedPortrait.status, "unreachable");
        assert.equal(received.length, 2);
        assert.isAbove(rejectedBytes.length, 0);
        for (const bytesPromise of rejectedBytes) {
          assert.equal(yield* Effect.promise(() => bytesPromise), 0);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            FetchHttpClient.layer,
            configTest("hobotnica-bridge-portrait-peer-").pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
  );
});

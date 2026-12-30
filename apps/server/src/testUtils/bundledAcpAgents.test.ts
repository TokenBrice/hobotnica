import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, inject, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  bundledAgentCompileCache,
  bundledMockAgentPath,
  bundledReplayAgentPath,
  makeLazyBundles,
  toMockAgentEnv,
  useBundledAcpAgents,
  type AcpMockAgentOptions,
} from "./bundledAcpAgents.ts";
import {
  ACP_AGENTS_PROVIDED_KEY,
  buildAcpAgentBundles,
  type BundledAcpAgents,
} from "./globalSetupAcpAgents.ts";

describe("bundled ACP agents", () => {
  useBundledAcpAgents();

  it("receives the bundles from Vitest global setup", () => {
    const read = inject as unknown as (key: string) => unknown;
    const bundles = read(ACP_AGENTS_PROVIDED_KEY) as Partial<BundledAcpAgents> | undefined;
    assert.equal(typeof bundles, "object");
    assert.equal(typeof bundles?.mock, "string");
    assert.equal(typeof bundles?.replay, "string");
  });

  it.effect("resolves both agents to JS bundles", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const mock = yield* bundledMockAgentPath;
      const replay = yield* bundledReplayAgentPath;
      const compileCache = yield* bundledAgentCompileCache;

      assert.equal(path.basename(mock), "mock.mjs");
      assert.equal(path.basename(replay), "replay.mjs");
      assert.equal(path.dirname(mock), path.dirname(replay));
      assert.equal(compileCache, path.join(path.dirname(mock), "compile-cache"));
      assert.isTrue(yield* fs.exists(mock));
      assert.isTrue(yield* fs.exists(replay));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("builds again after a failed lazy build and then shares the result", async () => {
    const built: BundledAcpAgents = {
      directory: "/agents",
      mock: "/agents/mock.mjs",
      replay: "/agents/replay.mjs",
      compileCache: "/agents/compile-cache",
    };
    const outcomes = [Promise.reject(new Error("bundler crashed")), Promise.resolve(built)];
    let builds = 0;
    const load = makeLazyBundles(() => outcomes[builds++]!);

    const failures = await Promise.allSettled([load(), load()]);
    assert.deepEqual(
      failures.map(({ status }) => status),
      ["rejected", "rejected"],
    );
    assert.equal(builds, 1, "concurrent callers share the failing build");
    assert.deepEqual(await Promise.all([load(), load()]), [built, built]);
    assert.equal(builds, 2);
  });

  it.effect("reuses a cached build until one of its input files changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheRoot = yield* fs.makeTempDirectoryScoped();
      const build = Effect.promise(() => buildAcpAgentBundles(cacheRoot));
      const first = yield* build;
      assert.deepEqual(yield* build, first);

      const manifest = path.join(first.directory, "inputs.json");
      const inputs = JSON.parse(yield* fs.readFileString(manifest)) as Record<string, string>;
      const mockScript = Object.keys(inputs).find((file) => file.endsWith("/acp-mock-agent.ts"));
      assert.isDefined(mockScript);
      assert.isTrue(Object.keys(inputs).some((file) => file.endsWith("/effect-acp/src/rpc.ts")));
      yield* fs.writeFileString(manifest, JSON.stringify({ ...inputs, [mockScript!]: "edited" }));
      const rebuilt = yield* build;
      assert.notEqual(rebuilt.directory, first.directory);
      assert.isTrue(yield* fs.exists(rebuilt.mock));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const ALL_MOCK_OPTIONS: Required<AcpMockAgentOptions> = {
  requestLogPath: "/tmp/requests.jsonl",
  systemPromptAppend: true,
  antigravity: true,
  antigravityThoughtLevel: true,
  antigravityThirdPartyDefault: true,
  resumeThoughtLevel: "xhigh",
  copilotModes: true,
  modeOptionCategory: "collaboration_mode",
  availableCommands: ["compact", "plan"],
  loadedCommands: ["compact"],
  loadedCommandsDelayMs: 50,
  emitToolCalls: true,
  emitInterleavedAssistantToolCalls: true,
  emitV2Fidelity: true,
  emitNotice: true,
  hangCloseSession: true,
  emitGenericToolPlaceholders: true,
  emitInTurnTaskOutputThenLateDuplicate: true,
  emitBackgroundToolDuringAnswer: true,
  emitMcpToolApprovalElicitation: true,
  emitElicitation: true,
  elicitationSchema: { type: "object", properties: { approved: { type: "boolean" } } },
  elicitationResponseLogPath: "/tmp/elicitation.jsonl",
  emitForeignSessionUpdates: true,
  completeFirstPromptOnCancel: true,
  floodStderr: true,
  hangPromptForever: true,
  agentVersion: "1.5.12",
  idleError: "details",
  emitTrackedToolCallKindThenHang: "execute",
  emitEditUpdatesThenRequest: [{ sessionUpdate: "tool_call_update", toolCallId: "edit-tracked" }],
  clientFsProbePath: "/tmp/probe.txt",
  clientFsProbeLogPath: "/tmp/probe.jsonl",
  emitEmptySuccessfulBashThenHang: true,
  failLoadSession: true,
  failLoadSessionAfterConfigReplay: true,
  emitLoadReplay: true,
  delayLoadSessionAfterReplay: true,
  loadSessionDelayMs: 500,
  notifyModeBeforeLoadReply: "code",
  holdSetConfigOptionUntilLoadReply: true,
  loadReplyDelayMs: 500,
  loadNeverReplies: true,
  rejectPromptUntilLoaded: true,
  failPrompt: true,
  newSessionErrorData: { code: -32603, detail: "unreachable" },
  httpMcpNewSessionErrorData: { details: "MCP hobotnica initialize failed: fetch failed" },
  httpMcpErrorMethods: ["session/new", "session/load"],
  failForkSession: true,
  promptStopReason: "error",
  promptStopError: { code: -32000, message: "boom", data: { retryable: false } },
  failPromptOrdinal: 2,
  compactionPromptOrdinals: [2, 4],
  openCompactionPromptOrdinals: [9],
  failSetModeConfigOption: true,
  emitEmptyDefaultAgentOption: true,
  promptResponseText: '{"title":"Migrate Sessions to Postgres"}',
  promptDelayMs: 100,
  emitTerminalOutputBytes: 1024,
  sessionLifecycle: true,
  mcpRegistry: "reload",
  mcpAcp: true,
  mcpHttp: true,
  v2Management: true,
  failDeleteSession: true,
  authMethodId: "test",
  requireAuth: true,
  failAuthenticateAuthRequired: true,
  initialMode: "yolo",
  omitModelOptions: false,
  mockMultiSession: true,
  mockFd3: true,
  mockEarlyUpdate: true,
  mockPermission: true,
  runtimeAmbient: "sentinel",
  runtimeExplicit: "kept",
};

describe("AcpMockAgentOptions and toMockAgentEnv", () => {
  it.effect("covers every T3_ACP_* env var read by scripts/acp-mock-agent.ts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scriptPaths = yield* Effect.forEach(
        [
          new URL("../../scripts/acp-mock-agent.ts", import.meta.url),
          new URL("../../scripts/acpMockConfig.ts", import.meta.url),
        ],
        (url) => path.fromFileUrl(url),
      );
      const sources = yield* Effect.forEach(scriptPaths, (filePath) => fs.readFileString(filePath));
      const scriptEnvVars = [
        ...new Set(sources.flatMap((source) => source.match(/T3_ACP_[A-Z0-9_]+/g) ?? [])),
      ].toSorted();
      const encodedEnvVars = Object.keys(toMockAgentEnv(ALL_MOCK_OPTIONS)).toSorted();

      assert.deepEqual(encodedEnvVars, scriptEnvVars);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("encodes booleans, numbers, arrays, JSON payloads, and omits undefined fields", () => {
    assert.deepEqual(toMockAgentEnv({}), {});
    assert.deepEqual(
      toMockAgentEnv({
        antigravity: true,
        omitModelOptions: false,
        loadSessionDelayMs: 500,
        availableCommands: ["compact", "plan"],
        compactionPromptOrdinals: [2, 4],
        httpMcpErrorMethods: ["session/new", "session/resume"],
        promptStopReason: "error",
        promptStopError: { code: -32000, message: "denied" },
        newSessionErrorData: { details: "harness down" },
        emitEditUpdatesThenRequest: [{ toolCallId: "edit-tracked" }],
        requestLogPath: undefined,
      }),
      {
        T3_ACP_ANTIGRAVITY: "1",
        T3_ACP_OMIT_MODEL_OPTIONS: "0",
        T3_ACP_LOAD_SESSION_DELAY_MS: "500",
        T3_ACP_AVAILABLE_COMMANDS: "compact,plan",
        T3_ACP_COMPACTION_PROMPT_ORDINALS: "2,4",
        T3_ACP_HTTP_MCP_ERROR_METHODS: "session/new,session/resume",
        T3_ACP_PROMPT_STOP_REASON: "error",
        T3_ACP_PROMPT_STOP_ERROR: '{"code":-32000,"message":"denied"}',
        T3_ACP_NEW_SESSION_ERROR_DATA: '{"details":"harness down"}',
        T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST: '[{"toolCallId":"edit-tracked"}]',
      },
    );
  });

  it("rejects invalid option shapes through Schema validation", () => {
    assert.throws(() => toMockAgentEnv({ promptStopReason: "not_a_real_stop_reason" as never }));
    assert.throws(() => toMockAgentEnv({ idleError: "unknown" as never }));
    assert.throws(() => toMockAgentEnv({ promptDelayMs: Number.NaN }));
    assert.throws(() => toMockAgentEnv({ failPromptOrdinal: 1.5 }));
    assert.throws(() => toMockAgentEnv({ httpMcpErrorMethods: ["session/bogus" as never] }));
  });

  // JSON.stringify returns undefined (or throws) for these, which would leave the mock unconfigured.
  it.each([
    ["a function", () => 5],
    ["a symbol", Symbol("payload")],
    ["a bigint", 5n],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a nested function", { details: () => "harness down" }],
    ["a nested undefined", { details: undefined }],
    ["an undefined array entry", [undefined]],
  ])("rejects %s in a JSON-valued option before spawning the mock", (_label, payload) => {
    const value = payload as never;
    assert.throws(() => toMockAgentEnv({ newSessionErrorData: value }));
    assert.throws(() => toMockAgentEnv({ httpMcpNewSessionErrorData: value }));
    assert.throws(() => toMockAgentEnv({ elicitationSchema: value }));
    assert.throws(() => toMockAgentEnv({ emitEditUpdatesThenRequest: [value] }));
    assert.throws(() =>
      toMockAgentEnv({ promptStopError: { code: -32000, message: "boom", data: value } }),
    );
  });
});

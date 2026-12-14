import * as NodeServices from "@effect/platform-node/NodeServices";
import { beforeAll } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// A value `JSON.stringify` cannot encode (a function, `undefined`, a non-finite number, a bigint)
// fails here instead of reaching the agent unset. Callers keep passing `unknown` payloads.
const isJson = Schema.is(Schema.Json);
const JsonPayload = Schema.Unknown.check(
  Schema.makeFilter((value: unknown) => isJson(value), {
    expected: "a JSON value",
  }),
);

const AcpMockStopReason = Schema.Literals([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error",
]);

const AcpMockToolKind = Schema.Literals([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

const AcpMockHttpMcpErrorMethod = Schema.Literals([
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
]);

const AcpMockPromptStopError = Schema.Struct({
  code: Schema.Finite,
  message: Schema.String,
  data: Schema.optional(JsonPayload),
});

export const AcpMockAgentOptions = Schema.Struct({
  requestLogPath: Schema.optional(Schema.String),
  systemPromptAppend: Schema.optional(Schema.Boolean),
  antigravity: Schema.optional(Schema.Boolean),
  antigravityThoughtLevel: Schema.optional(Schema.Boolean),
  antigravityThirdPartyDefault: Schema.optional(Schema.Boolean),
  resumeThoughtLevel: Schema.optional(Schema.String),
  copilotModes: Schema.optional(Schema.Boolean),
  modeOptionCategory: Schema.optional(Schema.String),
  availableCommands: Schema.optional(Schema.Array(Schema.String)),
  loadedCommands: Schema.optional(Schema.Array(Schema.String)),
  loadedCommandsDelayMs: Schema.optional(Schema.Finite),
  emitToolCalls: Schema.optional(Schema.Boolean),
  emitInterleavedAssistantToolCalls: Schema.optional(Schema.Boolean),
  emitV2Fidelity: Schema.optional(Schema.Boolean),
  emitNotice: Schema.optional(Schema.Boolean),
  hangCloseSession: Schema.optional(Schema.Boolean),
  emitGenericToolPlaceholders: Schema.optional(Schema.Boolean),
  emitInTurnTaskOutputThenLateDuplicate: Schema.optional(Schema.Boolean),
  emitBackgroundToolDuringAnswer: Schema.optional(Schema.Boolean),
  emitMcpToolApprovalElicitation: Schema.optional(Schema.Boolean),
  emitElicitation: Schema.optional(Schema.Boolean),
  elicitationSchema: Schema.optional(JsonPayload),
  elicitationResponseLogPath: Schema.optional(Schema.String),
  emitForeignSessionUpdates: Schema.optional(Schema.Boolean),
  completeFirstPromptOnCancel: Schema.optional(Schema.Boolean),
  floodStderr: Schema.optional(Schema.Boolean),
  hangPromptForever: Schema.optional(Schema.Boolean),
  agentVersion: Schema.optional(Schema.String),
  idleError: Schema.optional(Schema.Literals(["none", "details", "grok-background"])),
  emitTrackedToolCallKindThenHang: Schema.optional(AcpMockToolKind),
  emitEditUpdatesThenRequest: Schema.optional(Schema.Array(JsonPayload)),
  clientFsProbePath: Schema.optional(Schema.String),
  clientFsProbeLogPath: Schema.optional(Schema.String),
  emitEmptySuccessfulBashThenHang: Schema.optional(Schema.Boolean),
  failLoadSession: Schema.optional(Schema.Boolean),
  failLoadSessionAfterConfigReplay: Schema.optional(Schema.Boolean),
  emitLoadReplay: Schema.optional(Schema.Boolean),
  delayLoadSessionAfterReplay: Schema.optional(Schema.Boolean),
  loadSessionDelayMs: Schema.optional(Schema.Finite),
  notifyModeBeforeLoadReply: Schema.optional(Schema.String),
  holdSetConfigOptionUntilLoadReply: Schema.optional(Schema.Boolean),
  loadReplyDelayMs: Schema.optional(Schema.Finite),
  loadNeverReplies: Schema.optional(Schema.Boolean),
  rejectPromptUntilLoaded: Schema.optional(Schema.Boolean),
  failPrompt: Schema.optional(Schema.Boolean),
  newSessionErrorData: Schema.optional(JsonPayload),
  httpMcpNewSessionErrorData: Schema.optional(JsonPayload),
  httpMcpErrorMethods: Schema.optional(Schema.Array(AcpMockHttpMcpErrorMethod)),
  failForkSession: Schema.optional(Schema.Boolean),
  promptStopReason: Schema.optional(AcpMockStopReason),
  promptStopError: Schema.optional(AcpMockPromptStopError),
  failPromptOrdinal: Schema.optional(Schema.Int),
  compactionPromptOrdinals: Schema.optional(Schema.Array(Schema.Int)),
  openCompactionPromptOrdinals: Schema.optional(Schema.Array(Schema.Int)),
  failSetModeConfigOption: Schema.optional(Schema.Boolean),
  emitEmptyDefaultAgentOption: Schema.optional(Schema.Boolean),
  promptResponseText: Schema.optional(Schema.String),
  promptDelayMs: Schema.optional(Schema.Finite),
  emitTerminalOutputBytes: Schema.optional(Schema.Int),
  sessionLifecycle: Schema.optional(Schema.Boolean),
  mcpRegistry: Schema.optional(Schema.Literals(["reload", "cache-only"])),
  mcpAcp: Schema.optional(Schema.Boolean),
  mcpHttp: Schema.optional(Schema.Boolean),
  v2Management: Schema.optional(Schema.Boolean),
  failDeleteSession: Schema.optional(Schema.Boolean),
  authMethodId: Schema.optional(Schema.String),
  requireAuth: Schema.optional(Schema.Boolean),
  failAuthenticateAuthRequired: Schema.optional(Schema.Boolean),
  initialMode: Schema.optional(Schema.String),
  omitModelOptions: Schema.optional(Schema.Boolean),
  mockMultiSession: Schema.optional(Schema.Boolean),
  mockFd3: Schema.optional(Schema.Boolean),
  mockEarlyUpdate: Schema.optional(Schema.Boolean),
  mockPermission: Schema.optional(Schema.Boolean),
  runtimeAmbient: Schema.optional(Schema.String),
  runtimeExplicit: Schema.optional(Schema.String),
});

export type AcpMockAgentOptions = typeof AcpMockAgentOptions.Type;

const decodeMockAgentOptions = Schema.decodeUnknownSync(AcpMockAgentOptions);

const encodeFlag = (value: boolean) => (value ? "1" : "0");
const encodeCsv = (values: ReadonlyArray<string | number>) => values.join(",");
const encodeJson = (value: unknown) => JSON.stringify(value);

const MOCK_AGENT_ENV_ENCODERS: {
  readonly [K in keyof AcpMockAgentOptions]-?: readonly [
    envKey: string,
    encode: (value: NonNullable<AcpMockAgentOptions[K]>) => string,
  ];
} = {
  requestLogPath: ["T3_ACP_REQUEST_LOG_PATH", String],
  systemPromptAppend: ["T3_ACP_SYSTEM_PROMPT_APPEND", encodeFlag],
  antigravity: ["T3_ACP_ANTIGRAVITY", encodeFlag],
  antigravityThoughtLevel: ["T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", encodeFlag],
  antigravityThirdPartyDefault: ["T3_ACP_ANTIGRAVITY_THIRD_PARTY_DEFAULT", encodeFlag],
  resumeThoughtLevel: ["T3_ACP_RESUME_THOUGHT_LEVEL", String],
  copilotModes: ["T3_ACP_COPILOT_MODES", encodeFlag],
  modeOptionCategory: ["T3_ACP_MODE_OPTION_CATEGORY", String],
  availableCommands: ["T3_ACP_AVAILABLE_COMMANDS", encodeCsv],
  loadedCommands: ["T3_ACP_LOADED_COMMANDS", encodeCsv],
  loadedCommandsDelayMs: ["T3_ACP_LOADED_COMMANDS_DELAY_MS", String],
  emitToolCalls: ["T3_ACP_EMIT_TOOL_CALLS", encodeFlag],
  emitInterleavedAssistantToolCalls: ["T3_ACP_EMIT_INTERLEAVED_ASSISTANT_TOOL_CALLS", encodeFlag],
  emitV2Fidelity: ["T3_ACP_EMIT_V2_FIDELITY", encodeFlag],
  emitNotice: ["T3_ACP_EMIT_NOTICE", encodeFlag],
  hangCloseSession: ["T3_ACP_HANG_CLOSE_SESSION", encodeFlag],
  emitGenericToolPlaceholders: ["T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS", encodeFlag],
  emitInTurnTaskOutputThenLateDuplicate: [
    "T3_ACP_EMIT_IN_TURN_TASKOUTPUT_THEN_LATE_DUPLICATE",
    encodeFlag,
  ],
  emitBackgroundToolDuringAnswer: ["T3_ACP_EMIT_BACKGROUND_TOOL_DURING_ANSWER", encodeFlag],
  emitMcpToolApprovalElicitation: ["T3_ACP_EMIT_MCP_TOOL_APPROVAL_ELICITATION", encodeFlag],
  emitElicitation: ["T3_ACP_EMIT_ELICITATION", encodeFlag],
  elicitationSchema: ["T3_ACP_ELICITATION_SCHEMA", encodeJson],
  elicitationResponseLogPath: ["T3_ACP_ELICITATION_RESPONSE_LOG_PATH", String],
  emitForeignSessionUpdates: ["T3_ACP_EMIT_FOREIGN_SESSION_UPDATES", encodeFlag],
  completeFirstPromptOnCancel: ["T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL", encodeFlag],
  floodStderr: ["T3_ACP_FLOOD_STDERR", encodeFlag],
  hangPromptForever: ["T3_ACP_HANG_PROMPT_FOREVER", encodeFlag],
  agentVersion: ["T3_ACP_AGENT_VERSION", String],
  idleError: ["T3_ACP_IDLE_ERROR", String],
  emitTrackedToolCallKindThenHang: ["T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG", String],
  emitEditUpdatesThenRequest: ["T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST", encodeJson],
  clientFsProbePath: ["T3_ACP_CLIENT_FS_PROBE_PATH", String],
  clientFsProbeLogPath: ["T3_ACP_CLIENT_FS_PROBE_LOG_PATH", String],
  emitEmptySuccessfulBashThenHang: ["T3_ACP_EMIT_EMPTY_SUCCESSFUL_BASH_THEN_HANG", encodeFlag],
  failLoadSession: ["T3_ACP_FAIL_LOAD_SESSION", encodeFlag],
  failLoadSessionAfterConfigReplay: ["T3_ACP_FAIL_LOAD_SESSION_AFTER_CONFIG_REPLAY", encodeFlag],
  emitLoadReplay: ["T3_ACP_EMIT_LOAD_REPLAY", encodeFlag],
  delayLoadSessionAfterReplay: ["T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY", encodeFlag],
  loadSessionDelayMs: ["T3_ACP_LOAD_SESSION_DELAY_MS", String],
  notifyModeBeforeLoadReply: ["T3_ACP_NOTIFY_MODE_BEFORE_LOAD_REPLY", String],
  holdSetConfigOptionUntilLoadReply: ["T3_ACP_HOLD_SET_CONFIG_OPTION_UNTIL_LOAD_REPLY", encodeFlag],
  loadReplyDelayMs: ["T3_ACP_LOAD_REPLY_DELAY_MS", String],
  loadNeverReplies: ["T3_ACP_LOAD_NEVER_REPLIES", encodeFlag],
  rejectPromptUntilLoaded: ["T3_ACP_REJECT_PROMPT_UNTIL_LOADED", encodeFlag],
  failPrompt: ["T3_ACP_FAIL_PROMPT", encodeFlag],
  newSessionErrorData: ["T3_ACP_NEW_SESSION_ERROR_DATA", encodeJson],
  httpMcpNewSessionErrorData: ["T3_ACP_HTTP_MCP_NEW_SESSION_ERROR_DATA", encodeJson],
  httpMcpErrorMethods: ["T3_ACP_HTTP_MCP_ERROR_METHODS", encodeCsv],
  failForkSession: ["T3_ACP_FAIL_FORK_SESSION", encodeFlag],
  promptStopReason: ["T3_ACP_PROMPT_STOP_REASON", String],
  promptStopError: ["T3_ACP_PROMPT_STOP_ERROR", encodeJson],
  failPromptOrdinal: ["T3_ACP_FAIL_PROMPT_ORDINAL", String],
  compactionPromptOrdinals: ["T3_ACP_COMPACTION_PROMPT_ORDINALS", encodeCsv],
  openCompactionPromptOrdinals: ["T3_ACP_OPEN_COMPACTION_PROMPT_ORDINALS", encodeCsv],
  failSetModeConfigOption: ["T3_ACP_FAIL_SET_MODE_CONFIG_OPTION", encodeFlag],
  emitEmptyDefaultAgentOption: ["T3_ACP_EMIT_EMPTY_DEFAULT_AGENT_OPTION", encodeFlag],
  promptResponseText: ["T3_ACP_PROMPT_RESPONSE_TEXT", String],
  promptDelayMs: ["T3_ACP_PROMPT_DELAY_MS", String],
  emitTerminalOutputBytes: ["T3_ACP_EMIT_TERMINAL_OUTPUT_BYTES", String],
  sessionLifecycle: ["T3_ACP_SESSION_LIFECYCLE", encodeFlag],
  mcpRegistry: ["T3_ACP_MCP_REGISTRY", String],
  mcpAcp: ["T3_ACP_MCP_ACP", encodeFlag],
  mcpHttp: ["T3_ACP_MCP_HTTP", encodeFlag],
  v2Management: ["T3_ACP_V2_MANAGEMENT", encodeFlag],
  failDeleteSession: ["T3_ACP_FAIL_DELETE_SESSION", encodeFlag],
  authMethodId: ["T3_ACP_AUTH_METHOD_ID", String],
  requireAuth: ["T3_ACP_REQUIRE_AUTH", encodeFlag],
  failAuthenticateAuthRequired: ["T3_ACP_FAIL_AUTHENTICATE_AUTH_REQUIRED", encodeFlag],
  initialMode: ["T3_ACP_INITIAL_MODE", String],
  omitModelOptions: ["T3_ACP_OMIT_MODEL_OPTIONS", encodeFlag],
  mockMultiSession: ["T3_ACP_MOCK_MULTI_SESSION", encodeFlag],
  mockFd3: ["T3_ACP_MOCK_FD3", encodeFlag],
  mockEarlyUpdate: ["T3_ACP_MOCK_EARLY_UPDATE", encodeFlag],
  mockPermission: ["T3_ACP_MOCK_PERMISSION", encodeFlag],
  runtimeAmbient: ["T3_ACP_RUNTIME_AMBIENT", String],
  runtimeExplicit: ["T3_ACP_RUNTIME_EXPLICIT", String],
};

export function toMockAgentEnv(options: AcpMockAgentOptions): Record<string, string> {
  const validated = decodeMockAgentOptions(options);
  const env: Record<string, string> = {};
  for (const key of Object.keys(MOCK_AGENT_ENV_ENCODERS) as Array<keyof AcpMockAgentOptions>) {
    const value = validated[key];
    if (value === undefined) continue;
    const [envKey, encode] = MOCK_AGENT_ENV_ENCODERS[key] as readonly [
      string,
      (value: unknown) => string,
    ];
    env[envKey] = encode(value);
  }
  return env;
}

// Node spends ~0.5s loading the agent scripts' TypeScript module graph on every spawn;
// a bundle built once per file starts in ~0.15s. Tests still talk to a real subprocess.
const bundledAgents = Deferred.makeUnsafe<{
  readonly mock: string;
  readonly replay: string;
  readonly compileCache: string;
}>();

export const bundledMockAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.mock),
);

export const bundledReplayAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.replay),
);

export const bundledAgentCompileCache = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.compileCache),
);

const bundleAgents = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-agents-" });
  const input = {
    mock: yield* path.fromFileUrl(new URL("../../scripts/acp-mock-agent.ts", import.meta.url)),
    replay: yield* path.fromFileUrl(new URL("../../scripts/acp-replay-agent.ts", import.meta.url)),
  };
  const { build } = yield* Effect.promise(() => import("vite-plus"));
  yield* Effect.promise(() =>
    build({
      configFile: false,
      logLevel: "silent",
      root: path.dirname(input.mock),
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir,
        rollupOptions: { input, output: { format: "es", entryFileNames: "[name].mjs" } },
      },
    }),
  );
  yield* Deferred.succeed(bundledAgents, {
    mock: path.join(outDir, "mock.mjs"),
    replay: path.join(outDir, "replay.mjs"),
    compileCache: path.join(outDir, "compile-cache"),
  });
}).pipe(Effect.provide(NodeServices.layer));

export function useBundledAcpAgents() {
  beforeAll(() => bundleAgents);
}

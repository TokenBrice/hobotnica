import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as AcpError from "effect-acp/errors";
import * as AcpSchema from "effect-acp/schema";
import type * as AcpCompat from "effect-acp/compat";

export const decodeElicitationSchema = Schema.decodeUnknownSync(
  Schema.fromJsonString(AcpSchema.ElicitationSchema),
);
export const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeUnknownArray = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const decodeUnknownJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const decodePromptStopError = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

export const permissionOptionIds = {
  allowOnce: "allow-once",
  allowAlways: "allow-always",
  rejectOnce: "reject-once",
};

export const MOCK_SESSION_ID = "mock-session-1";

// GitHub Copilot CLI advertises URL-shaped session mode ids.
const copilotModeId = (name: string) =>
  `https://agentclientprotocol.com/protocol/session-modes#${name}`;

export function readAcpMockConfig(env: NodeJS.ProcessEnv) {
  const supportsSessionLifecycle = env.T3_ACP_SESSION_LIFECYCLE === "1";
  const advertisedAuthMethodId = env.T3_ACP_AUTH_METHOD_ID?.trim();
  return {
    requestLogPath: env.T3_ACP_REQUEST_LOG_PATH,
    supportsSystemPromptAppend: env.T3_ACP_SYSTEM_PROMPT_APPEND === "1",
    antigravityProfile: env.T3_ACP_ANTIGRAVITY === "1",
    antigravityThoughtLevel: env.T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL === "1",
    antigravityThirdPartyDefault: env.T3_ACP_ANTIGRAVITY_THIRD_PARTY_DEFAULT === "1",
    antigravityResumeThoughtLevel: env.T3_ACP_RESUME_THOUGHT_LEVEL,
    copilotModesProfile: env.T3_ACP_COPILOT_MODES === "1",
    // "none" advertises the mode option without a category.
    modeOptionCategory: env.T3_ACP_MODE_OPTION_CATEGORY ?? "mode",
    // Comma-separated command names the mock advertises, so `/compact` support is testable.
    advertisedCommandNames: (env.T3_ACP_AVAILABLE_COMMANDS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
    loadedCommandNames: env.T3_ACP_LOADED_COMMANDS?.split(",").filter(Boolean),
    // omp advertises a loaded session's commands only after it answers session/load.
    loadedCommandsDelayMs: Number(env.T3_ACP_LOADED_COMMANDS_DELAY_MS ?? ""),
    emitToolCalls: env.T3_ACP_EMIT_TOOL_CALLS === "1",
    emitInterleavedAssistantToolCalls: env.T3_ACP_EMIT_INTERLEAVED_ASSISTANT_TOOL_CALLS === "1",
    emitV2Fidelity: env.T3_ACP_EMIT_V2_FIDELITY === "1",
    emitNotice: env.T3_ACP_EMIT_NOTICE === "1",
    hangCloseSession: env.T3_ACP_HANG_CLOSE_SESSION === "1",
    emitGenericToolPlaceholders: env.T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS === "1",
    emitInTurnTaskOutputThenLateDuplicate:
      env.T3_ACP_EMIT_IN_TURN_TASKOUTPUT_THEN_LATE_DUPLICATE === "1",
    emitBackgroundToolDuringAnswer: env.T3_ACP_EMIT_BACKGROUND_TOOL_DURING_ANSWER === "1",
    emitMcpToolApprovalElicitation: env.T3_ACP_EMIT_MCP_TOOL_APPROVAL_ELICITATION === "1",
    emitElicitation: env.T3_ACP_EMIT_ELICITATION === "1",
    elicitationSchema: env.T3_ACP_ELICITATION_SCHEMA,
    elicitationResponseLogPath: env.T3_ACP_ELICITATION_RESPONSE_LOG_PATH,
    emitForeignSessionUpdates: env.T3_ACP_EMIT_FOREIGN_SESSION_UPDATES === "1",
    completeFirstPromptOnCancel: env.T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL === "1",
    floodStderr: env.T3_ACP_FLOOD_STDERR === "1",
    hangPromptForever: env.T3_ACP_HANG_PROMPT_FOREVER === "1",
    agentVersion: env.T3_ACP_AGENT_VERSION ?? "0.0.0",
    geminiApiKey: env.GEMINI_API_KEY,
    idleError: env.T3_ACP_IDLE_ERROR,
    emitTrackedToolCallKindThenHang: env.T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG,
    // A JSON array of `update` objects written as they are, valid or not, for the tool call
    // "edit-tracked"; an edit permission request naming only that id follows them.
    editUpdatesThenRequest:
      env.T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST === undefined
        ? undefined
        : decodeUnknownArray(env.T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST),
    clientFsProbePath: env.T3_ACP_CLIENT_FS_PROBE_PATH,
    clientFsProbeLogPath: env.T3_ACP_CLIENT_FS_PROBE_LOG_PATH,
    emitEmptySuccessfulBashThenHang: env.T3_ACP_EMIT_EMPTY_SUCCESSFUL_BASH_THEN_HANG === "1",
    failLoadSession: env.T3_ACP_FAIL_LOAD_SESSION === "1",
    failLoadSessionAfterConfigReplay: env.T3_ACP_FAIL_LOAD_SESSION_AFTER_CONFIG_REPLAY === "1",
    emitLoadReplay: env.T3_ACP_EMIT_LOAD_REPLAY === "1",
    delayLoadSessionAfterReplay: env.T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY === "1",
    loadSessionDelayMs: Number(env.T3_ACP_LOAD_SESSION_DELAY_MS ?? "5000"),
    modeNotifiedBeforeDelayedLoadReply: env.T3_ACP_NOTIFY_MODE_BEFORE_LOAD_REPLY,
    holdSetConfigOptionUntilLoadReply: env.T3_ACP_HOLD_SET_CONFIG_OPTION_UNTIL_LOAD_REPLY === "1",
    loadReplyDelayMs: Number(env.T3_ACP_LOAD_REPLY_DELAY_MS ?? "0"),
    loadNeverReplies: env.T3_ACP_LOAD_NEVER_REPLIES === "1",
    rejectPromptUntilLoaded: env.T3_ACP_REJECT_PROMPT_UNTIL_LOADED === "1",
    failPrompt: env.T3_ACP_FAIL_PROMPT === "1",
    // JSON for the `data` of an "Internal error" response to `session/new`, as
    // Antigravity sends when its runtime cannot reach its local harness.
    newSessionErrorData:
      env.T3_ACP_NEW_SESSION_ERROR_DATA === undefined
        ? undefined
        : decodeUnknownJson(env.T3_ACP_NEW_SESSION_ERROR_DATA),
    // The "Internal error" `data` for a `session/new` that carries an HTTP MCP server, as
    // glm-acp-agent answers when it cannot connect to that server.
    httpMcpNewSessionErrorData:
      env.T3_ACP_HTTP_MCP_NEW_SESSION_ERROR_DATA === undefined
        ? undefined
        : decodeUnknownJson(env.T3_ACP_HTTP_MCP_NEW_SESSION_ERROR_DATA),
    // The session setups that answer an HTTP MCP server with that error; `session/new` by default.
    httpMcpErrorMethods: new Set((env.T3_ACP_HTTP_MCP_ERROR_METHODS ?? "session/new").split(",")),
    failForkSession: env.T3_ACP_FAIL_FORK_SESSION === "1",
    promptStopReason: env.T3_ACP_PROMPT_STOP_REASON as AcpSchema.StopReason | undefined,
    // The `error` an `error` stop reason carries, as JSON `{ code, message, data? }`.
    promptStopError:
      env.T3_ACP_PROMPT_STOP_ERROR === undefined
        ? undefined
        : decodePromptStopError(env.T3_ACP_PROMPT_STOP_ERROR),
    failPromptOrdinal: Number(env.T3_ACP_FAIL_PROMPT_ORDINAL),
    compactionPromptOrdinals: new Set(
      (env.T3_ACP_COMPACTION_PROMPT_ORDINALS ?? "").split(",").map(Number),
    ),
    // These prompts end while their compaction is still in progress.
    openCompactionPromptOrdinals: new Set(
      (env.T3_ACP_OPEN_COMPACTION_PROMPT_ORDINALS ?? "").split(",").map(Number),
    ),
    failSetModeConfigOption: env.T3_ACP_FAIL_SET_MODE_CONFIG_OPTION === "1",
    emitEmptyDefaultAgentOption: env.T3_ACP_EMIT_EMPTY_DEFAULT_AGENT_OPTION === "1",
    promptResponseText: env.T3_ACP_PROMPT_RESPONSE_TEXT,
    promptDelayMs: Number(env.T3_ACP_PROMPT_DELAY_MS ?? "0"),
    terminalOutputBytes: Number(env.T3_ACP_EMIT_TERMINAL_OUTPUT_BYTES ?? "0"),
    supportsSessionLifecycle,
    mockMcpMode: env.T3_ACP_MCP_REGISTRY,
    supportsAcpMcp: env.T3_ACP_MCP_ACP === "1",
    supportsHttpMcp: env.T3_ACP_MCP_HTTP === "1",
    supportsV2Management: env.T3_ACP_V2_MANAGEMENT === "1",
    failDeleteSession: env.T3_ACP_FAIL_DELETE_SESSION === "1",
    advertisedAuthMethodId,
    initializeAuthMethodId:
      advertisedAuthMethodId ?? (supportsSessionLifecycle ? "test" : undefined),
    requiresAuthentication: env.T3_ACP_REQUIRE_AUTH === "1",
    failAuthenticateAuthRequired: env.T3_ACP_FAIL_AUTHENTICATE_AUTH_REQUIRED === "1",
    initialMode: env.T3_ACP_INITIAL_MODE,
    omitModelOptions: env.T3_ACP_OMIT_MODEL_OPTIONS === "1",
  };
}

export type AcpMockConfig = ReturnType<typeof readAcpMockConfig>;

export const failHttpMcpSetup = (
  config: AcpMockConfig,
  method: string,
  mcpServers: ReadonlyArray<AcpSchema.McpServer> | null | undefined,
) =>
  config.httpMcpNewSessionErrorData !== undefined &&
  config.httpMcpErrorMethods.has(method) &&
  mcpServers?.some((server) => "type" in server && server.type === "http") === true
    ? Effect.fail(
        AcpError.AcpRequestError.internalError("Internal error", config.httpMcpNewSessionErrorData),
      )
    : Effect.void;

// Grok ACP advertises versioned model ids, never the CLI product name.
const grokAcpModels: ReadonlyArray<AcpCompat.ModelInfo> = [
  {
    modelId: "grok-4.6",
    name: "Grok 4.6",
    _meta: {
      totalContextTokens: 500_000,
      contextWindows: [256_000, 500_000],
      supportsReasoningEffort: true,
      reasoningEffort: "high",
      reasoningEfforts: [
        { id: "xhigh", value: "xhigh", label: "Extra High Effort", default: false },
        { id: "high", value: "high", label: "High Effort", default: true },
        { id: "low", value: "low", label: "Low Effort", default: false },
      ],
    },
  },
  { modelId: "grok-mock-alt", name: "Grok Mock Alt" },
];

export function createMockSessionConfig(config: AcpMockConfig) {
  let currentModeId = config.antigravityProfile
    ? (config.initialMode ?? "default")
    : config.copilotModesProfile
      ? copilotModeId("agent")
      : "ask";
  let currentModelId = config.antigravityProfile
    ? config.antigravityThirdPartyDefault
      ? "opus-5.5"
      : "gemini-test-low"
    : "default";
  let currentAntigravityThoughtLevel = "high";
  let parameterizedModelPicker = false;
  let currentReasoning = "medium";
  let currentContext = "272k";
  let currentFast = false;
  let currentAgent = "";

  const antigravityModels = [
    ...(config.antigravityThirdPartyDefault
      ? [{ modelId: "opus-5.5", name: "Claude Opus 5.5" }]
      : []),
    { modelId: "gemini-test-low", name: "Gemini Test Low" },
    { modelId: "gemini-test-high", name: "Gemini Test High" },
  ] satisfies ReadonlyArray<AcpCompat.ModelInfo>;

  const availableModes: ReadonlyArray<AcpCompat.SessionMode> = config.antigravityProfile
    ? [
        { id: "default", name: "Default" },
        { id: "auto_edit", name: "Auto edit" },
        { id: "yolo", name: "YOLO" },
      ]
    : config.copilotModesProfile
      ? [
          { id: copilotModeId("agent"), name: "Agent" },
          { id: copilotModeId("plan"), name: "Plan" },
          { id: copilotModeId("autopilot"), name: "Autopilot" },
        ]
      : [
          {
            id: "ask",
            name: "Ask",
            description: "Request permission before making any changes",
          },
          {
            id: "architect",
            name: "Architect",
            description: "Design and plan software systems without implementation",
          },
          {
            id: "code",
            name: "Code",
            description: "Write and modify code with full tool access",
          },
        ];

  function configOptions(): ReadonlyArray<AcpSchema.SessionConfigOption> {
    if (config.omitModelOptions) {
      return [];
    }
    if (config.antigravityProfile) {
      return [
        {
          configId: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: currentModelId,
          options: antigravityModels.map((model) => ({ value: model.modelId, name: model.name })),
        },
        {
          configId: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: currentModeId,
          options: availableModes.map((mode) => ({ value: mode.id, name: mode.name })),
        },
        ...(config.antigravityThoughtLevel && currentModelId !== "opus-5.5"
          ? [
              {
                configId: "thought_level",
                name: "Thinking Level",
                category: "thought_level",
                type: "select" as const,
                currentValue: currentAntigravityThoughtLevel,
                options:
                  currentModelId === "gemini-test-high"
                    ? [
                        { value: "low", name: "Low" },
                        { value: "medium", name: "Medium" },
                        { value: "high", name: "High" },
                      ]
                    : [
                        { value: "low", name: "Low" },
                        { value: "medium", name: "Medium" },
                        { value: "high", name: "High" },
                        { value: "xhigh", name: "Extra" },
                      ],
              },
            ]
          : []),
      ];
    }
    if (parameterizedModelPicker) {
      const baseOptions: Array<AcpSchema.SessionConfigOption> = [
        {
          configId: "mode",
          name: "Mode",
          ...(config.modeOptionCategory === "none" ? {} : { category: "mode" }),
          type: "select",
          currentValue: currentModeId,
          options: availableModes.map((mode) => ({
            value: mode.id,
            name: mode.name,
            ...(mode.description ? { description: mode.description } : {}),
          })),
        },
        {
          configId: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: currentModelId,
          options: [
            { value: "default", name: "Auto" },
            { value: "composer-2", name: "Composer 2" },
            { value: "gpt-5.4", name: "GPT-5.4" },
            { value: "claude-opus-4-6", name: "Opus 4.6" },
          ],
        },
      ];

      switch (currentModelId) {
        case "gpt-5.4":
          return [
            ...baseOptions,
            {
              configId: "reasoning",
              name: "Reasoning",
              category: "thought_level",
              type: "select",
              currentValue: currentReasoning,
              options: [
                { value: "none", name: "None" },
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
                { value: "extra-high", name: "Extra High" },
              ],
            },
            {
              configId: "context",
              name: "Context",
              category: "model_config",
              type: "select",
              currentValue: currentContext,
              options: [
                { value: "272k", name: "272K" },
                { value: "1m", name: "1M" },
              ],
            },
            {
              configId: "fast",
              name: "Fast",
              category: "model_config",
              type: "select",
              currentValue: String(currentFast),
              options: [
                { value: "false", name: "Off" },
                { value: "true", name: "Fast" },
              ],
            },
          ];
        case "composer-2":
          return [
            ...baseOptions,
            {
              configId: "fast",
              name: "Fast",
              category: "model_config",
              type: "select",
              currentValue: String(currentFast),
              options: [
                { value: "false", name: "Off" },
                { value: "true", name: "Fast" },
              ],
            },
          ];
        case "claude-opus-4-6":
          return [
            ...baseOptions,
            {
              configId: "reasoning",
              name: "Reasoning",
              category: "thought_level",
              type: "select",
              currentValue: currentReasoning,
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
            {
              configId: "thinking",
              name: "Thinking",
              category: "model_config",
              type: "boolean",
              currentValue: true,
            },
          ];
        default:
          return baseOptions;
      }
    }

    return [
      // Mirrors GitHub Copilot, whose default agent is the empty-valued choice.
      ...(config.emitEmptyDefaultAgentOption
        ? [
            {
              configId: "agent",
              name: "Agent",
              category: "_agent",
              type: "select" as const,
              currentValue: currentAgent,
              options: [
                { value: "", name: "Copilot" },
                { value: "example", name: "example" },
              ],
            },
          ]
        : []),
      {
        configId: "mode",
        name: "Mode",
        ...(config.modeOptionCategory === "none" ? {} : { category: config.modeOptionCategory }),
        type: "select" as const,
        currentValue: currentModeId,
        options: availableModes.map((mode) => ({
          value: mode.id,
          name: mode.name,
          ...(mode.description ? { description: mode.description } : {}),
        })),
      },
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select" as const,
        currentValue: currentModelId,
        options: [
          { value: "default", name: "Auto" },
          { value: "composer-2", name: "Composer 2" },
          { value: "composer-2[fast=true]", name: "Composer 2 Fast" },
          { value: "gpt-5.3-codex[reasoning=medium,fast=false]", name: "Codex 5.3" },
        ],
      },
    ];
  }

  function modelConfigOptionsFor(modelId: string): ReadonlyArray<AcpSchema.SessionConfigOption> {
    const previousModelId = currentModelId;
    try {
      currentModelId = modelId;
      return configOptions().filter(
        (option) => option.category !== "mode" && option.category !== "model",
      );
    } finally {
      currentModelId = previousModelId;
    }
  }

  function availableModels(): ReadonlyArray<{
    readonly value: string;
    readonly name: string;
    readonly configOptions: ReadonlyArray<AcpSchema.SessionConfigOption>;
  }> {
    return [
      { value: "default", name: "Auto" },
      { value: "composer-2", name: "Composer 2" },
      { value: "gpt-5.4", name: "GPT-5.4" },
      { value: "claude-opus-4-6", name: "Opus 4.6" },
    ].map((model) => ({
      value: model.value,
      name: model.name,
      configOptions: modelConfigOptionsFor(model.value),
    }));
  }

  function modeState(): AcpCompat.SessionModeState {
    return {
      currentModeId,
      availableModes,
    };
  }

  function modelState(): AcpCompat.SessionModelState {
    if (config.antigravityProfile) {
      return { currentModelId, availableModels: antigravityModels };
    }
    const modelId = grokAcpModels.some((model) => model.modelId === currentModelId)
      ? currentModelId
      : "grok-4.6";
    return {
      currentModelId: modelId,
      availableModels: grokAcpModels,
    };
  }

  function applyConfigOption(request: {
    readonly configId: string;
    readonly value: unknown;
  }): void {
    if (request.configId === "mode" && typeof request.value === "string") {
      currentModeId = request.value;
    }
    if (request.configId === "model" && typeof request.value === "string") {
      currentModelId = request.value;
      if (config.antigravityProfile && config.antigravityThoughtLevel) {
        currentAntigravityThoughtLevel = request.value === "gemini-test-high" ? "medium" : "high";
      }
    }
    if (request.configId === "thought_level" && typeof request.value === "string") {
      currentAntigravityThoughtLevel = request.value;
    }
    if (request.configId === "agent" && typeof request.value === "string") {
      currentAgent = request.value;
    }
    if (request.configId === "reasoning" && typeof request.value === "string") {
      currentReasoning = request.value;
    }
    if (request.configId === "context" && typeof request.value === "string") {
      currentContext = request.value;
    }
    if (request.configId === "fast") {
      currentFast = request.value === true || request.value === "true";
    }
  }

  return {
    configOptions,
    availableModels,
    modeState,
    modelState,
    setModeId: (modeId: string) => {
      currentModeId = modeId;
    },
    setParameterizedModelPicker: (enabled: boolean) => {
      parameterizedModelPicker = enabled;
    },
    setAntigravityThoughtLevel: (thoughtLevel: string) => {
      currentAntigravityThoughtLevel = thoughtLevel;
    },
    applyConfigOption,
  };
}

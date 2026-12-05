// @effect-diagnostics nodeBuiltinImport:off -- resolves fixture paths relative to this file
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { ProviderInstanceId } from "@hobotnica/contracts";
import { AcpRegistrySettings } from "@hobotnica/provider-acp-registry/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import {
  acpRegistryProbeFailure,
  acpRegistryProbeResult,
  makeAcpRegistryTextGeneration,
  normalizeAcpRegistryAuthMethods,
  normalizeAcpRegistryCommands,
  probeAcpRegistryConfiguration,
} from "@hobotnica/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@hobotnica/provider-acp-registry/server/AcpRegistrySupport";

const instanceId = ProviderInstanceId.make("acpRegistry_codex");
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/acp-mock-agent.ts");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

describe("ACP Registry probe", () => {
  it("returns advertised auth methods and de-duplicated models", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          auth: { logout: {} },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [
          { id: "chatgpt", name: "ChatGPT" },
          {
            id: "api-key",
            name: "API key",
            type: "env_var",
            vars: [{ name: "OPENAI_API_KEY", label: "OpenAI API key" }],
          },
          { id: "login", name: "Terminal login", type: "terminal" },
        ],
      },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gpt-5.4",
            options: [
              { value: "gpt-5.4", name: "GPT-5.4" },
              { value: "gpt-5.4", name: "Duplicate" },
            ],
          },
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "ask",
            options: [{ value: "ask", name: "Ask" }],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result).toEqual({
      instanceId,
      ready: true,
      icon: null,
      authMethods: [
        { id: "chatgpt", name: "ChatGPT", description: null, type: "agent" },
        {
          id: "api-key",
          name: "API key",
          description: null,
          type: "env_var",
          envVarNames: ["OPENAI_API_KEY"],
        },
        { id: "login", name: "Terminal login", description: null, type: "terminal" },
      ],
      models: [{ id: "gpt-5.4", name: "GPT-5.4", description: null }],
      currentModelId: "gpt-5.4",
      configOptions: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          options: [{ id: "high", label: "High" }],
          currentValue: "high",
          role: "reasoning",
        },
        {
          id: "mode",
          label: "Mode",
          type: "select",
          options: [{ id: "ask", label: "Ask" }],
          currentValue: "ask",
          role: "mode",
        },
      ],
      modelOptionIds: ["effort"],
      sessionManagement: {
        canList: true,
        canLoad: true,
        canResume: true,
        canLogout: true,
        canDelete: false,
        canConfigureProviders: false,
      },
    });
  });

  it("composes runnable terminal auth commands from the resolved spawn recipe", () => {
    const methods = normalizeAcpRegistryAuthMethods(
      [
        {
          id: "login",
          name: "Terminal login",
          type: "terminal",
          args: ["auth", "log in"],
          env: { FORCE_TTY: "1" },
        },
      ],
      { command: "/opt/agents/devin", args: ["--acp"] },
    );

    expect(methods).toEqual([
      {
        id: "login",
        name: "Terminal login",
        description: null,
        type: "terminal",
        command: "FORCE_TTY=1 /opt/agents/devin --acp auth 'log in'",
      },
    ]);
  });

  it("omits unsafe truncated auth commands instead of publishing broken shell", () => {
    const methods = normalizeAcpRegistryAuthMethods(
      [
        {
          id: "login",
          name: "Terminal login",
          type: "terminal",
          args: ["x".repeat(2_048)],
        },
      ],
      { command: "/opt/agents/devin", args: ["--acp"] },
    );

    expect(methods[0]).not.toHaveProperty("command");
  });

  it("omits overlong opaque model ids instead of publishing mutated ids", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "x".repeat(129),
            options: [
              { value: "x".repeat(129), name: "Too long" },
              { value: "valid", name: "Valid" },
            ],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([{ id: "valid", name: "Valid", description: null }]);
    expect(result.currentModelId).toBeNull();
  });

  it("preserves grouped model values and advertises reasoning choices", () => {
    const codexModel = '["codex","gpt-6.1-sol"]';
    const goModel = '["opencode-go","deepseek-v4.1-flash"]';
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: goModel,
            options: [
              {
                groupId: "codex",
                name: "Codex",
                options: [{ value: codexModel, name: "GPT-6.1 Sol" }],
              },
              {
                groupId: "opencode-go",
                name: "OpenCode Go",
                options: [{ value: goModel, name: "DeepSeek V4.1 Flash" }],
              },
            ],
          },
          {
            id: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              {
                groupId: "effort",
                name: "Effort",
                options: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([
      { id: codexModel, name: "GPT-6.1 Sol", description: null },
      { id: goModel, name: "DeepSeek V4.1 Flash", description: null },
    ]);
    expect(result.currentModelId).toBe(goModel);
    expect(result.configOptions).toEqual([
      {
        id: "reasoning",
        label: "Reasoning",
        type: "select",
        currentValue: "high",
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        role: "reasoning",
      },
    ]);
  });

  it.each(["config option", "session model state"] as const)(
    "retains the current model beyond the catalog cap from %s",
    (source) => {
      const models = Array.from({ length: 257 }, (_, index) => ({
        modelId: `model-${index}`,
        name: `Model ${index}`,
      }));
      const result = acpRegistryProbeResult(instanceId, {
        sessionId: "probe-session",
        initializeResult: { protocolVersion: 1 },
        sessionSetupResult: {
          sessionId: "probe-session",
          ...(source === "config option"
            ? {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "model-256",
                    options: models.map(({ modelId, name }) => ({ value: modelId, name })),
                  },
                ],
              }
            : { models: { currentModelId: "model-256", availableModels: models } }),
        },
        modelConfigId: source === "config option" ? "model" : undefined,
      } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

      expect(result.models).toHaveLength(256);
      expect(result.models[0]?.id).toBe("model-0");
      expect(result.models.at(-1)?.id).toBe("model-256");
      expect(result.currentModelId).toBe("model-256");
    },
  );

  it("keeps every distinct advertised command and de-duplicates the rest", () => {
    const commands = normalizeAcpRegistryCommands([
      {
        name: "create_plan",
        description: " Create a plan ",
        input: { type: "text", hint: " topic " },
      },
      { name: "CREATE_PLAN", description: "duplicate" },
      ...Array.from({ length: 140 }, (_, index) => ({
        name: `command_${index}`,
        description: "",
      })),
      { name: "$late-skill", description: "Advertised after 128 commands" },
    ]);

    expect(commands.slashCommands).toHaveLength(141);
    expect(commands.slashCommands.at(-1)).toEqual({ name: "command_139" });
    expect(commands.slashCommands[0]).toEqual({
      name: "create_plan",
      description: "Create a plan",
      input: { hint: "topic" },
    });
    expect(
      commands.slashCommands.filter((command) => command.name.toLowerCase() === "create_plan"),
    ).toHaveLength(1);
    expect(commands.skills.map((skill) => skill.name)).toEqual(["late-skill"]);
  });

  it("routes dollar-prefixed ACP commands to the provider skill menu", () => {
    expect(
      normalizeAcpRegistryCommands([
        { name: "$workspace-skill", description: "Run the workspace skill" },
        { name: "$WORKSPACE-SKILL", description: "duplicate" },
        { name: "$", description: "empty" },
        { name: "review", description: "Review changes" },
      ]),
    ).toEqual({
      slashCommands: [{ name: "review", description: "Review changes" }],
      skills: [
        {
          name: "workspace-skill",
          description: "Run the workspace skill",
          path: "acp://skill/workspace-skill",
          scope: "agent",
          enabled: true,
        },
      ],
    });
  });

  it.live.each(["succeeds", "fails"] as const)(
    "deletes its health-probe session when deletion is advertised and %s",
    (deleteOutcome) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-delete-" });
        const requestLogPath = NodePath.join(directory, "requests.ndjson");
        const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
          inspect: () => Effect.die("unused inspect"),
          resolve: () =>
            Effect.succeed({
              spawn: {
                command: "node",
                args: [mockAgentPath],
                env: {
                  ...process.env,
                  T3_ACP_V2_MANAGEMENT: "1",
                  T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                  ...(deleteOutcome === "fails" ? { T3_ACP_FAIL_DELETE_SESSION: "1" } : {}),
                },
              },
            }),
        });

        const result = yield* probeAcpRegistryConfiguration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent" }),
          cwd: process.cwd(),
          environment: process.env,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));
        expect(result.probe.ready).toBe(true);
        expect(result.probe.sessionManagement.canDelete).toBe(true);

        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(requests.filter((request) => request.method === "session/delete")).toEqual([
          expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each([
    { model: "default", omitModelOptions: false, customModels: [], writes: 0 },
    { model: "composer-2", omitModelOptions: false, customModels: [], writes: 1 },
    { model: "custom-model", omitModelOptions: false, customModels: ["custom-model"], writes: 1 },
  ])(
    "generates text and deletes its session with $model and omitted options $omitModelOptions",
    ({ model, omitModelOptions, customModels, writes }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-title-" });
        const requestLogPath = NodePath.join(directory, "requests.ndjson");
        let failResolution = false;
        const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
          inspect: () => Effect.die("unused inspect"),
          resolve: () =>
            failResolution
              ? Effect.fail(
                  new AcpRegistrySupport.AcpRegistryError({
                    reason: "runner_unavailable",
                    detail: "private provider failure",
                  }),
                )
              : Effect.succeed({
                  spawn: {
                    command: "node",
                    args: [mockAgentPath],
                    env: {
                      ...process.env,
                      T3_ACP_SESSION_LIFECYCLE: "1",
                      T3_ACP_V2_MANAGEMENT: "1",
                      T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                      T3_ACP_PROMPT_RESPONSE_TEXT: '{"title":"Migrate Sessions to Postgres"}',
                      T3_ACP_OMIT_MODEL_OPTIONS: omitModelOptions ? "1" : "0",
                    },
                  },
                }),
        });
        const textGeneration = yield* makeAcpRegistryTextGeneration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent", customModels }),
          environment: process.env,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

        const result = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Move session storage from Redis to Postgres",
          modelSelection: { instanceId, model },
        });

        expect(result.title).toBe("Migrate Sessions to Postgres");
        failResolution = true;
        const failure = yield* textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Generate a title",
            modelSelection: { instanceId, model: "default" },
          })
          .pipe(Effect.result);
        expect(failure).toMatchObject({
          _tag: "Failure",
          failure: { detail: "The ACP text generation request failed." },
        });
        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(
          requests.filter((request) => request.method === "session/set_config_option"),
        ).toHaveLength(writes);
        expect(requests.filter((request) => request.method === "session/set_model")).toHaveLength(
          0,
        );
        expect(requests.filter((request) => request.method === "session/delete")).toEqual([
          expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("distinguishes authentication failures from generic probe failures", () => {
    const advertised = normalizeAcpRegistryAuthMethods([
      { id: "grok-login", name: "Log in with Grok" },
    ]);
    const cause = new EffectAcpErrors.AcpRequestError({
      code: -32000,
      errorMessage: "login required",
    });
    const authFailure = acpRegistryProbeFailure(cause, advertised);
    expect(authFailure.reason).toBe("authentication_failed");
    expect(authFailure.message).toBe("The ACP agent could not complete authentication.");
    expect(authFailure.cause).toBe(cause);
    expect(authFailure.authMethods).toEqual([
      {
        id: "grok-login",
        name: "Log in with Grok",
        description: null,
        type: "agent",
      },
    ]);
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Authentication required",
          cause: "credentials missing",
        }),
      ).reason,
    ).toBe("authentication_failed");
    const genericCause = new EffectAcpErrors.AcpTransportError({
      detail: "connection closed",
      cause: "closed",
    });
    const genericFailure = acpRegistryProbeFailure(genericCause);
    expect(genericFailure.reason).toBe("probe_failed");
    expect(genericFailure.message).toBe("The ACP agent could not create a test session.");
    expect(genericFailure.cause).toBe(genericCause);
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed while logging request",
          cause: "logging failed",
        }),
      ).reason,
    ).toBe("probe_failed");
  });
  const runTextGeneration = (input: {
    readonly agentEnvironment: Record<string, string>;
    readonly settings: Record<string, unknown>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly sensitiveValues?: ReadonlyArray<string>;
    readonly modelSelection: {
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
    };
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-title-" });
      const requestLogPath = NodePath.join(directory, "requests.ndjson");
      const resolvedEnvironments: Array<NodeJS.ProcessEnv> = [];
      const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
        inspect: () => Effect.die("unused inspect"),
        resolve: (_settings, _cwd, environment = {}) =>
          Effect.sync(() => resolvedEnvironments.push(environment)).pipe(
            Effect.as({
              spawn: {
                command: "node",
                args: [mockAgentPath],
                env: {
                  ...process.env,
                  T3_ACP_SESSION_LIFECYCLE: "1",
                  T3_ACP_V2_MANAGEMENT: "1",
                  T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                  T3_ACP_PROMPT_RESPONSE_TEXT: '{"title":"Migrate Sessions to Postgres"}',
                  ...input.agentEnvironment,
                },
              },
            }),
          ),
      });
      const textGeneration = yield* makeAcpRegistryTextGeneration({
        instanceId,
        settings: decodeSettings(input.settings),
        environment: input.environment ?? process.env,
        ...(input.sensitiveValues === undefined ? {} : { sensitiveValues: input.sensitiveValues }),
      }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));
      const result = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "Move session storage from Redis to Postgres",
          modelSelection: { instanceId, ...input.modelSelection },
        })
        .pipe(Effect.result);
      const requests = (yield* fs.readFileString(requestLogPath))
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { method: string; params?: unknown });
      return { result, requests, resolvedEnvironments };
    });

  it.live.each([
    { model: "retired-model", omitModelOptions: false, detail: "does not offer the model" },
    { model: "composer-2", omitModelOptions: true, detail: "cannot switch to the model" },
  ])(
    "refuses to generate text with $model, omitted options $omitModelOptions, on another model",
    ({ model, omitModelOptions, detail }) =>
      Effect.gen(function* () {
        const { result, requests } = yield* runTextGeneration({
          agentEnvironment: { T3_ACP_OMIT_MODEL_OPTIONS: omitModelOptions ? "1" : "0" },
          settings: { agentId: "mock-agent" },
          modelSelection: { model },
        });
        expect(result).toMatchObject({ _tag: "Failure", failure: { detail: expect.any(String) } });
        if (result._tag === "Failure") expect(result.failure.detail).toContain(detail);
        expect(requests.map((request) => request.method)).not.toContain("session/prompt");
        expect(requests.filter((request) => request.method === "session/delete")).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("applies the advertised options the title request names, never a mode", () =>
    Effect.gen(function* () {
      const { result, requests } = yield* runTextGeneration({
        agentEnvironment: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL: "1" },
        settings: { agentId: "mock-agent" },
        modelSelection: {
          model: "gemini-test-high",
          options: [
            { id: "thought_level", value: "low" },
            { id: "mode", value: "yolo" },
            { id: "unadvertised", value: "on" },
          ],
        },
      });
      expect(result).toMatchObject({
        _tag: "Success",
        success: { title: "Migrate Sessions to Postgres" },
      });
      expect(
        requests
          .filter((request) => request.method === "session/set_config_option")
          .map((request) => request.params),
      ).toEqual([
        expect.objectContaining({ configId: "model", value: "gemini-test-high" }),
        expect.objectContaining({ configId: "thought_level", value: "low" }),
      ]);
      expect(requests.map((request) => request.method)).not.toContain("session/set_mode");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each(["max_tokens", "refusal", "cancelled"])(
    "fails a title whose prompt stopped with %s before reading its reply",
    (stopReason) =>
      Effect.gen(function* () {
        const { result } = yield* runTextGeneration({
          agentEnvironment: { T3_ACP_PROMPT_STOP_REASON: stopReason },
          settings: { agentId: "mock-agent" },
          modelSelection: { model: "default" },
        });
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            detail: `The ACP agent stopped before finishing its reply (${stopReason}).`,
          },
        });
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("never applies an uncategorized mode option or switches away from an auto model", () =>
    Effect.gen(function* () {
      const { result, requests } = yield* runTextGeneration({
        agentEnvironment: { T3_ACP_MODE_OPTION_CATEGORY: "none" },
        settings: { agentId: "mock-agent" },
        modelSelection: { model: "auto", options: [{ id: "mode", value: "architect" }] },
      });
      expect(result._tag).toBe("Success");
      expect(requests.map((request) => request.method)).not.toContain("session/set_config_option");
      expect(requests.map((request) => request.method)).not.toContain("session/set_model");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("surfaces a prompt's redacted error when it stops with an error", () =>
    Effect.gen(function* () {
      const { result } = yield* runTextGeneration({
        agentEnvironment: {
          T3_ACP_PROMPT_STOP_REASON: "error",
          T3_ACP_PROMPT_STOP_ERROR: JSON.stringify({
            code: -32603,
            message: "Internal error",
            data: { details: "401 Unauthorized: key zai-secret-key rejected" },
          }),
        },
        settings: { source: "local", commandPath: "/opt/glm/bin/glm-acp-agent" },
        sensitiveValues: ["zai-secret-key"],
        modelSelection: { model: "default" },
      });
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") return;
      expect(result.failure.detail).toContain("401");
      expect(result.failure.detail).not.toContain("zai-secret-key");
      expect(result.failure.cause).toMatchObject({ class: "permission_error", code: "401" });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("keeps GLM title sessions in a temporary session directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const userSessions = "/home/test/.local/state/glm-acp-agent/sessions";
      const { result, resolvedEnvironments } = yield* runTextGeneration({
        agentEnvironment: {},
        settings: { source: "local", commandPath: "/opt/glm/bin/glm-acp-agent" },
        environment: { ...process.env, ACP_GLM_SESSION_DIR: userSessions },
        modelSelection: { model: "default" },
      });
      expect(result._tag).toBe("Success");
      const sessionDirectory = resolvedEnvironments[0]?.ACP_GLM_SESSION_DIR;
      expect(sessionDirectory).toContain("hobotnica-glm-text-");
      expect(sessionDirectory).not.toBe(userSessions);
      expect(yield* fs.exists(sessionDirectory!)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("keeps GLM probe sessions in a temporary session directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const userSessions = "/home/test/.local/state/glm-acp-agent/sessions";
      const seen: Array<{ readonly directory: string | undefined; readonly existed: boolean }> = [];
      const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
        inspect: () => Effect.die("unused inspect"),
        resolve: (_settings, _cwd, environment = {}) =>
          fs.exists(environment.ACP_GLM_SESSION_DIR ?? "").pipe(
            Effect.orDie,
            Effect.map((existed) => {
              seen.push({ directory: environment.ACP_GLM_SESSION_DIR, existed });
              return {
                spawn: {
                  command: "node",
                  args: [mockAgentPath],
                  env: { ...process.env, T3_ACP_V2_MANAGEMENT: "1" },
                },
              };
            }),
          ),
      });
      const result = yield* probeAcpRegistryConfiguration({
        instanceId,
        settings: decodeSettings({ source: "local", commandPath: "/opt/glm/bin/glm" }),
        cwd: process.cwd(),
        environment: { ...process.env, ACP_GLM_SESSION_DIR: userSessions },
      }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));
      expect(result.probe.ready).toBe(true);
      expect(seen).toEqual([
        { directory: expect.stringContaining("hobotnica-glm-probe-"), existed: true },
      ]);
      expect(yield* fs.exists(seen[0]!.directory!)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

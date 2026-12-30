import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AcpRegistryOperationError,
  type CustomModelSetting,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerProvider,
} from "@hobotnica/contracts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@hobotnica/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as TestProviderHost from "@hobotnica/provider-testing/TestProviderHost";
import { createModelCapabilities, type CustomModelDefinition } from "@hobotnica/shared/model";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { ACP_SESSION_MODE_OPTION_ID } from "@hobotnica/provider-acp/server/sessionConfig";
import { AcpRegistrySettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  AcpRegistryDriver,
  acpRegistryProbedCacheEntry,
  acpRegistryProbeTtlMs,
  applyAcpRegistryAvailableCommands,
  applyAcpRegistryLiveConfiguration,
  buildCheckedAcpRegistrySnapshot,
  checkAcpRegistryProviderReadiness,
  checkAcpRegistryProviderStatus,
  isAcpRegistryCacheValid,
  updateAcpRegistryEnrichmentCache,
} from "./driver.ts";
import {
  acpRegistryAdvertisesModelCatalog,
  acpRegistryProbeResult,
  normalizeAcpRegistryLiveConfiguration,
} from "./probe.ts";
import { withGlmFlavorSnapshot } from "./glmFlavor.ts";
import { withAcpRegistryLearnedModelOptions } from "./learnedModelOptions.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const descriptors = entry.capabilities?.optionDescriptors ?? [];
  const name = entry.name !== entry.slug ? entry.name : undefined;
  if (!name && descriptors.length === 0) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(descriptors.length > 0
      ? { capabilities: createModelCapabilities({ optionDescriptors: descriptors }) }
      : {}),
  };
}
const identity = {
  instanceId: ProviderInstanceId.make("acpRegistry_test"),
  displayName: "Test ACP",
  accentColor: undefined,
  continuationKey: "acpRegistry:instance:acpRegistry_test",
};
const noSessionManagement = {
  canList: false,
  canLoad: false,
  canResume: false,
  canLogout: false,
  canDelete: false,
  canConfigureProviders: false,
} as const;

function catalogWithInspection(
  inspection: AcpRegistrySupport.AcpRegistryInspection,
): AcpRegistrySupport.AcpRegistryCatalog["Service"] {
  return {
    inspect: () => Effect.succeed(inspection),
    resolve: () => Effect.die("unused resolve"),
  };
}

function providerWithModels(
  models: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
  }>,
  currentModelId: string | null,
): ReturnType<typeof buildCheckedAcpRegistrySnapshot> {
  return buildCheckedAcpRegistrySnapshot({
    ...identity,
    settings: decodeSettings({ source: "registry", agentId: "test-agent" }),
    checkedAt: "2026-08-13T10:00:00.000Z",
    inspection: {
      status: "ready",
      agentId: "test-agent",
      version: "1.0.0",
    },
    probe: {
      probe: {
        instanceId: identity.instanceId,
        ready: true,
        icon: null,
        authMethods: [],
        models,
        currentModelId,
        configOptions: [],
        sessionManagement: noSessionManagement,
      },
      slashCommands: [],
      skills: [],
    },
  });
}

describe("acpRegistrySnapshotReadiness", () => {
  it("keeps the custom model display name and options saved by the Settings editor", () => {
    const fastMode = { id: "fast", label: "Fast mode", type: "boolean" } as const;
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        source: "registry",
        agentId: "test-agent",
        customModels: [
          toCustomModelSetting({
            slug: "gateway/my-model",
            name: "My model",
            capabilities: { optionDescriptors: [fastMode] },
          }),
        ],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "test-agent", version: "1.0.0" },
    });
    const model = snapshot.models.find((entry) => entry.slug === "gateway/my-model");
    expect(model?.name).toBe("My model");
    expect(model?.capabilities?.optionDescriptors).toEqual([fastMode]);
  });

  it("shows the version reported by a local ACP agent", () => {
    const probe = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: {
        protocolVersion: 1,
        agentInfo: { name: "Example agent", version: "1.5.9" },
      },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "local", commandPath: "example" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "example", version: null },
      probe: { probe, slashCommands: [], skills: [] },
    });
    expect(snapshot.version).toBe("1.5.9");
    const withoutVersion = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    expect(
      buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({ source: "local", commandPath: "example" }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: { status: "ready", agentId: "example", version: null },
        probe: { probe: withoutVersion, slashCommands: [], skills: [] },
      }).version,
    ).toBeNull();
  });

  it("treats a live empty command advertisement as an authoritative replacement", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "registry", agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "stale" }],
        skills: [{ name: "stale-skill", path: "stale", enabled: true }],
      },
    });

    const replaced = applyAcpRegistryAvailableCommands(
      provider,
      Option.some({ slashCommands: [], skills: [] }),
    );
    expect(replaced.slashCommands).toEqual([]);
    expect(replaced.skills).toEqual([]);
    expect(applyAcpRegistryAvailableCommands(provider, Option.none()).slashCommands).toEqual([
      { name: "stale" },
    ]);
    expect(provider.iconUrl).toBeUndefined();
    expect(provider.setup).toMatchObject({ canAuthenticate: false });
  });

  it("keeps authentication unknown when an agent permits a discovery session before sign-in", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "registry", agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [{ id: "browser", name: "Browser", description: null, type: "agent" }],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(snapshot.auth.status).toBe("unknown");
    expect(snapshot.setup?.canAuthenticate).toBe(true);
    expect(
      applyAcpRegistryLiveConfiguration(
        snapshot,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).auth.status,
    ).toBe("unknown");
  });

  it("overlays live configuration without dropping probe-owned session capabilities", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "registry", agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "probe-model", name: "Probe model", description: null }],
          currentModelId: "probe-model",
          configOptions: [],
          sessionManagement: {
            canList: true,
            canLoad: true,
            canResume: true,
            canLogout: true,
            canDelete: true,
            canConfigureProviders: true,
          },
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [{ id: "live-model", name: "Live model", description: null }],
          currentModelId: "live-model",
          configOptions: [],
          modelsFromModelSelect: false,
        },
        [],
      ),
    ).toMatchObject({
      auth: { status: "unknown", canLogout: true },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [{ slug: "live-model", isDefault: true }],
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).models,
    ).toEqual(provider.models);

    const liveOptions = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "high", label: "High" }],
        currentValue: "high",
      },
    ];
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [],
          currentModelId: null,
          configOptions: liveOptions,
          modelsFromModelSelect: false,
        },
        [],
      ).models,
    ).toMatchObject([
      {
        slug: "probe-model",
        isDefault: true,
        capabilities: { optionDescriptors: [{ id: "effort", currentValue: "high" }] },
      },
    ]);

    // Session configOptions describe the current model only.
    const sharedMode = {
      id: "mode",
      label: "Mode",
      type: "select" as const,
      options: [{ id: "ask", label: "Ask" }],
      currentValue: "ask",
    };
    const twoModelList = [
      { id: "glm", name: "GLM", description: null },
      { id: "opus", name: "Opus", description: null },
    ];
    const afterGlm = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: twoModelList,
        currentModelId: "glm",
        configOptions: [...liveOptions, sharedMode],
        modelOptionIds: ["effort"],
      },
      [],
    );
    const twoModels = afterGlm.models;
    expect(twoModels.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "effort" }, { id: "mode" }] },
    });
    expect(
      twoModels.find((model) => model.slug === "opus")?.capabilities?.optionDescriptors ?? [],
    ).toEqual([sharedMode]);
    // A later session on another model keeps the options learned for this one.
    const afterOpus = applyAcpRegistryLiveConfiguration(
      afterGlm,
      {
        models: twoModelList,
        currentModelId: "opus",
        configOptions: [{ ...liveOptions[0]!, id: "thinking" }, sharedMode],
        modelOptionIds: ["thinking"],
      },
      [],
    ).models;
    expect(afterOpus.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "mode" }, { id: "effort" }] },
    });
    expect(afterOpus.find((model) => model.slug === "opus")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "thinking" }, { id: "mode" }] },
    });

    // Other models take the levels they advertise in `_meta`.
    const effort = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: "high",
      options: [{ value: "high", name: "High" }],
    };
    const advertised = applyAcpRegistryLiveConfiguration(
      provider,
      normalizeAcpRegistryLiveConfiguration([effort], undefined, {
        currentModelId: "opus",
        availableModels: [
          { modelId: "opus", name: "Opus" },
          {
            modelId: "haiku",
            name: "Haiku",
            _meta: { reasoningEfforts: [{ value: "low", label: "Low" }], reasoningEffort: "low" },
          },
          { modelId: "glm", name: "GLM", _meta: { supportsReasoningEffort: false } },
        ],
      }),
      [],
    ).models.map((model) => model.capabilities?.optionDescriptors ?? []);
    expect(advertised).toEqual([
      [{ ...liveOptions[0]!, role: "reasoning" }],
      [
        {
          ...liveOptions[0]!,
          role: "reasoning",
          options: [{ id: "low", label: "Low" }],
          currentValue: "low",
        },
      ],
      [],
    ]);
  });

  it("keeps the probed thought_level default when a live session switches levels", () => {
    const thoughtLevel = (currentValue: string, levels: ReadonlyArray<string>) => ({
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select" as const,
      currentValue,
      options: levels.map((value) => ({ value, name: value })),
    });
    const glmModels = [
      { modelId: "glm-5.4", name: "GLM-5.4" },
      { modelId: "glm-5.3", name: "GLM-5.3" },
    ];
    const probed = normalizeAcpRegistryLiveConfiguration(
      [thoughtLevel("medium", ["low", "medium", "high"])],
      undefined,
      { currentModelId: "glm-5.4", availableModels: glmModels },
    );
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "local", commandPath: "/opt/glm/glm-acp-agent" }),
      checkedAt: "2026-12-01T10:00:00.000Z",
      inspection: { status: "ready", agentId: "glm-acp-agent", version: "0.4.0" },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: probed.models,
          currentModelId: probed.currentModelId,
          configOptions: probed.configOptions,
          ...(probed.modelOptionIds ? { modelOptionIds: probed.modelOptionIds } : {}),
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    const level = (snapshot: typeof provider) => {
      const descriptor = snapshot.models
        .find((model) => model.slug === "glm-5.4")
        ?.capabilities?.optionDescriptors?.find(({ id }) => id === "thought_level");
      return descriptor?.type === "select" ? descriptor : undefined;
    };
    expect(level(provider)?.currentValue).toBe("medium");

    const live = (currentValue: string, levels: ReadonlyArray<string>) =>
      normalizeAcpRegistryLiveConfiguration([thoughtLevel(currentValue, levels)], undefined, {
        currentModelId: "glm-5.4",
        availableModels: glmModels,
      });
    const switched = applyAcpRegistryLiveConfiguration(
      provider,
      live("high", ["low", "medium", "high", "max"]),
      [],
    );
    expect(level(switched)?.currentValue).toBe("medium");
    expect(level(switched)?.options.map(({ id }) => id)).toEqual(["low", "medium", "high", "max"]);
    // Repeated live updates stay anchored to the probed default.
    expect(
      level(
        applyAcpRegistryLiveConfiguration(
          switched,
          live("max", ["low", "medium", "high", "max"]),
          [],
        ),
      )?.currentValue,
    ).toBe("medium");
    // A default the agent no longer offers falls back to the live value.
    expect(
      level(applyAcpRegistryLiveConfiguration(switched, live("high", ["low", "high"]), []))
        ?.currentValue,
    ).toBe("high");
  });

  it("keeps each Mistral Vibe model's own thinking levels", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "registry", agentId: "mistral-vibe" }),
      checkedAt: "2026-11-18T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "mistral-vibe",
        version: "3.1.1",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    // Mistral Vibe 3.1.1 sends its levels under category "thinking", for the session's model only.
    const vibeSession = (model: string, levels: ReadonlyArray<string>) =>
      normalizeAcpRegistryLiveConfiguration([
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: ["mistral-large-4-0-3", "mistral-medium-3.5"].map((value) => ({
            value,
            name: value,
          })),
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thinking",
          type: "select",
          currentValue: "high",
          options: levels.map((value) => ({ value, name: value })),
        },
      ]);
    const thinking = (levels: ReadonlyArray<string>) => ({
      id: "thinking",
      label: "Thinking",
      type: "select",
      options: levels.map((id) => ({ id, label: id })),
      currentValue: "high",
      role: "reasoning",
    });
    const descriptors = (snapshot: typeof provider) =>
      snapshot.models.map((model) => [model.slug, model.capabilities?.optionDescriptors ?? []]);

    const onLarge = applyAcpRegistryLiveConfiguration(
      provider,
      vibeSession("mistral-large-4-0-3", ["low", "medium", "high"]),
      [],
    );
    expect(descriptors(onLarge)).toEqual([
      ["mistral-large-4-0-3", [thinking(["low", "medium", "high"])]],
      ["mistral-medium-3.5", []],
    ]);
    const onMedium = applyAcpRegistryLiveConfiguration(
      onLarge,
      vibeSession("mistral-medium-3.5", ["off", "high"]),
      [],
    );
    expect(descriptors(onMedium)).toEqual([
      ["mistral-large-4-0-3", [thinking(["low", "medium", "high"])]],
      ["mistral-medium-3.5", [thinking(["off", "high"])]],
    ]);
  });

  it("projects discovery without claiming authentication when no login methods are advertised", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        source: "registry",
        agentId: "test-agent",
        customModels: [" custom-model ", "gpt-discovered"],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "gpt-discovered", name: "GPT Discovered", description: null }],
          currentModelId: "gpt-discovered",
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "plan", description: "Create a plan", input: { hint: "topic" } }],
        skills: [{ name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true }],
      },
    });

    expect(snapshot.auth).toEqual({ status: "unknown", canLogout: false });
    expect(snapshot.supportsTextGeneration).toBeUndefined();
    expect(
      snapshot.models.map(({ slug, name, isCustom, isDefault }) => ({
        slug,
        name,
        isCustom,
        isDefault,
      })),
    ).toEqual([
      {
        slug: "gpt-discovered",
        name: "GPT Discovered",
        isCustom: false,
        isDefault: true,
      },
      {
        slug: "custom-model",
        name: "custom-model",
        isCustom: true,
        isDefault: undefined,
      },
    ]);
    expect(snapshot.slashCommands).toEqual([
      { name: "plan", description: "Create a plan", input: { hint: "topic" } },
    ]);
    expect(snapshot.skills).toEqual([
      { name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true },
    ]);
  });

  it("keeps a default model only when the agent advertises none", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "registry", agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(snapshot.models.map((model) => model.slug)).toEqual(["default"]);
    expect(snapshot.models[0]?.isDefault).toBe(true);
  });

  it.each(["registry", "local"] as const)(
    "reports failed authentication after successful %s inspection",
    (source) => {
      const snapshot = buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({
          source,
          ...(source === "local" ? { commandPath: "test-agent" } : { agentId: "test-agent" }),
          authMethodId: "grok-login",
        }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: {
          status: "ready",
          agentId: "test-agent",
          version: source === "local" ? null : "1.0.0",
        },
        probeError: new AcpRegistryOperationError({
          reason: "authentication_failed",
          message: "Login required.",
          authMethods: [
            {
              id: "api-key",
              name: "API key",
              description: null,
              type: "env_var",
            },
            {
              id: "grok-login",
              name: "Log in with Grok",
              description: null,
              type: "agent",
            },
          ],
        }),
      });

      expect(snapshot.modelRefreshError).toBe(snapshot.message);
      expect(snapshot.modelRefreshError).toContain("Log in with Grok");
      expect(snapshot).toMatchObject({
        installed: true,
        version: source === "local" ? null : "1.0.0",
        status: "warning",
        setup: { canAuthenticate: true },
        auth: {
          status: "unauthenticated",
          type: "agent",
          label: "Log in with Grok",
        },
        message: 'Sign in in provider settings using "Log in with Grok".',
      });
    },
  );

  it.effect("runs the disposable probe only after local inspection is ready", () =>
    Effect.gen(function* () {
      const settings = decodeSettings({ source: "registry", agentId: "test-agent" });
      const environment = { PATH: "/provider/bin" };
      let receivedEnvironment: NodeJS.ProcessEnv | undefined;
      const snapshot = yield* checkAcpRegistryProviderStatus(
        {
          ...identity,
          settings,
          cwd: "/workspace",
          environment,
        },
        (input) =>
          Effect.sync(() => {
            receivedEnvironment = input.environment;
            return {
              probe: {
                instanceId: identity.instanceId,
                ready: true as const,
                icon: null,
                authMethods: [],
                models: [{ id: "agent-model", name: "Agent Model", description: null }],
                currentModelId: "agent-model",
                configOptions: [],
                sessionManagement: noSessionManagement,
              },
              slashCommands: [{ name: "review" }],
              skills: [],
            };
          }),
      ).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
          }),
        ),
      );

      expect(receivedEnvironment).toEqual({ ...environment, MISE_OFFLINE: "1" });
      expect(snapshot).toMatchObject({
        auth: { status: "unknown" },
        models: [{ slug: "agent-model" }],
        slashCommands: [{ name: "review" }],
        skills: [],
      });
    }),
  );

  it.effect("publishes concrete local readiness before background ACP discovery", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkAcpRegistryProviderReadiness({
        ...identity,
        settings: decodeSettings({ source: "registry", agentId: "test-agent" }),
        environment: { PATH: "/provider/bin" },
      }).pipe(
        Effect.provideService(
          AcpRegistrySupport.AcpRegistryCatalog,
          catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
          }),
        ),
      );

      expect(snapshot).toMatchObject({
        installed: true,
        status: "ready",
        version: "1.0.0",
        auth: { status: "unknown" },
        message: "Checking ACP authentication, models, and commands in the background...",
      });
    }),
  );

  it("keeps a richer probed catalog when a live session reports one provisional model", () => {
    const provider = providerWithModels(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "qmodel", name: "Qwen", description: null },
        { id: "kmodel", name: "Kimi", description: null },
      ],
      "auto",
    );

    const fallbackSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "smodel", name: "Default", description: null }],
        currentModelId: "smodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(fallbackSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(fallbackSelected.models.find((m) => m.slug === "auto")?.isDefault).toBe(true);

    const liveSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "auto", name: "Auto", description: null }],
        currentModelId: "qmodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(liveSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(liveSelected.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
    expect(liveSelected.models.find((m) => m.slug === "auto")?.isDefault).not.toBe(true);
  });

  it("honors an explicit single-model select even when it is absent from the probe catalog", () => {
    const provider = providerWithModels(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "qmodel", name: "Qwen", description: null },
        { id: "kmodel", name: "Kimi", description: null },
      ],
      "auto",
    );

    const entitled = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "gmodel", name: "GPT-Pro", description: null }],
        currentModelId: "gmodel",
        configOptions: [],
        modelsFromModelSelect: true,
      },
      [],
    );
    expect(entitled.models.map((m) => m.slug)).toEqual(["gmodel"]);
    expect(entitled.models.find((m) => m.slug === "gmodel")?.isDefault).toBe(true);

    const narrowed = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "qmodel", name: "Qwen", description: null }],
        currentModelId: "qmodel",
        configOptions: [],
        modelsFromModelSelect: true,
      },
      [],
    );
    expect(narrowed.models.map((m) => m.slug)).toEqual(["qmodel"]);
    expect(narrowed.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
  });
});

describe("acpRegistryProbeTtlMs", () => {
  const models = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `model-${index}`,
      name: `Model ${index}`,
      description: null,
    }));
  const one = providerWithModels(models(1), "model-0");
  const two = providerWithModels(models(2), "model-0");

  it("backs off while an agent reports one model", () => {
    expect(acpRegistryProbeTtlMs(one)).toBe(30_000);
    expect(acpRegistryProbeTtlMs(one, 1)).toBe(30_000);
    expect(acpRegistryProbeTtlMs(one, 2)).toBe(60_000);
    expect(acpRegistryProbeTtlMs(one, 4)).toBe(240_000);
    expect(acpRegistryProbeTtlMs(one, 10)).toBe(300_000);
    expect(acpRegistryProbeTtlMs(two, 5)).toBe(15 * 60_000);
  });

  it("counts consecutive one-model probes and restarts on a catalog or a new version", () => {
    let entry: ReturnType<typeof acpRegistryProbedCacheEntry> | null = null;
    const ttlAfter = (provider: ServerProvider) => {
      entry = acpRegistryProbedCacheEntry({ previous: entry, provider, now: 1_000 });
      return entry.expiresAt - 1_000;
    };
    const updated = { ...one, version: "2.0.0" };
    expect([one, one, one, updated, updated, two, one].map(ttlAfter)).toEqual([
      30_000,
      60_000,
      120_000,
      30_000,
      60_000,
      15 * 60_000,
      30_000,
    ]);
  });

  it("keeps the backoff when a live session swaps the only model", () => {
    const cache = {
      generation: 1,
      entry: { provider: one, expiresAt: 1_000, provisionalProbes: 3 },
    };
    const live = (count: number) =>
      updateAcpRegistryEnrichmentCache({
        cache,
        configuration: {
          models: models(count + 1).slice(1),
          currentModelId: "model-1",
          configOptions: [],
          modelsFromModelSelect: true,
        },
        customModels: [],
        now: 5_000,
      }).entry;
    expect(live(1)).toMatchObject({ provisionalProbes: 3, expiresAt: 5_000 + 120_000 });
    expect(live(2)).toMatchObject({ provisionalProbes: 0, expiresAt: 5_000 + 15 * 60_000 });
  });
});

describe("acpRegistryEnrichmentCache", () => {
  it("reuses a local probe until expiry even when inspection has no version", () => {
    const entry = { provider: providerWithModels([], null), expiresAt: 1_000 };
    expect(isAcpRegistryCacheValid(entry, null, true, 999)).toBe(true);
    expect(isAcpRegistryCacheValid(entry, null, true, 1_000)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "2.0.0", false, 999)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "1.0.0", false, 999)).toBe(true);
  });
  const settledConfiguration = {
    models: [
      { id: "auto", name: "Auto", description: null },
      { id: "qmodel", name: "Qwen", description: null },
      { id: "kmodel", name: "Kimi", description: null },
    ],
    currentModelId: "auto",
    configOptions: [],
    modelsFromModelSelect: true,
  };

  it("does not renew the cache deadline when live configuration is replayed unchanged", () => {
    const provider = providerWithModels(settledConfiguration.models, "auto");
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };

    const replayed = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 2_000,
    });

    expect(replayed).toBe(cache);
    expect(replayed.entry?.expiresAt).toBe(1_000);
  });

  it("updates the cache and promotes the expiry when live configuration discovers a catalog", () => {
    const provider = providerWithModels(
      [{ id: "smodel", name: "Default", description: null }],
      "smodel",
    );
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 5_000,
    });

    expect(updated.entry?.provider.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect((updated.entry?.expiresAt ?? 0) - 5_000).toBe(15 * 60 * 1_000);
    expect(updated.generation).toBe(2);
  });

  it("keeps GLM-owned mode options out of the enrichment cache on live updates", () => {
    const provider = withGlmFlavorSnapshot(providerWithModels(settledConfiguration.models, "auto"));
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };
    const modeOption = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "bypass_permissions",
      options: ["default", "bypass_permissions"].map((value) => ({ value, name: value })),
    } as const;

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: normalizeAcpRegistryLiveConfiguration([modeOption], {
        currentModeId: "bypass_permissions",
        availableModes: [
          { id: "default", name: "default" },
          { id: "bypass_permissions", name: "bypass_permissions" },
        ],
      }),
      customModels: [],
      now: 2_000,
      transformProvider: withGlmFlavorSnapshot,
    });

    expect(updated).toBe(cache);
    for (const model of updated.entry?.provider.models ?? []) {
      expect(model.capabilities?.optionDescriptors?.some(({ role }) => role === "mode")).not.toBe(
        true,
      );
    }
    expect(updated.entry?.provider.supportedRuntimeModes).not.toContain("auto");
  });

  it("keeps a secondary model's learned default when a live session switches to it", () => {
    const thoughtLevel = (currentValue: string) => ({
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select" as const,
      currentValue,
      options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
    });
    const glmModels = [
      { modelId: "glm-5.4", name: "GLM-5.4" },
      { modelId: "glm-5.3", name: "GLM-5.3" },
    ];
    const configuration = (modelId: string, level: string) =>
      normalizeAcpRegistryLiveConfiguration([thoughtLevel(level)], undefined, {
        currentModelId: modelId,
        availableModels: glmModels,
      });
    const probed = configuration("glm-5.4", "medium");
    // The probe snapshot carries only the default model's levels; glm-5.3's come from discovery.
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "local", commandPath: "/opt/glm/glm-acp-agent" }),
      checkedAt: "2026-12-01T10:00:00.000Z",
      inspection: { status: "ready", agentId: "glm-acp-agent", version: "0.4.0" },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: probed.models,
          currentModelId: probed.currentModelId,
          configOptions: probed.configOptions,
          ...(probed.modelOptionIds ? { modelOptionIds: probed.modelOptionIds } : {}),
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    const level = (snapshot: ServerProvider | undefined) =>
      snapshot?.models
        .find((model) => model.slug === "glm-5.3")
        ?.capabilities?.optionDescriptors?.find(({ id }) => id === "thought_level")?.currentValue;
    expect(level(provider)).toBeUndefined();
    const discoveredDescriptors = applyAcpRegistryLiveConfiguration(
      provider,
      configuration("glm-5.3", "medium"),
      [],
    ).models.find((model) => model.slug === "glm-5.3")?.capabilities?.optionDescriptors;
    const learned = new Map([["glm-5.3", discoveredDescriptors ?? []]]);

    const updated = updateAcpRegistryEnrichmentCache({
      cache: { generation: 1, entry: { provider, expiresAt: 1_000 } },
      configuration: configuration("glm-5.3", "high"),
      customModels: [],
      now: 500,
      learned,
    });

    expect(level(updated.entry?.provider)).toBe("medium");
    // A refresh inside the TTL republishes the cached snapshot with learned options on top.
    const refreshed = updated.entry
      ? withAcpRegistryLearnedModelOptions(updated.entry.provider, learned)
      : undefined;
    expect(level(refreshed)).toBe("medium");
  });

  it("advances the cache epoch when a live update arrives before any probe lands", () => {
    const cache = { generation: 4, entry: null };

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 5_000,
    });

    expect(updated.generation).toBe(5);
    expect(updated.entry).toBeNull();
  });

  it("preserves cache generation and expiry on options-only live updates", () => {
    const optionsOnly = {
      models: [],
      currentModelId: "qmodel",
      configOptions: [],
      modelsFromModelSelect: false,
    };
    const emptyCache = { generation: 4, entry: null };
    expect(
      updateAcpRegistryEnrichmentCache({
        cache: emptyCache,
        configuration: optionsOnly,
        customModels: [],
        now: 5_000,
      }),
    ).toBe(emptyCache);

    const provider = providerWithModels(settledConfiguration.models, "auto");
    const populatedCache = { generation: 2, entry: { provider, expiresAt: 1_000 } };
    const updated = updateAcpRegistryEnrichmentCache({
      cache: populatedCache,
      configuration: optionsOnly,
      customModels: [],
      now: 5_000,
    });
    expect(updated.generation).toBe(2);
    expect(updated.entry?.expiresAt).toBe(1_000);
    expect(updated.entry?.provider.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
  });
});

describe("acpRegistryAdvertisesModelCatalog", () => {
  it("counts choices inside option groups and available model state", () => {
    expect(
      acpRegistryAdvertisesModelCatalog([
        {
          id: "model",
          name: "Model",
          type: "select" as const,
          category: "model" as const,
          currentValue: "auto",
          options: [
            {
              groupId: "qwen",
              name: "Qwen",
              options: [
                { value: "auto", name: "Auto" },
                { value: "qmodel", name: "Qwen3.8-Max" },
              ],
            },
          ],
        },
      ]),
    ).toBe(true);
    expect(
      acpRegistryAdvertisesModelCatalog([
        {
          id: "model",
          name: "Model",
          type: "select" as const,
          category: "model" as const,
          currentValue: "smodel",
          options: [{ value: "smodel", name: "Sonus" }],
        },
      ]),
    ).toBe(false);
    expect(acpRegistryAdvertisesModelCatalog(undefined)).toBe(false);
    expect(
      acpRegistryAdvertisesModelCatalog(undefined, {
        availableModels: [
          { modelId: "auto", name: "Auto", description: null },
          { modelId: "qmodel", name: "Qwen", description: null },
        ],
        currentModelId: "auto",
      }),
    ).toBe(true);
  });
});

const fakeAgentSource = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "fake", version: "1.5.9" } },
    });
  } else if (method === "session/new") {
    const modelIds = JSON.parse(readFileSync(process.argv[2], "utf8"));
    send({
      id,
      result: {
        sessionId: "probe-session",
        models: {
          currentModelId: modelIds[0],
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`;

// Reports `effort` levels for its current model only and logs each model switch.
const perModelEffortAgentSource = `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [logPath, modelsPath] = process.argv.slice(2);
const levels = JSON.parse(readFileSync(modelsPath, "utf8"));
const modelIds = Object.keys(levels);
let current = modelIds[0];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: current,
    options: modelIds.map((value) => ({ value, name: value })),
  },
  ...(levels[current] === null
    ? []
    : [
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: levels[current][0],
          options: levels[current].map((value) => ({ value, name: value })),
        },
      ]),
];
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "probe-session", configOptions: configOptions() } });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else if (method === "session/set_config_option" && params.configId === "model") {
    appendFileSync(logPath, params.value + "\\n");
    current = params.value;
    send({ id, result: { configOptions: configOptions() } });
  } else {
    send({ id, result: {} });
  }
});
`;

// Answers in glm-acp-agent's shape: a `mode` permission select beside `thought_level` and `model`.
const glmShapedAgentSource = `
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const modes = ["default", "accept_edits", "bypass_permissions"];
const configOptions = [
  {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [{ value: "high", name: "High" }, { value: "max", name: "Max" }],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: modes.map((value) => ({ value, name: value })),
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "glm-5.4",
    options: [{ value: "glm-5.4", name: "GLM-5.4" }, { value: "glm-5.3", name: "GLM-5.3" }],
  },
];
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "probe-session",
        configOptions,
        modes: { currentModeId: "default", availableModes: modes.map((id) => ({ id, name: id })) },
      },
    });
  } else if (method === "session/set_config_option") {
    send({ id, result: { configOptions } });
  } else {
    send({ id, result: {} });
  }
});
`;

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(driverLayer, { excludeTestServices: true })("AcpRegistryDriver", (it) => {
  it.effect("creates without inspecting the agent, which may fetch the registry", () =>
    Effect.gen(function* () {
      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ source: "registry", agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({ status: "unconfigured" }),
          inspect: () => Effect.die("inspected during creation"),
        }),
      );
      expect(yield* instance.snapshot.getSnapshot).toMatchObject({
        installed: false,
        message: "Checking ACP Registry agent readiness...",
      });
    }),
  );

  it.effect("drops cached and session-reported models when its caches are invalidated", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "other-model"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ source: "registry", agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
          }),
          resolve: () =>
            Effect.succeed({
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const modelSlugs = instance.snapshot.streamChanges.pipe(
        Stream.map((snapshot) => snapshot.models.map((model) => model.slug)),
      );
      const waitForModels = (expected: ReadonlyArray<string>) =>
        modelSlugs.pipe(
          Stream.filter((slugs) => slugs.join() === expected.join()),
          Stream.runHead,
        );

      const probed = yield* waitForModels(["old-model", "other-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      yield* coordinator.publishLiveConfiguration(
        identity.instanceId,
        normalizeAcpRegistryLiveConfiguration([], undefined, {
          currentModelId: "old-model",
          availableModels: [
            { modelId: "old-model", name: "old-model" },
            { modelId: "session-model", name: "session-model" },
          ],
        }),
      );
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "new-model"]));

      const refreshed = yield* waitForModels(["old-model", "new-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      expect(Option.isSome(yield* Fiber.join(refreshed))).toBe(true);
    }),
  );

  it.effect("starts the agent once per refresh, reusing the probe's sign-in methods", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      const startsPath = path.join(directory, "starts.log");
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const writeAgent = (method: string) =>
        fileSystem.writeFileString(
          agentPath,
          `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(startsPath)}, "${method}\\n");\n${fakeAgentSource.replace(
            "authMethods: []",
            `authMethods: [{ id: "${method}", name: "${method}" }]`,
          )}`,
        );
      yield* writeAgent("boot");
      const host = yield* ProviderHost.ProviderHost;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ source: "local", commandPath: "agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({ status: "ready", agentId: "agent", version: null }),
          resolve: () =>
            Effect.succeed({
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
        // Without the boot check, sign-in discovery is the only work that starts the agent here.
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          awaitServerReady: Effect.never,
        }),
      );
      const awaitMethod = (id: string) =>
        instance.auth!.subscribe("owner").pipe(
          Stream.filter((state) => state.methods?.[0]?.id === id),
          Stream.runHead,
        );
      yield* awaitMethod("boot");

      yield* writeAgent("refreshed");
      yield* instance.snapshot.refresh;
      yield* awaitMethod("refreshed");
      expect(yield* fileSystem.readFileString(startsPath)).toBe("boot\nrefreshed\n");
    }),
  );

  it.effect("keeps a local agent's reported version through the next readiness check", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ source: "local", commandPath: "agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "agent",
            version: null,
          }),
          resolve: () =>
            Effect.succeed({
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const probed = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.version === "1.5.9"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);

      const nextPublished = yield* instance.snapshot.streamChanges.pipe(
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      const next = yield* Fiber.join(nextPublished);
      expect(Option.map(next, (snapshot) => snapshot.version)).toEqual(Option.some("1.5.9"));
    }),
  );

  it.effect("keeps options learned for each model across a refresh", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ source: "registry", agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
          }),
          resolve: () =>
            Effect.succeed({
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const effortBySlug = (snapshot: ServerProvider) =>
        snapshot.models
          .map(
            (model) =>
              `${model.slug}:${(model.capabilities?.optionDescriptors ?? []).map((option) => option.id).join("+")}`,
          )
          .join();
      const waitFor = (expected: string) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => effortBySlug(snapshot) === expected),
          Stream.runHead,
        );
      const session = (currentModelId: string) =>
        normalizeAcpRegistryLiveConfiguration(
          [
            {
              id: "effort",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          undefined,
          {
            currentModelId,
            availableModels: [
              { modelId: "model-a", name: "model-a" },
              { modelId: "model-b", name: "model-b" },
            ],
          },
        );

      const probed = yield* waitFor("model-a:,model-b:").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      const learned = yield* waitFor("model-a:effort,model-b:effort").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-b"));
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-a"));
      yield* Fiber.join(learned);

      yield* instance.snapshot.refresh;
      expect(effortBySlug(yield* instance.snapshot.getSnapshot)).toBe(
        "model-a:effort,model-b:effort",
      );
    }),
  );

  const makePerModelEffortAgent = Effect.fn("makePerModelEffortAgent")(function* (
    levels: Readonly<Record<string, ReadonlyArray<string> | null>>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
    const agentPath = path.join(directory, "agent.mjs");
    const logPath = path.join(directory, "switches.log");
    const modelsPath = path.join(directory, "models.json");
    yield* fileSystem.writeFileString(agentPath, perModelEffortAgentSource);
    yield* fileSystem.writeFileString(logPath, "");
    yield* fileSystem.writeFileString(modelsPath, JSON.stringify(levels));
    return {
      spawn: { command: process.execPath, args: [agentPath, logPath, modelsPath] },
      modelSwitches: fileSystem
        .readFileString(logPath)
        .pipe(Effect.map((log) => log.split("\n").filter((line) => line.length > 0))),
    };
  });
  const createRegistryInstance = (
    instanceId: ProviderInstanceId,
    spawn: { readonly command: string; readonly args: ReadonlyArray<string> },
    version: string,
  ) =>
    AcpRegistryDriver.create({
      instanceId,
      displayName: identity.displayName,
      enabled: true,
      environment: [],
      config: decodeSettings({ source: "registry", agentId: "test-agent" }),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
        ...catalogWithInspection({
          status: "ready",
          agentId: "test-agent",
          version,
        }),
        resolve: () => Effect.succeed({ spawn }),
      }),
    );
  const effortLevels = (snapshot: ServerProvider) =>
    snapshot.models
      .map((model) => {
        const effort = model.capabilities?.optionDescriptors?.find(
          (option) => option.id === "effort",
        );
        const levels = effort?.type === "select" ? effort.options.map((option) => option.id) : [];
        return `${model.slug}:${levels.join("+")}`;
      })
      .join();
  const refreshUntilEffortLevels = (
    instance: Effect.Success<ReturnType<typeof createRegistryInstance>>,
    expected: string,
  ) =>
    Effect.gen(function* () {
      const reached = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => effortLevels(snapshot) === expected),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(reached);
    });

  // A session's report: the model select plus the current model's own effort levels.
  const liveSession = (
    models: ReadonlyArray<string>,
    model: string,
    levels: ReadonlyArray<string>,
  ) =>
    normalizeAcpRegistryLiveConfiguration([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: models.map((value) => ({ value, name: value })),
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: levels[0]!,
        options: levels.map((value) => ({ value, name: value })),
      },
    ]);

  it.effect("reads each visible model's own reasoning levels before its first session", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acpRegistry_discovery");
      yield* (yield* TestProviderHost.TestProviderHostSettings).set({
        ...DEFAULT_SERVER_SETTINGS,
        favorites: [{ provider: instanceId, model: "fav" }],
        providerModelPreferences: { [instanceId]: { hiddenModels: ["hidden"], modelOrder: [] } },
      });
      const agent = yield* makePerModelEffortAgent({
        default: ["medium", "high"],
        plain: null,
        other: ["low", "high"],
        hidden: ["low"],
        fav: ["none", "max"],
      });
      const instance = yield* createRegistryInstance(instanceId, agent.spawn, "1.0.0");

      yield* refreshUntilEffortLevels(
        instance,
        "default:medium+high,plain:,other:low+high,hidden:,fav:none+max",
      );
      // Favorites first, hidden models skipped, then the agent's own model restored.
      expect(yield* agent.modelSwitches).toEqual(["fav", "plain", "other", "default"]);

      // What a live session reports for a model outranks what discovery read for it.
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const models = ["default", "plain", "other", "hidden", "fav"];
      const live = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(
          (snapshot) =>
            effortLevels(snapshot) === "default:high,plain:,other:xhigh,hidden:,fav:none+max",
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(
        instanceId,
        liveSession(models, "other", ["xhigh"]),
      );
      yield* coordinator.publishLiveConfiguration(
        instanceId,
        liveSession(models, "default", ["high"]),
      );
      expect(Option.isSome(yield* Fiber.join(live))).toBe(true);
    }),
  );

  it.effect("reads every model of a catalog larger than one discovery batch in one refresh", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acpRegistry_large_catalog");
      const others = Array.from({ length: 30 }, (_, index) => `model-${index}`);
      yield* (yield* TestProviderHost.TestProviderHostSettings).set({
        ...DEFAULT_SERVER_SETTINGS,
        providerModelPreferences: {
          [instanceId]: { hiddenModels: [], modelOrder: [...others, "opus"] },
        },
      });
      const agent = yield* makePerModelEffortAgent({
        sonnet: ["medium"],
        ...Object.fromEntries(others.map((slug) => [slug, ["low"]])),
        opus: ["high", "max"],
      });
      const instance = yield* createRegistryInstance(instanceId, agent.spawn, "1.0.0");

      yield* refreshUntilEffortLevels(
        instance,
        ["sonnet:medium", ...others.map((slug) => `${slug}:low`), "opus:high+max"].join(),
      );
      expect(yield* agent.modelSwitches).toEqual([...others, "opus", "sonnet"]);
    }),
  );

  it.effect("keeps discovered reasoning levels across restarts until the agent updates", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acpRegistry_persisted");
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const agent = yield* makePerModelEffortAgent({
        default: ["medium", "high"],
        other: ["low", "high"],
      });
      const runInstance = (
        version: string,
        expected: string,
        then: (
          instance: Effect.Success<ReturnType<typeof createRegistryInstance>>,
        ) => Effect.Effect<void, never, Scope.Scope> = () => Effect.void,
      ) =>
        Effect.scoped(
          createRegistryInstance(instanceId, agent.spawn, version).pipe(
            Effect.tap((instance) => refreshUntilEffortLevels(instance, expected)),
            Effect.flatMap(then),
          ),
        );

      yield* runInstance("1.0.0", "default:medium+high,other:low+high");
      expect(yield* agent.modelSwitches).toEqual(["other", "default"]);

      // Reused after a restart; a live session then replaces the stored levels.
      yield* runInstance("1.0.0", "default:medium+high,other:low+high", (instance) =>
        Effect.gen(function* () {
          const replaced = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => effortLevels(snapshot) === "default:high,other:xhigh"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const models = ["default", "other"];
          yield* coordinator.publishLiveConfiguration(
            instanceId,
            liveSession(models, "other", ["xhigh"]),
          );
          yield* coordinator.publishLiveConfiguration(
            instanceId,
            liveSession(models, "default", ["high"]),
          );
          yield* Fiber.join(replaced);
          // The session ends with this instance; only the stored levels remain.
          yield* coordinator.clearLiveConfiguration(instanceId);
        }),
      );
      expect(yield* agent.modelSwitches).toEqual(["other", "default"]);

      yield* runInstance("1.0.0", "default:medium+high,other:xhigh");
      expect(yield* agent.modelSwitches).toEqual(["other", "default"]);

      // An agent update makes every stored level stale.
      yield* runInstance("2.0.0", "default:medium+high,other:low+high");
      expect(yield* agent.modelSwitches).toEqual(["other", "default", "other", "default"]);
    }),
  );

  it.effect(
    "supersedes stale live session models on a fresh probe while letting newer live sessions win",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-live-" });
        const agentPath = path.join(directory, "agent.mjs");
        const modelsPath = path.join(directory, "models.json");
        yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
        yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-a", "new-b"]));
        const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
        const instanceId = ProviderInstanceId.make("acpRegistry_periodic_supersede");

        let resolveGate:
          | {
              readonly entered: Deferred.Deferred<void>;
              readonly release: Deferred.Deferred<void>;
            }
          | undefined;

        const instance = yield* AcpRegistryDriver.create({
          instanceId,
          displayName: identity.displayName,
          enabled: true,
          environment: [],
          config: decodeSettings({ source: "registry", agentId: "test-agent" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection({
              status: "ready",
              agentId: "test-agent",
              version: "1.0.0",
            }),
            resolve: () =>
              Effect.gen(function* () {
                const gate = resolveGate;
                if (gate !== undefined) {
                  yield* Deferred.succeed(gate.entered, undefined);
                  yield* Deferred.await(gate.release);
                }
                return {
                  spawn: { command: process.execPath, args: [agentPath, modelsPath] },
                };
              }),
          }),
        );

        const waitForModels = (expected: ReadonlyArray<string>) =>
          instance.snapshot.streamChanges.pipe(
            Stream.map((snapshot) => snapshot.models.map((model) => model.slug)),
            Stream.filter((slugs) => slugs.join() === expected.join()),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );

        // Stale session catalog already present before a fresh probe runs.
        yield* coordinator.publishLiveConfiguration(
          instanceId,
          normalizeAcpRegistryLiveConfiguration([], undefined, {
            currentModelId: "old-a",
            availableModels: [
              { modelId: "old-a", name: "old-a" },
              { modelId: "old-b", name: "old-b" },
            ],
          }),
        );

        const superseded = yield* waitForModels(["old-a", "new-b"]);
        yield* instance.snapshot.refresh;
        expect(Option.isSome(yield* Fiber.join(superseded))).toBe(true);
        expect(Option.isNone(yield* coordinator.getLiveConfiguration(instanceId))).toBe(true);

        // Next readiness check keeps the accepted catalog after live config was cleared.
        yield* instance.snapshot.refresh;
        expect((yield* instance.snapshot.getSnapshot).models.map((m) => m.slug)).toEqual([
          "old-a",
          "new-b",
        ]);

        // A newer live update published while a probe is in flight is preserved after probe reconciliation.
        yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-a", "probed-c"]));
        resolveGate = {
          entered: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        yield* instance.invalidateCaches ?? Effect.void;
        yield* instance.snapshot.refresh;
        yield* Deferred.await(resolveGate.entered);

        const optionsOnlyLive = normalizeAcpRegistryLiveConfiguration(
          [],
          undefined,
          {
            currentModelId: "probed-c",
            availableModels: [
              { modelId: "old-a", name: "old-a" },
              { modelId: "probed-c", name: "probed-c" },
            ],
          },
          { includeCatalog: false },
        );
        yield* coordinator.publishLiveConfiguration(instanceId, optionsOnlyLive);

        const reconciled = yield* waitForModels(["old-a", "probed-c"]);
        yield* Deferred.succeed(resolveGate.release, undefined);
        expect(Option.isSome(yield* Fiber.join(reconciled))).toBe(true);
        // The live update that arrived mid-probe was not cleared by the older probe.
        expect(Option.isSome(yield* coordinator.getLiveConfiguration(instanceId))).toBe(true);
        expect(
          (yield* instance.snapshot.getSnapshot).models.find((m) => m.slug === "probed-c")
            ?.isDefault,
        ).toBe(true);
      }),
  );

  const openGlmShapedInstance = Effect.fn("openGlmShapedInstance")(function* (agentId: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-glm-" });
    const agentPath = path.join(directory, "agent.mjs");
    yield* fileSystem.writeFileString(agentPath, glmShapedAgentSource);
    const resolvedEnvironments: Array<NodeJS.ProcessEnv | undefined> = [];
    const instance = yield* AcpRegistryDriver.create({
      instanceId: identity.instanceId,
      displayName: identity.displayName,
      enabled: true,
      environment: [{ name: "ZAI_API_KEY", value: "instance-key.Secret1234", sensitive: true }],
      config: decodeSettings({ source: "registry", agentId }),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
        ...catalogWithInspection({ status: "ready", agentId, version: "1.17.1" }),
        resolve: (_settings, _cwd, environment) =>
          Effect.sync(() => {
            resolvedEnvironments.push(environment);
            return { spawn: { command: process.execPath, args: [agentPath] } };
          }),
      }),
      Effect.provideService(HostProcess.Environment, { Z_AI_API_KEY: "host-key.Other5678" }),
    );
    const published: Array<ServerProvider> = [];
    yield* instance.snapshot.streamChanges.pipe(
      Stream.runForEach((snapshot) => Effect.sync(() => published.push(snapshot))),
      Effect.forkScoped({ startImmediately: true }),
    );
    const waitFor = (predicate: (snapshot: ServerProvider) => boolean) =>
      instance.snapshot.streamChanges.pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
    const optionIds = (snapshot: ServerProvider) =>
      snapshot.models.flatMap(
        (model) => model.capabilities?.optionDescriptors?.map(({ id }) => id) ?? [],
      );
    const thoughtLevel = (snapshot: ServerProvider) =>
      snapshot.models
        .find((model) => model.slug === "glm-5.4")
        ?.capabilities?.optionDescriptors?.find(({ id }) => id === "thought_level");
    const probed = yield* waitFor((snapshot) => thoughtLevel(snapshot) !== undefined);
    yield* instance.snapshot.refresh;
    const probedSnapshot = Option.getOrThrow(yield* Fiber.join(probed));
    // The live session adds a level and runs at `max`; the snapshot takes the level only.
    const live = yield* waitFor((snapshot) => {
      const level = thoughtLevel(snapshot);
      return level?.type === "select" && level.options.some(({ id }) => id === "low");
    });
    yield* (yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator).publishLiveConfiguration(
      identity.instanceId,
      normalizeAcpRegistryLiveConfiguration(
        [
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "max",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
              { value: "max", name: "Max" },
            ],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "bypass_permissions",
            options: ["default", "accept_edits", "bypass_permissions"].map((value) => ({
              value,
              name: value,
            })),
          },
        ],
        {
          currentModeId: "bypass_permissions",
          availableModes: [
            { id: "default", name: "default" },
            { id: "bypass_permissions", name: "bypass_permissions" },
          ],
        },
      ),
    );
    const liveSnapshot = Option.getOrThrow(yield* Fiber.join(live));
    return {
      probedSnapshot,
      liveSnapshot,
      published,
      optionIds,
      thoughtLevel,
      resolvedEnvironments,
    };
  });

  it.effect("owns GLM's permission mode, offers its runtime modes, and bridges its API key", () =>
    Effect.gen(function* () {
      const glm = yield* openGlmShapedInstance("glm-acp-agent");
      for (const snapshot of [glm.probedSnapshot, glm.liveSnapshot]) {
        // No `auto`: the client policy, not an agent-side reviewer, enforces every mode.
        expect(snapshot.supportedRuntimeModes).toEqual([
          "approval-required",
          "auto-accept-edits",
          "full-access",
        ]);
        expect(glm.optionIds(snapshot)).toContain("thought_level");
        // The live session's `max` never becomes the default offered to new threads.
        expect(glm.thoughtLevel(snapshot)?.currentValue).toBe("high");
      }
      for (const snapshot of glm.published) {
        expect(glm.optionIds(snapshot)).not.toContain("mode");
        expect(glm.optionIds(snapshot)).not.toContain(ACP_SESSION_MODE_OPTION_ID);
      }
      expect(glm.resolvedEnvironments.length).toBeGreaterThan(0);
      for (const environment of glm.resolvedEnvironments) {
        expect(environment?.Z_AI_API_KEY).toBe("instance-key.Secret1234");
      }

      const other = yield* openGlmShapedInstance("test-agent");
      expect(other.probedSnapshot.supportedRuntimeModes).toBeUndefined();
      expect(other.optionIds(other.probedSnapshot)).toContain("mode");
      expect(other.optionIds(other.liveSnapshot)).toContain("mode");
      expect(other.resolvedEnvironments.length).toBeGreaterThan(0);
      for (const environment of other.resolvedEnvironments) {
        expect(environment?.Z_AI_API_KEY).toBe("host-key.Other5678");
        expect(environment?.ZAI_API_KEY).toBe("instance-key.Secret1234");
      }
    }),
  );
});

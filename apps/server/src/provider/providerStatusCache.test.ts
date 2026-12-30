import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@hobotnica/contracts";
import { createModelCapabilities } from "@hobotnica/shared/model";
import { assert, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  readProviderStatusCache,
} from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("providerStatusCache", (it) => {
  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            isCustom: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        message: cachedCodex.message,
      },
    );
  });

  it.effect("reads a cache written before the update pipeline was retired", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const filePath = yield* fileSystem.makeTempFileScoped({ prefix: "t3-provider-cache-" });
      const compatibilityAdvisory = {
        status: "supported",
        message: null,
        recommendedVersion: null,
        recommendedRange: null,
      } as const;
      const provider = makeProvider(CODEX_DRIVER, { compatibilityAdvisory });
      yield* fileSystem.writeFileString(
        filePath,
        JSON.stringify({
          ...provider,
          compatibilityAdvisory: { ...compatibilityAdvisory, latestVersionStatus: "supported" },
          versionAdvisory: {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "2.0.0",
            updateCommand: "npm install -g @openai/codex@latest",
            canUpdate: true,
            checkedAt: "2026-04-11T00:00:00.000Z",
            message: null,
          },
          updateState: {
            status: "failed",
            startedAt: null,
            finishedAt: null,
            message: null,
            output: null,
          },
        }),
      );
      assert.deepStrictEqual(yield* readProviderStatusCache(filePath), provider);
    }),
  );

  it("does not resurrect cached custom models that settings no longer declare", () => {
    const builtIn = {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    } as const;
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      models: [
        builtIn,
        {
          slug: "removed-custom",
          name: "removed-custom",
          isCustom: true,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, { models: [builtIn] });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }).models,
      [builtIn],
    );
  });

  it("ignores stale cached enabled state when the provider is now disabled", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      message: "Cached ready status",
    });
    const disabledFallback = makeProvider(CODEX_DRIVER, {
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      message: "Codex is disabled in T3 Code settings.",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: disabledFallback,
      }),
      disabledFallback,
    );
  });

  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      provider: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider;
    const mismatchedCachedCodex = makeProvider(CODEX_DRIVER, {
      instanceId: ProviderInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
  });

  it("drops cached non-Google models when hydrating Antigravity and keeps a Google default", () => {
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const cachedAntigravity = makeProvider(antigravityDriver, {
      models: [
        {
          slug: "opus-5.5",
          name: "Claude Opus 5.5",
          isCustom: false,
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          capabilities: emptyCapabilities,
        },
        {
          slug: "gpt-oss-120b-medium",
          name: "GPT-OSS 120B (Medium)",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackAntigravity = makeProvider(antigravityDriver, {
      status: "warning",
      auth: { status: "unknown" },
      models: [],
    });

    const hydrated = hydrateCachedProvider({
      cachedProvider: cachedAntigravity,
      fallbackProvider: fallbackAntigravity,
    });
    assert.deepStrictEqual(
      hydrated.models.map((model) => model.slug),
      ["gemini-4-neon"],
    );
    assert.strictEqual(hydrated.models[0]?.isDefault, true);
    assert.deepStrictEqual(hydrated.models[0]?.aliases, [ANTIGRAVITY_DEFAULT_MODEL]);
  });

  it("drops cached deepseek-v4-pro entries when hydrating DeepSeek", () => {
    const deepseekDriver = ProviderDriverKind.make("deepseek");
    const cachedDeepSeek = makeProvider(deepseekDriver, {
      models: [
        {
          slug: "deepseek-flash",
          name: "DeepSeek Flash",
          isCustom: false,
          isDefault: true,
          capabilities: emptyCapabilities,
        },
        {
          slug: "deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
        {
          slug: '["deepseek-account","deepseek-v4-pro"]',
          name: "DeepSeek V4 Pro",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackDeepSeek = makeProvider(deepseekDriver, {
      status: "warning",
      auth: { status: "unknown" },
      models: [
        {
          slug: "deepseek-flash",
          name: "DeepSeek Flash",
          isCustom: false,
          isDefault: true,
          capabilities: emptyCapabilities,
        },
      ],
    });

    const hydrated = hydrateCachedProvider({
      cachedProvider: cachedDeepSeek,
      fallbackProvider: fallbackDeepSeek,
    });
    assert.deepStrictEqual(
      hydrated.models.map((model) => model.slug),
      ["deepseek-flash"],
    );
  });
});

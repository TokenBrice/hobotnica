import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind } from "@hobotnica/contracts";
import * as ModelCatalog from "@hobotnica/provider-core/server/ModelCatalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ModelManifest from "./ModelManifest.ts";

describe("resolveProviderCatalog", () => {
  it.each([
    { releasedAt: "2026-01-01", now: "2026-01-01T00:00:00Z", badge: "new" },
    { releasedAt: "2026-01-01", now: "2026-01-07T23:59:59.999Z", badge: "new" },
    { releasedAt: "2026-01-01", now: "2026-01-08T00:00:00Z", badge: undefined },
    { releasedAt: "2026-01-01", now: "2026-02-01T00:00:00Z", badge: undefined },
    { releasedAt: "2026-01-02T00:00:00Z", now: "2026-01-01T00:00:00Z", badge: undefined },
    { releasedAt: undefined, now: "2026-01-01T00:00:00Z", badge: undefined },
    { releasedAt: "invalid", now: "2026-01-01T00:00:00Z", badge: undefined },
  ])("derives the new badge from releasedAt=$releasedAt at $now", ({ releasedAt, now, badge }) => {
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      providers: {
        synthetic: {
          profiles: {},
          models: [
            {
              slug: "model-next",
              name: "Model Next",
              status: "current",
              ...(releasedAt === undefined ? {} : { releasedAt }),
            },
            {
              slug: "model-legacy",
              name: "Model Legacy",
              status: "legacy",
              releasedAt: now,
            },
          ],
        },
      },
    };
    const catalog = ModelManifest.resolveProviderCatalog(
      manifest,
      ProviderDriverKind.make("synthetic"),
      Date.parse(now),
    );
    assert.strictEqual(catalog?.models[0]?.badge, badge);
    assert.strictEqual(catalog?.models[1]?.badge, undefined);
  });

  it.effect("expires badges when rereading the static catalog", () => {
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      providers: {
        synthetic: {
          profiles: {},
          models: [
            {
              slug: "model-next",
              name: "Model Next",
              status: "current",
              releasedAt: "1970-01-01T00:00:00Z",
            },
          ],
        },
      },
    };
    return Effect.gen(function* () {
      const service = yield* ModelCatalog.ModelCatalog;
      const readCatalog = service.current(ProviderDriverKind.make("synthetic"));
      assert.strictEqual((yield* readCatalog)?.models[0]?.badge, "new");
      yield* TestClock.adjust("7 days");
      assert.strictEqual((yield* readCatalog)?.models[0]?.badge, undefined);
    }).pipe(
      Effect.provide(
        ModelManifest.layerModelCatalog.pipe(
          Layer.provide(
            Layer.succeed(ModelManifest.ModelManifest, {
              current: manifest,
            }),
          ),
        ),
      ),
    );
  });

  it("rejects invalid catalog references", () => {
    const invalidCatalog = (input: {
      readonly models: NonNullable<ModelManifest.ModelManifestData["providers"]>[string]["models"];
      readonly defaultChat?: string;
    }): ModelManifest.ModelManifestData => ({
      version: 1,
      currentModels: {},
      providers: {
        synthetic: {
          ...(input.defaultChat ? { defaults: { chat: input.defaultChat } } : {}),
          profiles: {},
          models: input.models,
        },
      },
    });

    for (const invalid of [
      invalidCatalog({
        models: [
          { slug: "duplicate", name: "First", status: "current" },
          { slug: "duplicate", name: "Second", status: "current" },
        ],
      }),
      invalidCatalog({
        models: [
          {
            slug: "missing-profile",
            name: "Missing Profile",
            status: "current",
            profile: "missing",
          },
        ],
      }),
      invalidCatalog({
        models: [{ slug: "present", name: "Present", status: "current" }],
        defaultChat: "absent",
      }),
    ]) {
      assert.isNull(
        ModelManifest.resolveProviderCatalog(invalid, ProviderDriverKind.make("synthetic")),
      );
    }
  });

  it("omits retired deepseek-v4-pro from the bundled DeepSeek catalog", () => {
    const deepseekCatalog = ModelManifest.resolveProviderCatalog(
      ModelManifest.BUNDLED_MODEL_MANIFEST,
      ProviderDriverKind.make("deepseek"),
    );
    assert.isNotNull(deepseekCatalog);
    assert.deepStrictEqual(
      deepseekCatalog.models.map((model) => model.slug),
      ["deepseek-flash"],
    );
    assert.deepStrictEqual(ModelManifest.BUNDLED_MODEL_MANIFEST.currentModels["deepseek"], [
      "deepseek-flash",
    ]);
  });

  it("lists gemini-helium as current, marks gemini-4-hydrogen legacy, and defers Antigravity default", () => {
    const antigravityCatalog = ModelManifest.resolveProviderCatalog(
      ModelManifest.BUNDLED_MODEL_MANIFEST,
      ProviderDriverKind.make("antigravity"),
      Date.parse("2026-12-18T18:00:00Z"),
    );
    assert.isNotNull(antigravityCatalog);
    assert.isUndefined(antigravityCatalog.defaultChatModel);
    const currentAntigravity = ModelManifest.BUNDLED_MODEL_MANIFEST.currentModels["antigravity"];
    assert.isDefined(currentAntigravity);
    assert.include(currentAntigravity, "gemini-helium");
    assert.notInclude(currentAntigravity, "gemini-4-hydrogen");
    const helium = antigravityCatalog.models.find((model) => model.slug === "gemini-helium");
    const carbon = antigravityCatalog.models.find((model) => model.slug === "gemini-4-carbon");
    const hydrogen = antigravityCatalog.models.find((model) => model.slug === "gemini-4-hydrogen");
    const orchestrator = antigravityCatalog.models.find(
      (model) => model.slug === "gemini-pro-orchestrator-neon",
    );
    assert.deepInclude(helium, { status: "current", badge: "new" });
    assert.strictEqual(hydrogen?.status, "legacy");
    const levelsOf = (entry: typeof helium) => {
      const descriptor = entry?.capabilities?.optionDescriptors?.[0];
      return descriptor?.type === "select"
        ? {
            id: descriptor.id,
            currentValue: descriptor.currentValue,
            options: descriptor.options.map((choice) => choice.id),
          }
        : null;
    };
    assert.deepStrictEqual(levelsOf(helium), {
      id: "thought_level",
      currentValue: "high",
      options: ["low", "medium", "high", "xhigh"],
    });
    assert.deepStrictEqual(levelsOf(carbon), {
      id: "thought_level",
      currentValue: "high",
      options: ["low", "medium", "high"],
    });
    assert.deepStrictEqual(levelsOf(hydrogen), {
      id: "thought_level",
      currentValue: "medium",
      options: ["low", "medium", "high", "xhigh"],
    });
    assert.deepStrictEqual(orchestrator?.capabilities, { optionDescriptors: [] });
  });

  it("adopts Claude Opus 5.6 and Sonnet 5.6 as current defaults and moves 5.5 to legacy", () => {
    const claudeCatalog = ModelManifest.resolveProviderCatalog(
      ModelManifest.BUNDLED_MODEL_MANIFEST,
      ProviderDriverKind.make("claudeAgent"),
      Date.parse("2026-12-21T20:00:00Z"),
    );
    assert.isNotNull(claudeCatalog);
    assert.strictEqual(claudeCatalog.defaultChatModel, "claude-opus-5-6");
    const currentClaude = ModelManifest.BUNDLED_MODEL_MANIFEST.currentModels["claudeAgent"];
    assert.isDefined(currentClaude);
    assert.include(currentClaude, "claude-opus-5-6");
    assert.include(currentClaude, "claude-sonnet-5-6");
    assert.notInclude(currentClaude, "claude-opus-5-5");
    assert.notInclude(currentClaude, "claude-sonnet-5-5");

    const opus56 = claudeCatalog.models.find((model) => model.slug === "claude-opus-5-6");
    const sonnet56 = claudeCatalog.models.find((model) => model.slug === "claude-sonnet-5-6");
    const opus55 = claudeCatalog.models.find((model) => model.slug === "claude-opus-5-5");
    const sonnet55 = claudeCatalog.models.find((model) => model.slug === "claude-sonnet-5-5");

    assert.deepInclude(opus56, { status: "current", badge: "new" });
    assert.deepInclude(sonnet56, { status: "current", badge: "new" });
    assert.include(opus56?.aliases ?? [], "opus");
    assert.include(sonnet56?.aliases ?? [], "sonnet");
    assert.strictEqual(opus55?.status, "legacy");
    assert.strictEqual(sonnet55?.status, "legacy");
    assert.notInclude(opus55?.aliases ?? [], "opus");
    assert.notInclude(sonnet55?.aliases ?? [], "sonnet");

    // Current models come before legacy models in flat model dropdowns.
    const firstLegacyIndex = claudeCatalog.models.findIndex((model) => model.status === "legacy");
    const lastCurrentIndex = claudeCatalog.models.findLastIndex(
      (model) => model.status === "current",
    );
    assert.isAbove(firstLegacyIndex, lastCurrentIndex);

    const effortDefaultOf = (entry: typeof opus56) => {
      const effort = entry?.capabilities?.optionDescriptors?.find((d) => d.id === "effort");
      return effort?.type === "select"
        ? effort.options.find((choice) => choice.isDefault)?.id
        : undefined;
    };
    const optionIdsOf = (entry: typeof opus56) =>
      entry?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id) ?? [];

    assert.strictEqual(effortDefaultOf(opus56), "medium");
    assert.strictEqual(effortDefaultOf(sonnet56), "medium");
    assert.deepStrictEqual(optionIdsOf(opus56), ["effort", "ultracode", "fastMode"]);
    assert.deepStrictEqual(optionIdsOf(sonnet56), ["effort", "ultracode"]);
  });
});

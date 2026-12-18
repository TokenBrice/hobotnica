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
});

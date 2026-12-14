import { assert, it } from "@effect/vitest";
import type { ProviderCatalog } from "@hobotnica/provider-core/server/ModelCatalog";
import * as Effect from "effect/Effect";
import type * as Wire from "effect-acp/compat";
import { DeepSeekDriver } from "./driver.ts";
import { deepSeekLiveModels, deepSeekOfflineModels, deepSeekSnapshot } from "./status.ts";

const route = (provider: string, slug: string) => JSON.stringify([provider, slug]);

it("omits deepseek-v4-pro from offline and live DeepSeek model lists", () => {
  const catalog: ProviderCatalog = {
    defaultChatModel: "deepseek-flash",
    models: [
      {
        slug: "deepseek-flash",
        name: "DeepSeek Flash",
        status: "current",
        capabilities: null,
        adapter: undefined,
        profileAdapter: undefined,
      },
      {
        slug: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        status: "current",
        capabilities: null,
        adapter: undefined,
        profileAdapter: undefined,
      },
    ],
  };

  const offline = deepSeekOfflineModels(catalog);
  assert.deepEqual(
    offline.map(({ slug }) => slug),
    ["deepseek-flash"],
  );

  const options: ReadonlyArray<Wire.SessionConfigOption> = [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: route("deepseek-official", "deepseek-flash"),
      options: [
        {
          groupId: "deepseek-official",
          name: "DeepSeek",
          options: [
            { value: route("deepseek-official", "deepseek-flash"), name: "DeepSeek-V4.1-Flash" },
            { value: route("deepseek-official", "deepseek-v4-pro"), name: "DeepSeek-V4-Pro" },
          ],
        },
        {
          groupId: "deepseek-account",
          name: "DeepSeek Account",
          options: [
            { value: route("deepseek-account", "deepseek-v4-pro"), name: "DeepSeek-V4-Pro" },
            { value: route("deepseek-account", "deepseek-flash"), name: "DeepSeek-V4.1-Flash" },
          ],
        },
      ],
    },
  ];

  const live = deepSeekLiveModels(options, offline, offline);
  assert.deepEqual(
    live.map(({ slug }) => slug),
    ["deepseek-flash", route("deepseek-account", "deepseek-flash")],
  );
});

it.effect("omits deepseek-v4-pro from snapshots even when listed as a custom model", () =>
  Effect.gen(function* () {
    const snapshot = yield* deepSeekSnapshot(
      {
        ...DeepSeekDriver.defaultConfig(),
        enabled: true,
        customModels: [
          "deepseek-v4-pro",
          { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
          route("deepseek-official", "deepseek-v4-pro"),
          "custom-model",
        ],
      },
      [
        {
          slug: "deepseek-flash",
          name: "DeepSeek Flash",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
        {
          slug: "deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          isCustom: false,
          capabilities: null,
        },
      ],
    );
    assert.deepEqual(
      snapshot.models.map(({ slug }) => slug),
      ["deepseek-flash", "custom-model"],
    );
  }),
);

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type SelectProviderOptionDescriptor,
} from "@hobotnica/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import {
  acpRegistryModelsToDiscover,
  makeAcpRegistryLearnedModelOptionsStore,
  mergePreservingOptionDefaults,
} from "./learnedModelOptions.ts";

const settings = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/opt/glm/glm-acp-agent",
});
const instanceId = ProviderInstanceId.make("glm-acp");

const thoughtLevel = (
  currentValue: string,
  levels: ReadonlyArray<string>,
  label = "Thinking",
): SelectProviderOptionDescriptor => ({
  id: "thought_level",
  label,
  type: "select",
  options: levels.map((id) => ({ id, label: id })),
  currentValue,
  role: "reasoning",
});

const currentLevel = (options: ReadonlyArray<ProviderOptionDescriptor> | undefined) =>
  options?.find(({ id }) => id === "thought_level")?.currentValue;

const openUnversionedStore = (cacheDir: string) =>
  makeAcpRegistryLearnedModelOptionsStore({ cacheDir, instanceId, settings });

const openStore = Effect.fn("openStore")(function* (cacheDir: string) {
  const store = yield* openUnversionedStore(cacheDir);
  yield* store.setVersion("0.4.0");
  return store;
});

const glmProvider = {
  instanceId,
  models: ["glm-5.4", "glm-5.3"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    ...(slug === "glm-5.4" ? { isDefault: true } : {}),
    capabilities: null,
  })),
};
const noPreferences = { favorites: [], providerModelPreferences: {} };

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("mergePreservingOptionDefaults", () => {
  it("keeps the base value, takes incoming choices, and realigns choice defaults", () => {
    const base = [thoughtLevel("medium", ["low", "medium", "high"])];
    const incoming: ReadonlyArray<ProviderOptionDescriptor> = [
      {
        ...thoughtLevel("high", ["low", "medium", "high", "max"], "Reasoning"),
        options: [
          { id: "low", label: "low" },
          { id: "medium", label: "medium" },
          { id: "high", label: "high", isDefault: true },
          { id: "max", label: "max" },
        ],
      },
      { id: "fast", label: "Fast", type: "boolean", currentValue: true },
    ];
    expect(
      mergePreservingOptionDefaults(
        [...base, { id: "fast", label: "Fast", type: "boolean", currentValue: false }],
        incoming,
      ),
    ).toEqual([
      {
        ...thoughtLevel("medium", ["low", "medium", "high", "max"], "Reasoning"),
        options: [
          { id: "low", label: "low" },
          { id: "medium", label: "medium", isDefault: true },
          { id: "high", label: "high" },
          { id: "max", label: "max" },
        ],
      },
      { id: "fast", label: "Fast", type: "boolean", currentValue: false },
    ]);
  });

  it("falls back to the incoming value when the base value is no longer offered", () => {
    const incoming = [thoughtLevel("high", ["low", "high"])];
    expect(
      mergePreservingOptionDefaults([thoughtLevel("medium", ["low", "medium", "high"])], incoming),
    ).toBe(incoming);
  });
  it("takes the incoming option when the base has no value or a different type", () => {
    const incoming: ReadonlyArray<ProviderOptionDescriptor> = [
      thoughtLevel("high", ["low", "medium", "high"]),
      { id: "fast", label: "Fast", type: "boolean", currentValue: true },
    ];
    const { currentValue: _level, ...unsetLevel } = thoughtLevel("medium", ["medium"]);
    expect(
      mergePreservingOptionDefaults(
        [unsetLevel, { id: "fast", label: "Fast", type: "boolean" }],
        incoming,
      ),
    ).toBe(incoming);
    // A select that became a boolean, and a boolean that became a select, keep the incoming value.
    expect(
      mergePreservingOptionDefaults(
        [
          { id: "thought_level", label: "Thinking", type: "boolean", currentValue: false },
          { ...thoughtLevel("off", ["off", "on"]), id: "fast" },
        ],
        incoming,
      ),
    ).toBe(incoming);
  });
});

describe("makeAcpRegistryLearnedModelOptionsStore", () => {
  it.layer(layer)((it) => {
    it.effect("keeps discovered defaults when a live session switches levels", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-learned-" });
        const store = yield* openStore(cacheDir);

        yield* store.learn(
          "glm-5.4",
          [thoughtLevel("medium", ["low", "medium", "high"])],
          "discovered",
        );
        yield* store.learn(
          "glm-5.4",
          [thoughtLevel("high", ["low", "medium", "high", "max"])],
          "live",
        );
        const learned = (yield* store.get).get("glm-5.4");
        expect(currentLevel(learned)).toBe("medium");
        expect(learned?.[0]?.type === "select" && learned[0].options.map(({ id }) => id)).toEqual([
          "low",
          "medium",
          "high",
          "max",
        ]);

        // The discovered default survives a restart too.
        const reopened = yield* openStore(cacheDir);
        expect(currentLevel((yield* reopened.get).get("glm-5.4"))).toBe("medium");
        yield* reopened.learn(
          "glm-5.4",
          [thoughtLevel("max", ["low", "medium", "high", "max"])],
          "live",
        );
        expect(currentLevel((yield* reopened.get).get("glm-5.4"))).toBe("medium");
      }),
    );

    it.effect("takes the live value when the discovered default was removed", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const store = yield* openStore(
          yield* fs.makeTempDirectoryScoped({ prefix: "acp-learned-" }),
        );
        yield* store.learn(
          "glm-5.4",
          [thoughtLevel("medium", ["low", "medium", "high"])],
          "discovered",
        );
        yield* store.learn("glm-5.4", [thoughtLevel("high", ["low", "high"])], "live");
        expect(currentLevel((yield* store.get).get("glm-5.4"))).toBe("high");
      }),
    );

    it.effect("lets discovery restore the clean default over a live-only value", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const store = yield* openStore(
          yield* fs.makeTempDirectoryScoped({ prefix: "acp-learned-" }),
        );
        yield* store.learn("glm-5.4", [thoughtLevel("high", ["low", "medium", "high"])], "live");
        expect(currentLevel((yield* store.get).get("glm-5.4"))).toBe("high");
        yield* store.learn(
          "glm-5.4",
          [thoughtLevel("medium", ["low", "medium", "high"])],
          "discovered",
        );
        expect(currentLevel((yield* store.get).get("glm-5.4"))).toBe("medium");
        // Later live sessions keep the restored default.
        yield* store.learn("glm-5.4", [thoughtLevel("high", ["low", "medium", "high"])], "live");
        expect(currentLevel((yield* store.get).get("glm-5.4"))).toBe("medium");
      }),
    );

    it.effect("keeps discovering a model only a live session reported, across restarts", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-learned-" });
        const store = yield* openStore(cacheDir);
        yield* store.learn(
          "glm-5.3",
          [thoughtLevel("max", ["low", "medium", "high", "max"])],
          "live",
        );

        const reopened = yield* openStore(cacheDir);
        expect(currentLevel((yield* reopened.get).get("glm-5.3"))).toBe("max");
        const toDiscover = (discovered: ReadonlySet<string>) =>
          acpRegistryModelsToDiscover({
            provider: glmProvider,
            settings: noPreferences,
            discovered,
          });
        expect(toDiscover(yield* reopened.getDiscovered)).toEqual(["glm-5.3"]);

        yield* reopened.learn(
          "glm-5.3",
          [thoughtLevel("medium", ["low", "medium", "high", "max"])],
          "discovered",
        );
        expect(currentLevel((yield* reopened.get).get("glm-5.3"))).toBe("medium");
        expect(toDiscover(yield* reopened.getDiscovered)).toEqual([]);
      }),
    );

    it.effect("keeps a stored discovered default over a live report made before the version", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-learned-" });
        const store = yield* openStore(cacheDir);
        yield* store.learn(
          "glm-5.4",
          [thoughtLevel("medium", ["low", "medium", "high"])],
          "discovered",
        );

        // After a restart, a live session reports before the first probe reads the version.
        const reopened = yield* openUnversionedStore(cacheDir);
        yield* reopened.learn(
          "glm-5.4",
          [thoughtLevel("max", ["low", "medium", "high", "max"])],
          "live",
        );
        yield* reopened.setVersion("0.4.0");
        const learned = (yield* reopened.get).get("glm-5.4");
        expect(currentLevel(learned)).toBe("medium");
        expect(learned?.[0]?.type === "select" && learned[0].options.map(({ id }) => id)).toEqual([
          "low",
          "medium",
          "high",
          "max",
        ]);
        expect([...(yield* reopened.getDiscovered)]).toEqual(["glm-5.4"]);
      }),
    );

    it.effect("ignores an unversioned cache file from an earlier release", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-learned-" });
        const store = yield* openStore(cacheDir);
        yield* store.learn(
          "glm-5.4",
          [thoughtLevel("medium", ["low", "medium", "high"])],
          "discovered",
        );
        const [file] = (yield* fs.readDirectory(cacheDir)).filter((name) =>
          name.startsWith("acp-model-options-"),
        );
        expect(file).toBeDefined();
        const filePath = path.join(cacheDir, file!);
        const current = JSON.parse(yield* fs.readFileString(filePath));
        expect(current.sources).toEqual({ "glm-5.4": "discovered" });

        // A v0.3.3 file: no sources, a binding hashed without the format version, a polluted value.
        const crypto = yield* Digest.Digest;
        const v1Binding = Hex.encode(
          yield* crypto.digest(
            Digest.sha256,
            new TextEncoder().encode(
              JSON.stringify({
                source: settings.source,
                agentId: settings.agentId,
                commandPath: settings.commandPath,
                commandArgs: settings.commandArgs,
                distribution: settings.distribution,
              }),
            ),
          ),
        );
        expect(v1Binding).not.toBe(current.binding);
        yield* fs.writeFileString(
          filePath,
          JSON.stringify({
            binding: v1Binding,
            version: "0.4.0",
            models: { "glm-5.4": [thoughtLevel("max", ["low", "medium", "high", "max"])] },
          }),
        );
        const reopened = yield* openStore(cacheDir);
        expect((yield* reopened.get).size).toBe(0);

        // Same binding as today but in the old shape is ignored too, never a crash.
        yield* fs.writeFileString(
          filePath,
          JSON.stringify({ binding: current.binding, version: "0.4.0", models: current.models }),
        );
        const reopenedOldShape = yield* openStore(cacheDir);
        expect((yield* reopenedOldShape.get).size).toBe(0);
      }),
    );
  });
});

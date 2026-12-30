import {
  DEFAULT_SERVER_SETTINGS,
  ModelSelection,
  ProjectId,
  ProjectScript,
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  SecretProviderId,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsPatch,
  type SettingsSecretValue,
} from "@hobotnica/contracts";
import { createModelSelection } from "@hobotnica/shared/model";
import { layerFeatureFlagsTest } from "@hobotnica/shared/testing/featureFlags";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SourceControlHost from "@hobotnica/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import { driver as github } from "@hobotnica/source-control-github/server/driver";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SchemaAST from "effect/SchemaAST";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "./security/ServerSecretStore.ts";
import { sourceControlHostSecretName } from "./sourceControl/sourceControlHostSecrets.ts";
import * as ServerSourceControlHost from "./sourceControl/ServerSourceControlHost.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as ServerConfig from "./config.ts";
import * as SqliteTestkit from "./persistence/Sqlite.testkit.ts";
import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import * as ServerSettingsModule from "./serverSettings.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";
import { configTest, layerNodePlatform } from "./testUtils/layers.ts";

const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));
const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const isServerSettingsError = Schema.is(ServerSettingsError);

const layerServerSettings = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

const layerServerSettingsWithSecrets = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

/** Paths of fields typed `SettingsSecretValue` that clients decode with the settings schema itself. */
function strictSecretReferencePaths(
  ast: SchemaAST.AST,
  path = "",
  seen = new Set<SchemaAST.AST>(),
): ReadonlyArray<string> {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const walk = (type: SchemaAST.AST, at: string): ReadonlyArray<string> =>
    type.context?.annotations?.settingsSecretReference === true
      ? [at]
      : strictSecretReferencePaths(type, `${at}.`, seen);
  if (SchemaAST.isObjects(ast)) {
    return [
      ...ast.propertySignatures.flatMap((property) =>
        walk(property.type, `${path}${String(property.name)}`),
      ),
      ...ast.indexSignatures.flatMap((signature) => walk(signature.type, `${path}*`)),
    ];
  }
  if (SchemaAST.isArrays(ast)) {
    return [...ast.elements, ...ast.rest].flatMap((element) => walk(element, `${path}[]`));
  }
  if (SchemaAST.isUnion(ast)) {
    return ast.types.flatMap((member) => strictSecretReferencePaths(member, path, seen));
  }
  if (SchemaAST.isSuspend(ast)) return strictSecretReferencePaths(ast.thunk(), path, seen);
  return [];
}

it.layer(layerNodePlatform)("server settings", (it) => {
  it.effect("validates the global quota failover chain against the full settings patch", () =>
    Effect.gen(function* () {
      const codex = ProviderInstanceId.make("codex");
      const claude = ProviderInstanceId.make("claudeAgent");
      const personal = ProviderInstanceId.make("codex-personal");
      const fallback = { instanceId: claude, model: "claude-model" };
      const fromLegacy = yield* decodeServerSettings({
        fallbackModelSelection: { provider: claude, model: fallback.model },
        autoResumeLimitedThreads: true,
      });
      assert.deepInclude(fromLegacy, {
        quotaFailoverMode: "manual",
        quotaFailoverChain: [],
        fallbackModelSelection: fallback,
        autoResumeLimitedThreads: true,
      });

      const settings = yield* ServerSettingsModule.ServerSettingsService;
      yield* settings.updateSettings({
        providerInstances: { [personal]: { driver: ProviderDriverKind.make("codex") } },
        quotaFailoverMode: "same-driver",
        fallbackModelSelection: fallback,
      });
      const globalTooLong = yield* decodeServerSettingsPatch({
        quotaFailoverChain: [
          { instanceId: codex, model: "m1" },
          { instanceId: personal, model: "m2" },
          { instanceId: claude, model: "m3" },
          { instanceId: claude, model: "m4" },
        ],
      }).pipe(Effect.flip);
      assert.equal(globalTooLong._tag, "SchemaError");

      const globalChain = [
        { instanceId: personal, model: "codex-model" },
        { instanceId: claude, model: "claude-model" },
      ];
      const savedGlobal = yield* settings.updateSettings({ quotaFailoverChain: globalChain });
      assert.deepEqual(savedGlobal.quotaFailoverChain, globalChain);
      const duplicateGlobal = yield* settings
        .updateSettings({
          quotaFailoverChain: [
            { instanceId: claude, model: "claude-model" },
            { instanceId: claude, model: "claude-model" },
          ],
        })
        .pipe(Effect.flip);
      assert.equal(duplicateGlobal.operation, "validate-quota-failover");

      const cleared = yield* settings.updateSettings({
        quotaFailoverChain: [],
      });
      assert.deepEqual(cleared.quotaFailoverChain, []);
      assert.deepEqual(cleared.fallbackModelSelection, fallback);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps Codex background compaction off until enabled and persists the choice", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      assert.isFalse((yield* service.getSettings).backgroundCompactionEnabled);
      yield* service.updateSettings({ backgroundCompactionEnabled: true });
      const saved = yield* decodeServerSettings(
        JSON.parse(yield* fs.readFileString(config.settingsPath)),
      );
      assert.isTrue(saved.backgroundCompactionEnabled);
      assert.isFalse(
        (yield* service.updateSettings({ backgroundCompactionEnabled: false }))
          .backgroundCompactionEnabled,
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("loads a settings file that still holds removed quota pool and snooze keys", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const legacy = {
        quotaFailoverMode: "same-driver",
        quotaFailoverChain: [{ instanceId: "claudeAgent", model: "claude-model" }],
        quotaFailoverChains: { codex: [{ poolId: "personal", model: "codex-model" }] },
        quotaAccountPools: { personal: ["codex", "codex-personal"] },
        snoozeLimitedThreads: true,
        snoozePresets: [{ kind: "after", minutes: 60 }],
        autoResumeLimitedThreads: true,
      };
      assert.deepInclude(yield* decodeServerSettings(legacy), {
        quotaFailoverMode: "same-driver",
        autoResumeLimitedThreads: true,
      });
      yield* fs.writeFileString(config.settingsPath, JSON.stringify(legacy));

      const loaded = yield* service.getSettings;
      assert.equal(loaded.quotaFailoverMode, "same-driver");
      assert.deepEqual(loaded.quotaFailoverChain, [
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-model" },
      ]);
      assert.isTrue(loaded.autoResumeLimitedThreads);
      for (const removed of [
        "quotaFailoverChains",
        "quotaAccountPools",
        "snoozeLimitedThreads",
        "snoozePresets",
      ]) {
        assert.notProperty(loaded, removed);
      }
      // The next save rewrites the file without the removed keys.
      yield* service.updateSettings({ autoResumeLimitedThreads: false });
      const persisted = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.equal(persisted.quotaFailoverMode, "same-driver");
      assert.notProperty(persisted, "quotaFailoverChains");
      assert.notProperty(persisted, "quotaAccountPools");
      assert.notProperty(persisted, "snoozeLimitedThreads");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("serializes concurrent model preference edits without cancelling duplicate adds", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const provider = ProviderInstanceId.make("codex_work");
      yield* Effect.all(
        [
          service.updateSettings({
            setModelFavorites: [{ provider, model: "sol", favorite: true }],
          }),
          service.updateSettings({
            setModelFavorites: [{ provider, model: "sol", favorite: true }],
          }),
          service.updateSettings({
            setModelFavorites: [{ provider, model: "luna", favorite: true }],
          }),
          service.updateSettings({ setModelsHidden: [{ provider, model: "astra", hidden: true }] }),
          service.updateSettings({ setModelsHidden: [{ provider, model: "luna", hidden: true }] }),
          service.updateSettings({
            setProviderModelOrder: { provider, modelOrder: ["luna", "sol"] },
          }),
        ],
        { concurrency: "unbounded" },
      );
      const settings = yield* service.getSettings;
      assert.deepEqual(settings.favorites?.map((entry) => entry.model).sort(), ["luna", "sol"]);
      assert.deepEqual(settings.providerModelPreferences?.[provider]?.hiddenModels.toSorted(), [
        "astra",
        "luna",
      ]);
      assert.deepEqual(settings.providerModelPreferences?.[provider]?.modelOrder, ["luna", "sol"]);
    }).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("persists and broadcasts model preferences to other connected clients", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const provider = ProviderInstanceId.make("codex_work");
        const patch = {
          favorites: [{ provider, model: "sol" }],
          providerModelPreferences: {
            [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] },
          },
        };
        const changes = yield* service.subscribeChanges;
        yield* service.updateSettings(patch);
        const received = Option.getOrThrow(yield* Stream.runHead(changes));
        assert.deepEqual(received.favorites, patch.favorites);
        assert.deepEqual(received.providerModelPreferences, patch.providerModelPreferences);
        const saved = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepEqual(saved.favorites, patch.favorites);
        assert.deepEqual(saved.providerModelPreferences, patch.providerModelPreferences);
        const hidden = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "sol", hidden: true }],
        });
        assert.deepEqual(hidden.providerModelPreferences?.[provider], {
          hiddenModels: ["astra", "sol"],
          modelOrder: ["sol"],
        });
        const shown = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "astra", hidden: false }],
        });
        assert.deepEqual(shown.providerModelPreferences?.[provider], {
          hiddenModels: ["sol"],
          modelOrder: ["sol"],
        });
        assert.deepEqual(
          (yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath)))
            .providerModelPreferences,
          shown.providerModelPreferences,
        );
        yield* service.updateSettings({ favorites: [], providerModelPreferences: {} });

        const migrated = yield* service.updateSettings({ migrateModelPreferences: patch });
        assert.deepEqual(migrated.favorites, []);
        assert.deepEqual(migrated.providerModelPreferences, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("migrates saved token delivery to paragraph buffering without resetting settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        `{
          "responseStreamingMode": "token",
          "enableAgentBrowserAccess": false,
          "projectSettingsOverrides": {
            "legacy": { "responseStreamingMode": "token", "defaultAutoPull": true },
            "buffered": { "responseStreamingMode": "turn" },
            "inherited": { "defaultAutoPull": false }
          }
        }`,
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.deepEqual(settings.projectSettingsOverrides, {
        [ProjectId.make("legacy")]: { responseStreamingMode: "paragraph", defaultAutoPull: true },
        [ProjectId.make("buffered")]: { responseStreamingMode: "turn" },
        [ProjectId.make("inherited")]: { defaultAutoPull: false },
      });

      yield* service.updateSettings({ responseStreamingMode: "turn" });
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "turn");
      assert.deepEqual(persisted.projectSettingsOverrides, settings.projectSettingsOverrides);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "reads a saved over-wide each-wake roster as all_settled and keeps other settings",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const roster = (id: string, count: number) => ({
          id,
          name: id,
          keywords: [id],
          seats: [{ id: "seat", count }],
          wakePolicy: "each",
        });
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            responseStreamingMode: "turn",
            enableAgentBrowserAccess: true,
            teamRosters: [roster("wide", 21), roster("narrow", 20)],
          }),
        );

        const settings = yield* service.getSettings;
        assert.equal(settings.responseStreamingMode, "turn");
        assert.isTrue(settings.enableAgentBrowserAccess);
        assert.deepEqual(
          settings.teamRosters.map(({ id, wakePolicy }) => [id, wakePolicy]),
          [
            ["wide", "all_settled"],
            ["narrow", "each"],
          ],
        );
        const rejected = yield* service
          .updateSettings({ teamRosters: [{ ...settings.teamRosters[0]!, wakePolicy: "each" }] })
          .pipe(Effect.flip);
        assert.include(String(rejected), "ServerSettingsError");
        assert.equal((yield* service.getSettings).teamRosters[0]?.wakePolicy, "all_settled");
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("trims and cuts an over-long delegationGuidance on load and keeps other settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          enableAgentBrowserAccess: true,
          delegationGuidance: `  ${"r".repeat(1_001)}  `,
        }),
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.delegationGuidance, "r".repeat(1_000));
      assert.isTrue(settings.enableAgentBrowserAccess);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads a blank delegationGuidance as unset and keeps other settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          responseStreamingMode: "turn",
          enableAgentBrowserAccess: true,
          delegationGuidance: "   ",
        }),
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.delegationGuidance, "");
      assert.equal(settings.responseStreamingMode, "turn");
      assert.isTrue(settings.enableAgentBrowserAccess);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves, clears and keeps delegation guidance sparse on disk", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;

      const saved = yield* service.updateSettings({
        delegationGuidance: "Keep Gemini credits for reviews.",
      });
      assert.equal(saved.delegationGuidance, "Keep Gemini credits for reviews.");
      assert.equal(
        JSON.parse(yield* fs.readFileString(config.settingsPath)).delegationGuidance,
        "Keep Gemini credits for reviews.",
      );

      const cleared = yield* service.updateSettings({ delegationGuidance: "" });
      assert.equal(cleared.delegationGuidance, "");
      assert.notProperty(
        JSON.parse(yield* fs.readFileString(config.settingsPath)),
        "delegationGuidance",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("rejects an over-long delegationGuidance update", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const rejected = yield* service
        .updateSettings({ delegationGuidance: "r".repeat(1_001) })
        .pipe(Effect.flip);
      assert.include(String(rejected), "ServerSettingsError");
      assert.equal((yield* service.getSettings).delegationGuidance, "");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an override key a newer server saved when a project setting is edited", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("project-a");
      yield* fs.writeFileString(
        config.settingsPath,
        `{ "projectSettingsOverrides": { "project-a": { "defaultAutoPull": true, "addedByNewerServer": 3 } } }`,
      );
      const loaded = yield* service.getSettings;

      yield* service.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { ...loaded.projectSettingsOverrides[projectId], defaultAutoPull: false },
        },
      });

      const persisted = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(persisted.projectSettingsOverrides, {
        [projectId]: { defaultAutoPull: false, addedByNewerServer: 3 },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves an idle compaction mode saved in the legacy switch to its own field", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(config.settingsPath, `{ "compactIdleThreads": "off" }`);

      const settings = yield* service.getSettings;
      // Shipped clients decode the switch as a boolean and drop the config otherwise.
      assert.strictEqual(settings.compactIdleThreads, false);
      assert.equal(settings.idleCompaction, "off");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("tells clients it reads idle compaction modes before any settings are saved", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const settings = yield* service.getSettings;
      assert.equal(settings.idleCompaction, "onReturn");
      assert.strictEqual(settings.compactIdleThreads, false);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    {
      enablePreviewTunnel: true,
      promptSuggestionsEnabled: true,
      agentFeedback: { mode: "auto" },
      usagePriceOverrides: {
        "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
      },
      usageModelAliases: { "example-preview": "example-model" },
    },
    {
      enablePreviewTunnel: "invalid",
      promptSuggestionsEnabled: "invalid",
      agentFeedback: { mode: "invalid" },
      usagePriceOverrides: { "example-model": { inputCostPerMillionTokens: -1 } },
      usageModelAliases: { "example-preview": 123 },
    },
  ])("ignores retired settings when loading %j", (retiredSettings) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({ ...retiredSettings, responseStreamingMode: "turn" }),
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "turn");
      for (const key of Object.keys(retiredSettings)) assert.notProperty(settings, key);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("loads a legacy settings file holding secret providers and removed settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const legacy = JSON.stringify({
        responseStreamingMode: "turn",
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
        },
        usageHistoryRetentionDays: 30,
        requireConnectDeviceApproval: false,
        reviewGuidesEnabled: true,
        pullRequestMergeMethod: "squash",
        environmentIcon: "laptop",
        sourceControlWritingStyle: { mode: "custom", customInstructions: "Short titles." },
        backgroundActivity: { profile: "custom", overrides: { pauseWhenOnBattery: true } },
      });
      yield* fs.writeFileString(config.settingsPath, legacy);

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "turn");
      assert.notProperty(settings, "secretProviders");
      assert.notProperty(settings, "usageHistoryRetentionDays");
      assert.notProperty(settings, "environmentIcon");
      assert.notProperty(settings, "sourceControlWritingStyle");
      assert.deepEqual(settings.backgroundActivity.overrides, {});
      // Reading never rewrites the file, so an older build still finds its keys.
      assert.equal(yield* fs.readFileString(config.settingsPath), legacy);

      const saved = yield* service.updateSettings({ responseStreamingMode: "paragraph" });
      assert.equal(saved.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves through a symlinked settings file without replacing the link", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const linkedSettingsPath = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(linkedSettingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(linkedSettingsPath, config.settingsPath);

      yield* service.updateSettings({ responseStreamingMode: "paragraph" });

      assert.equal(yield* fs.readLink(config.settingsPath), linkedSettingsPath);
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(linkedSettingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("retries a failed settings read instead of keeping the failure", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* fileSystem.makeDirectory(serverConfig.settingsPath);

      const error = yield* Effect.flip(serverSettings.getSettings);
      assert.deepInclude(error, { _tag: "ServerSettingsError", operation: "read-file" });

      yield* fileSystem.remove(serverConfig.settingsPath, { recursive: true });
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{ "responseStreamingMode": "turn" }`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.equal(settings.responseStreamingMode, "turn");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "decodes legacy object-shaped textGenerationModelSelection.options from settings.json",
    () =>
      Effect.gen(function* () {
        const decoded = yield* decodeServerSettings({
          textGenerationModelSelection: {
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5.4-mini",
            options: { reasoningEffort: "low" },
          },
        });

        assert.deepEqual(decoded.textGenerationModelSelection, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        observability: { otlpMetricsUrl: "http://localhost:4318/v1/metrics" },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.equal(next.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
      assert.equal(next.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an external settings edit that the watcher has not reloaded yet", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "turn" }`,
      });
      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });

      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.responseStreamingMode, "turn");
      assert.equal(saved.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "paragraph" }`,
      });
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Kilo",
          config: { agentId: "kilo", distribution: "auto" },
        },
      });

      const afterProviderSave = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(afterProviderSave.responseStreamingMode, "paragraph");
      assert.equal(afterProviderSave.providerInstances[instanceId]?.displayName, "Kilo");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    ["valid", '{ "responseStreamingMode": "turn" }'],
    ["invalid", '{ "responseStreamingMode": "turn", '],
    ["deleted", undefined],
  ] as const)(
    "reports a conflict and restores secrets when the file changes during a save: %s",
    ([, external]) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const id = ProviderInstanceId.make("openrouter");
        const patch = (version: string) => ({
          textGenerators: {
            [id]: {
              kind: "openaiCompatible" as const,
              enabled: true,
              baseUrl: "https://generator.test/v1",
              apiKey: `${version}-key`,
            },
          },
        });
        yield* (yield* ServerSettingsModule.ServerSettingsService).updateSettings(patch("old"));

        let editDuringSave = true;
        // The secret write runs after the save read the file and before it replaces it.
        const layerEditingStore = Layer.succeed(
          ServerSecretStore.ServerSecretStore,
          ServerSecretStore.ServerSecretStore.of({
            ...store,
            set: (name, value) =>
              store.set(name, value).pipe(
                Effect.tap(() => {
                  if (!editDuringSave) return Effect.void;
                  editDuringSave = false;
                  return (
                    external === undefined
                      ? fs.remove(config.settingsPath)
                      : fs.writeFileString(config.settingsPath, external)
                  ).pipe(Effect.orDie);
                }),
              ),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const error = yield* Effect.flip(service.updateSettings(patch("new")));
          assert.equal(error.operation, "write-file");
          assert.deepInclude(error.cause, { _tag: "SettingsFileConflictError" });
          assert.isFalse(editDuringSave);
          if (external === undefined) {
            assert.isFalse(yield* fs.exists(config.settingsPath));
          } else {
            assert.equal(yield* fs.readFileString(config.settingsPath), external);
          }
          const secrets = yield* Effect.forEach(
            (yield* fs.readDirectory(config.secretsDir)).filter((file) => file.endsWith(".bin")),
            (file) => fs.readFileString(`${config.secretsDir}/${file}`),
          );
          assert.include(secrets, "old-key");
          assert.notInclude(secrets, "new-key");

          if (external === '{ "responseStreamingMode": "turn" }') {
            yield* service.updateSettings(patch("new"));
            const settings = yield* service.getSettings;
            assert.equal(settings.responseStreamingMode, "turn");
            assert.equal(settings.textGenerators[id]?.enabled, true);
          }
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(layerEditingStore)),
          ),
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect.each([
    ["valid", '{ "worktreesDirectory": "/external" }'],
    ["invalid", '{ "worktreesDirectory": "/external", '],
    ["deleted", undefined],
  ] as const)(
    "reports a conflict and restores secrets when the file changes at the temp-file sync barrier: %s",
    ([, external]) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const id = ProviderInstanceId.make("openrouter");
        const patch = (version: string, defaultAutoPull: boolean) => ({
          defaultAutoPull,
          textGenerators: {
            [id]: {
              kind: "openaiCompatible" as const,
              enabled: true,
              baseUrl: "https://generator.test/v1",
              apiKey: `${version}-key`,
            },
          },
        });
        yield* (yield* ServerSettingsModule.ServerSettingsService).updateSettings({
          worktreesDirectory: "/initial",
          ...patch("old", false),
        });

        let editAtSyncBarrier = true;
        // Edit or delete settings.json right as the staged temp file finishes syncing, before rename.
        const barrierFs = FileSystem.make({
          ...fs,
          open: (openedPath, options) =>
            fs.open(openedPath, options).pipe(
              Effect.map((file): FileSystem.File =>
                path.basename(openedPath) === "contents.tmp"
                  ? Object.create(file, {
                      sync: {
                        value: file.sync.pipe(
                          Effect.tap(() => {
                            if (!editAtSyncBarrier) return Effect.void;
                            editAtSyncBarrier = false;
                            return (
                              external === undefined
                                ? fs.remove(config.settingsPath)
                                : fs.writeFileString(config.settingsPath, external)
                            ).pipe(Effect.orDie);
                          }),
                        ),
                      },
                    })
                  : file,
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const error = yield* Effect.flip(service.updateSettings(patch("new", true)));
          assert.equal(error.operation, "write-file");
          assert.deepInclude(error.cause, { _tag: "SettingsFileConflictError" });
          assert.isFalse(editAtSyncBarrier);
          if (external === undefined) {
            assert.isFalse(yield* fs.exists(config.settingsPath));
          } else {
            assert.equal(yield* fs.readFileString(config.settingsPath), external);
          }
          const dirEntries = yield* fs.readDirectory(path.dirname(config.settingsPath));
          assert.isEmpty(dirEntries.filter((entry) => entry.startsWith("hobotnica-write-")));
          const secrets = yield* Effect.forEach(
            (yield* fs.readDirectory(config.secretsDir)).filter((file) => file.endsWith(".bin")),
            (file) => fs.readFileString(`${config.secretsDir}/${file}`),
          );
          assert.include(secrets, "old-key");
          assert.notInclude(secrets, "new-key");

          if (external === '{ "worktreesDirectory": "/external" }') {
            assert.equal((yield* service.getSettings).worktreesDirectory, "/external");
            yield* service.updateSettings(patch("new", true));
            const settings = yield* service.getSettings;
            assert.equal(settings.worktreesDirectory, "/external");
            assert.equal(settings.defaultAutoPull, true);
          }
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(
              Layer.provide(Layer.succeed(FileSystem.FileSystem, barrierFs)),
            ),
          ),
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect.each([
    ["edited", '{ "worktreesDirectory": "/external-migration" }'],
    ["deleted", undefined],
  ] as const)(
    "postpones migration without overwriting when settings.json changes at the temp-file sync barrier: %s",
    ([, external]) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.dirname(config.settingsPath), { recursive: true });
        // Legacy `providers` blob triggers a migration rewrite on first load.
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            worktreesDirectory: "/initial",
            providers: { codex: { enabled: false } },
          }),
        );

        let editAtSyncBarrier = true;
        const barrierFs = FileSystem.make({
          ...fs,
          open: (openedPath, options) =>
            fs.open(openedPath, options).pipe(
              Effect.map((file): FileSystem.File =>
                path.basename(openedPath) === "contents.tmp"
                  ? Object.create(file, {
                      sync: {
                        value: file.sync.pipe(
                          Effect.tap(() => {
                            if (!editAtSyncBarrier) return Effect.void;
                            editAtSyncBarrier = false;
                            return (
                              external === undefined
                                ? fs.remove(config.settingsPath)
                                : fs.writeFileString(config.settingsPath, external)
                            ).pipe(Effect.orDie);
                          }),
                        ),
                      },
                    })
                  : file,
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          yield* service.getSettings;
          assert.isFalse(editAtSyncBarrier);
          if (external === undefined) {
            assert.isFalse(yield* fs.exists(config.settingsPath));
          } else {
            assert.equal(yield* fs.readFileString(config.settingsPath), external);
            assert.equal((yield* service.getSettings).worktreesDirectory, "/external-migration");
          }
          const dirEntries = yield* fs.readDirectory(path.dirname(config.settingsPath));
          assert.isEmpty(dirEntries.filter((entry) => entry.startsWith("hobotnica-write-")));
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(
              Layer.provide(Layer.succeed(FileSystem.FileSystem, barrierFs)),
            ),
          ),
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("refuses to save over a settings file it cannot parse", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;
      const raw = `{ "responseStreamingMode": "turn", `;
      yield* fs.writeFileString(config.settingsPath, raw);

      const error = yield* Effect.flip(
        serverSettings.updateSettings({
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      );

      assert.equal(error.operation, "read-file");
      assert.equal(error.settingsPath, config.settingsPath);
      assert.instanceOf(error.cause, Error);
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("creates provider instances atomically without overwriting a concurrent add", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("acpRegistry_shared");
      const results = yield* Effect.forEach(
        ["First", "Second"],
        (displayName) =>
          serverSettings
            .updateProviderInstance({
              operation: "create",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName,
                config: { agentId: "shared", distribution: "auto" },
              },
            })
            .pipe(Effect.result),
        { concurrency: "unbounded" },
      );

      assert.equal(results.filter((result) => result._tag === "Success").length, 1);
      assert.equal(results.filter((result) => result._tag === "Failure").length, 1);
      assert.isTrue(
        ["First", "Second"].includes(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.displayName ?? "",
        ),
      );

      // An inherited Object.prototype member is not an instance that already exists.
      for (const name of ["constructor", "toString", "valueOf"]) {
        const prototypeNamedId = ProviderInstanceId.make(name);
        const created = yield* serverSettings.updateProviderInstance({
          operation: "create",
          instanceId: prototypeNamedId,
          instance: { driver: ProviderDriverKind.make("codex") },
        });
        assert.isTrue(Object.hasOwn(created.providerInstances, prototypeNamedId));
      }
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("rejects a stale provider upsert after the driver changes on disk", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const instanceId = ProviderInstanceId.make("shared");
      const driver = ProviderDriverKind.make("codex");
      const mutation = {
        operation: "upsert" as const,
        instanceId,
        expectedDriver: driver,
        instance: { driver, enabled: true },
      };
      yield* settings.updateProviderInstance(mutation);
      const replacement = JSON.stringify({ providerInstances: { shared: { driver: "grok" } } });
      yield* writeFileStringAtomically({ filePath: config.settingsPath, contents: replacement });
      const error = yield* Effect.flip(
        settings.updateProviderInstance(mutation, { responseStreamingMode: "turn" }),
      );
      assert.equal(error.providerInstanceId, instanceId);
      assert.equal(yield* fs.readFileString(config.settingsPath), replacement);

      const legacy = yield* settings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: mutation.instance,
      });
      assert.equal(legacy.providerInstances[instanceId]?.driver, driver);
      const updated = yield* settings.updateProviderInstance({
        ...mutation,
        instance: { driver, enabled: false },
      });
      assert.equal(updated.providerInstances[instanceId]?.enabled, false);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps a project's removed verifyGates approvals readable and untouched", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("legacy-gates");
      const legacy = [{ name: "check", command: "true", approvedAt: "2026-11-29T00:00:00.000Z" }];
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({ projectSettingsOverrides: { [projectId]: { verifyGates: legacy } } }),
      );
      const updated = yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultRuntimeMode: "auto" } },
      });
      assert.equal(updated.projectSettingsOverrides[projectId]?.defaultRuntimeMode, "auto");
      const persisted = JSON.parse(yield* fs.readFileString(config.settingsPath));
      assert.deepEqual(persisted.projectSettingsOverrides[projectId], {
        verifyGates: legacy,
        defaultRuntimeMode: "auto",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("pauses provider-instance mutations while a settings snapshot is in use", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const snapshotEntered = yield* Deferred.make<void>();
      const releaseSnapshot = yield* Deferred.make<void>();
      const mutationCompleted = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");

      const snapshotFiber = yield* serverSettings
        .withSettingsSnapshot(() =>
          Deferred.succeed(snapshotEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSnapshot)),
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(snapshotEntered);

      const mutationFiber = yield* serverSettings
        .updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "Kilo",
            config: { agentId: "kilo", distribution: "auto" },
          },
        })
        .pipe(
          Effect.tap(() => Deferred.succeed(mutationCompleted, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Effect.yieldNow;

      assert.isTrue(Option.isNone(yield* Deferred.poll(mutationCompleted)));
      yield* Deferred.succeed(releaseSnapshot, undefined);
      yield* Fiber.join(snapshotFiber);
      yield* Fiber.join(mutationFiber);
      assert.equal(
        (yield* serverSettings.getSettings).providerInstances[instanceId]?.displayName,
        "Kilo",
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("buffers changes after a subscription is acquired but before it is consumed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;

        yield* serverSettings.updateSettings({
          addProjectBaseDirectory: "~/next",
        });

        const firstChange = yield* changes.pipe(Stream.runHead, Effect.timeout("1 second"));
        assert.equal(Option.getOrUndefined(firstChange)?.addProjectBaseDirectory, "~/next");
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("preserves model when switching providers via textGenerationModelSelection", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
          options: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-sonnet-4-6",
            [{ id: "effort", value: "high" }],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "reasoningEffort", value: "high" },
          ]).options!,
        },
      });

      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "high" },
        ]),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "keeps a custom instance's selection when the driver's default instance is disabled",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("claude_openrouter");

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
            },
            [instanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: { customModels: ["openai/gpt-5.5"] },
            },
          },
          textGenerationModelSelection: {
            instanceId,
            model: "openai/gpt-5.5",
          },
        });

        assert.deepEqual(next.textGenerationModelSelection, {
          instanceId,
          model: "openai/gpt-5.5",
        });
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(["codex"])(
    "falls back to enabled instance %s after disabling the selection",
    (fallbackId) =>
      Effect.scoped(
        Effect.gen(function* () {
          const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
          const serverConfig = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const writerId = ProviderInstanceId.make("writer");
          const fallbackInstanceId = ProviderInstanceId.make(fallbackId);
          const selection = { instanceId: writerId, model: "claude-sonnet-4-6" };
          const providerInstances = {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
            },
            [fallbackInstanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
            [writerId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: true,
              config: {},
            },
          };

          yield* serverSettings.updateSettings({
            providerInstances,
            textGenerationModelSelection: selection,
          });
          const changes = yield* serverSettings.subscribeChanges;

          const next = yield* serverSettings.updateSettings({
            providerInstances: {
              ...providerInstances,
              [writerId]: { ...providerInstances[writerId]!, enabled: false },
            },
          });
          const fallbackSelection = {
            instanceId: fallbackInstanceId,
            model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          };
          assert.deepEqual(next.textGenerationModelSelection, fallbackSelection);
          assert.deepEqual(
            (yield* serverSettings.getSettings).textGenerationModelSelection,
            fallbackSelection,
          );
          const change = Option.getOrUndefined(yield* Stream.runHead(changes));
          assert.deepEqual(change?.textGenerationModelSelection, fallbackSelection);

          const persisted = yield* fileSystem
            .readFileString(serverConfig.settingsPath)
            .pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings))),
            );
          assert.deepEqual(persisted.textGenerationModelSelection, selection);

          const restored = yield* serverSettings.updateSettings({ providerInstances });
          assert.deepEqual(restored.textGenerationModelSelection, selection);
        }),
      ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("skips explicitly disabled default instances when choosing a fallback", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      });

      assert.equal(next.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.equal(next.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  // A backend behind a custom model may refuse the built-in default.
  it.effect("falls back to the thread default when it is a custom model on that instance", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const claude = ProviderInstanceId.make("claudeAgent");
      const providerInstances = {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          config: {},
        },
        [claude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: ["z-ai/glm-5.3-flash"] },
        },
      };

      const custom = yield* serverSettings.updateSettings({
        providerInstances,
        defaultModelSelection: {
          instanceId: claude,
          model: "z-ai/glm-5.3-flash",
          options: [{ id: "thinking", value: false }],
        },
      });
      assert.deepEqual(custom.textGenerationModelSelection, {
        instanceId: claude,
        model: "z-ai/glm-5.3-flash",
        options: [{ id: "thinking", value: false }],
      });

      const builtIn = yield* serverSettings.updateSettings({
        defaultModelSelection: { instanceId: claude, model: "claude-fable-5-1" },
      });
      assert.equal(builtIn.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "preserves the source control writer selection when its provider instance is disabled",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const instanceId = ProviderInstanceId.make("codex_writer");
        const sourceControlWriterModelSelection = {
          instanceId,
          model: "gpt-5.4-mini",
        };

        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
          sourceControlWriterModelSelection,
        });

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: false,
              config: {},
            },
          },
        });

        assert.deepEqual(next.sourceControlWriterModelSelection, sourceControlWriterModelSelection);
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(next, undefined, null),
          next.textGenerationModelSelection,
        );
        assert.deepEqual(
          (yield* serverSettings.getSettings).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.deepEqual(
          JSON.parse(raw).sourceControlWriterModelSelection,
          sourceControlWriterModelSelection,
        );

        const restored = yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
        });
        assert.deepEqual(
          ServerSettingsModule.resolveSourceControlWriterModelSelection(restored, undefined, null),
          sourceControlWriterModelSelection,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves customized legacy provider settings into default instances on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          addProjectBaseDirectory: "~/Development",
          providers: {
            codex: { binaryPath: "/opt/guard/bin/codex" },
            claudeAgent: { enabled: false },
            acpRegistry: {},
            antigravity: { binaryPath: "/opt/guard/bin/antigravity" },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances, {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { binaryPath: "/opt/guard/bin/codex" },
        },
        [ProviderInstanceId.make("antigravity")]: {
          driver: ProviderDriverKind.make("antigravity"),
          config: { binaryPath: "/opt/guard/bin/antigravity" },
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      });

      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.equal(persisted.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(persisted.providerInstances.codex, {
        driver: "codex",
        config: { binaryPath: "/opt/guard/bin/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an explicit default instance over the legacy blob for its driver", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { codex: { binaryPath: "/legacy/codex" } },
          providerInstances: {
            codex: { driver: "codex", enabled: true, config: { binaryPath: "/explicit/codex" } },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath: "/explicit/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("migrates legacy providers from an invalid file without rewriting it", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const raw =
        '{"addProjectBaseDirectory":42,"continueThreadsAfterServerUpdate":"false","providers":{"codex":{"binaryPath":"/x"}}}';
      yield* fileSystem.writeFileString(serverConfig.settingsPath, raw);

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        config: { binaryPath: "/x" },
      });

      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("falls back to the defaults when only a legacy field is rejected", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const raw = '{"providers":1}';
      yield* fileSystem.writeFileString(serverConfig.settingsPath, raw);

      const settings = yield* serverSettings.getSettings;

      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps a default-off provider's new instance disabled and sparse on disk", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            config: {},
          },
        },
      });

      const antigravity = next.providerInstances[ProviderInstanceId.make("antigravity")];
      assert.isDefined(antigravity);
      assert.isFalse(resolveProviderInstanceEnabled(antigravity));
      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.isUndefined(persisted.providerInstances.antigravity.enabled);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("folds a legacy in-config enabled flag into the envelope on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"antigravity":{"driver":"antigravity","enabled":true,"config":{"enabled":false}},"codex_work":{"driver":"codex","config":{"enabled":true,"homePath":"~/.codex"}},"claude_bad":{"driver":"claudeAgent","config":{"enabled":"nope"}}}}',
      );

      const settings = yield* serverSettings.getSettings;

      const antigravityId = ProviderInstanceId.make("antigravity");
      const codexWorkId = ProviderInstanceId.make("codex_work");
      assert.deepEqual(settings.providerInstances[antigravityId], {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: false,
        config: {},
      });

      assert.deepEqual(settings.providerInstances[codexWorkId], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { homePath: "~/.codex" },
      });

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("claude_bad")], {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { enabled: "nope" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    "warm",
    "cold",
    "rollback",
    "cold rollback",
    "read first",
    "inline migration",
  ] as const)(
    "keeps the generator URL and key from one save during an overlapping read (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const id = ProviderInstanceId.make("openrouter");
        const generator = (version: string) => ({
          kind: "openaiCompatible" as const,
          enabled: true,
          baseUrl: `https://${version}.test/v1`,
          apiKey: `${version}-key`,
        });
        const patch = (version: string) => ({ textGenerators: { [id]: generator(version) } });
        yield* settings.updateSettings(patch("old"));

        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const pause = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const cold = scenario === "cold" || scenario === "cold rollback";
        const rollback = scenario === "rollback" || scenario === "cold rollback";
        const readFirst = scenario === "read first" || scenario === "inline migration";
        let pauseRead = readFirst;
        const layerSettings = Layer.fresh(ServerSettingsModule.layer).pipe(
          Layer.provide(
            Layer.succeed(ServerSecretStore.ServerSecretStore, {
              ...store,
              get: (name) =>
                Effect.suspend(() => {
                  if (!pauseRead) return store.get(name);
                  pauseRead = false;
                  return pause.pipe(Effect.andThen(store.get(name)));
                }),
              set: (name, value) =>
                store.set(name, value).pipe(
                  Effect.tap(() => {
                    if (readFirst || new TextDecoder().decode(value) !== "new-key")
                      return Effect.void;
                    if (!rollback) return pause;
                    const failure = new ServerSecretStore.SecretStorePersistError({
                      resource: name,
                      cause: "Failed after replacing the key",
                    });
                    return pause.pipe(Effect.andThen(Effect.fail(failure)));
                  }),
                ),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const read = service.getSettings.pipe(Effect.map((value) => value.textGenerators[id]));
          const save = service.updateSettings(patch("new")).pipe(Effect.result);
          if (readFirst) {
            const reader = yield* read.pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            if (scenario === "inline migration") {
              const fs = yield* FileSystem.FileSystem;
              const { settingsPath } = yield* ServerConfig.ServerConfig;
              yield* fs.writeFileString(settingsPath, JSON.stringify(patch("new")));
              assert.isFalse(yield* service.mutateSettings(() => undefined));
              assert.notInclude(yield* fs.readFileString(settingsPath), "new-key");
            } else {
              assert.equal((yield* save)._tag, "Success");
            }
            yield* Deferred.succeed(release, undefined);
            assert.deepInclude(yield* Fiber.join(reader), generator("new"));
            return;
          }
          if (!cold) yield* read;
          const writer = yield* save.pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const reader = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
          const during = cold ? undefined : yield* Fiber.join(reader);
          yield* Deferred.succeed(release, undefined);
          const result = yield* Fiber.join(writer);
          assert.equal(result._tag, rollback ? "Failure" : "Success");
          assert.deepInclude(
            during ?? (yield* Fiber.join(reader)),
            generator(cold && !rollback ? "new" : "old"),
          );
          const expected = generator(rollback ? "old" : "new");
          assert.deepInclude(
            yield* service.withSettingsSnapshot((value) =>
              Effect.succeed(value.textGenerators[id]),
            ),
            expected,
          );
        }).pipe(Effect.provide(layerSettings));
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("reads settings secrets once per settings change", () => {
    let reads = 0;
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        get: (name: string) =>
          Effect.suspend(() => {
            reads++;
            return store.get(name);
          }),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerSecret),
      Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
      Layer.provideMerge(Layer.fresh(configTest("t3code-settings-secret-cache-test-"))),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_cached");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const save = (value: string) =>
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value, sensitive: true }],
              config: {},
            },
          },
        });
      const token = service.getSettings.pipe(
        Effect.map((settings) => settings.providerInstances[instanceId]?.environment?.[0]?.value),
      );
      const first = yield* service.subscribeChanges;
      const second = yield* service.subscribeChanges;
      yield* save("sk-first");
      yield* save("sk-second");
      reads = 0;
      for (const changes of [first, second]) {
        const buffered = yield* changes.pipe(Stream.take(2), Stream.runCollect);
        assert.deepEqual(
          buffered.map(
            (settings) => settings.providerInstances[instanceId]?.environment?.[0]?.value,
          ),
          ["sk-first", "sk-second"],
        );
      }
      assert.equal(yield* token, "sk-second");
      assert.equal(yield* token, "sk-second");
      assert.equal(reads, 0);
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each([true, false])(
    "migrates only sensitive literals with a duplicate name (plain last: %s)",
    (plainLast) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const id = ProviderInstanceId.make("codex_personal");
        const plain = { name: "FOO", sensitive: false, value: "public" };
        const secrets = ["first", "last", ""].map((value) => ({
          name: "FOO",
          sensitive: true,
          value,
        }));
        const environment = plainLast ? [...secrets, plain] : [plain, ...secrets];
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            providerInstances: {
              [id]: { driver: "codex", environment, config: {} },
            },
          }),
        );
        const loaded = (yield* service.getSettings).providerInstances[id]?.environment;
        assert.deepEqual(
          loaded?.map((row) => row.value),
          environment.map((row) => (row.sensitive && row.value ? "last" : row.value)),
        );
        const disk = (yield* decodeServerSettingsJson(yield* fs.readFileString(settingsPath)))
          .providerInstances[id]?.environment;
        assert.deepEqual(
          disk,
          environment.map((row) =>
            row.sensitive && row.value ? { ...row, value: "", valueRedacted: true } : row,
          ),
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps the inline value on disk when secret migration fails", () => {
    const cause = new ServerSecretStore.SecretStorePersistError({
      resource: "provider environment secret",
      cause: new Error("Secret storage unavailable"),
    });
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        set: () => Effect.fail(cause),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerSecret),
      Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-inline-secret-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const original =
        '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}';
      yield* fs.writeFileString(config.settingsPath, original);
      const error = yield* Effect.flip(
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true }],
              config: {},
            },
          },
        }),
      );
      assert.equal(error.operation, "write-secret");
      assert.strictEqual(error.cause, cause);
      assert.equal(yield* fs.readFileString(config.settingsPath), original);
      const settings = yield* service.getSettings;
      assert.equal(
        settings.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each(
    [
      {
        label: "preserves an inline secret on a redacted settings save",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "inline-test-token",
      },
      {
        label: "preserves the effective last inline secret when names are duplicated",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "last-inline-test-token",
        duplicate: true,
      },
      {
        label: "replaces an inline secret with an explicit value",
        variable: { name: "API_TOKEN", value: "replacement-test-token", sensitive: true },
        expected: "replacement-test-token",
      },
      {
        label: "clears an inline secret with an explicit empty value",
        variable: { name: "API_TOKEN", value: "", sensitive: true },
        expected: "",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )("%s", ([, { variable, expected, duplicate }]) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        duplicate
          ? '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true},{"name":"API_TOKEN","value":"last-inline-test-token","sensitive":true}],"config":{}}}}'
          : '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}',
      );
      const initial = yield* serverSettings.getSettings;
      // Startup moves the inline secret to the store; duplicate names share the last value.
      assert.equal(
        initial.providerInstances[instanceId]?.environment?.[0]?.value,
        duplicate ? "last-inline-test-token" : "inline-test-token",
      );

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Renamed provider",
            environment: duplicate ? [variable, variable] : [variable],
            config: {},
          },
        },
      });
      assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "inline-test-token");
      assert.notInclude(raw, "replacement-test-token");

      const reloaded = yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        return yield* fresh.getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ServerSecretStore.layer)),
        ),
      );
      assert.equal(reloaded.providerInstances[instanceId]?.environment?.[0]?.value, expected);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each(
    [
      { label: "redacted then empty sensitive", duplicate: { value: "", sensitive: true } },
      {
        label: "empty sensitive then redacted",
        duplicate: { value: "", sensitive: true },
        redactedLast: true,
      },
      { label: "redacted then plain", duplicate: { value: "plain-foo", sensitive: false } },
      {
        label: "plain then redacted",
        duplicate: { value: "plain-foo", sensitive: false },
        redactedLast: true,
      },
      {
        label: "secret reference then redacted",
        duplicate: {
          value: { provider: SecretProviderId.make("personal"), reference: "op://Private/FOO" },
          sensitive: true,
        },
        redactedLast: true,
      },
      {
        label: "inline seed, redacted then empty sensitive",
        duplicate: { value: "", sensitive: true },
        inline: '[{"name":"FOO","value":"stored-foo","sensitive":true}]',
      },
      {
        label: "inline seed with an empty duplicate, redacted then empty sensitive",
        duplicate: { value: "", sensitive: true },
        inline:
          '[{"name":"FOO","value":"stored-foo","sensitive":true},{"name":"FOO","value":"","sensitive":true}]',
      },
      {
        label: "inline seed with an empty duplicate, new value then redacted",
        duplicate: { value: "new-foo", sensitive: true },
        redactedLast: true,
        inline:
          '[{"name":"FOO","value":"stored-foo","sensitive":true},{"name":"FOO","value":"","sensitive":true}]',
        expected: "new-foo",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )(
    "keeps a stored secret a redacted row still claims when a duplicate name is saved (%s)",
    ([, { duplicate, redactedLast, inline, expected = "stored-foo" }]) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_personal");
        const save = (environment: ProviderInstanceEnvironment) =>
          service.updateSettings({
            providerInstances: {
              [instanceId]: { driver: ProviderDriverKind.make("codex"), environment, config: {} },
            },
          });
        if (inline) {
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(
            config.settingsPath,
            `{"providerInstances":{"codex_personal":{"driver":"codex","environment":${inline},"config":{}}}}`,
          );
          yield* service.getSettings;
        } else {
          yield* save([{ name: "FOO", value: "stored-foo", sensitive: true }]);
        }
        const redacted = { name: "FOO", value: "", sensitive: true, valueRedacted: true };
        const copy = { name: "FOO", ...duplicate };
        yield* save(redactedLast ? [copy, redacted] : [redacted, copy]);

        const reloaded = yield* Effect.gen(function* () {
          const fresh = yield* ServerSettingsModule.ServerSettingsService;
          return yield* fresh.getSettings;
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ServerSecretStore.layer)),
          ),
        );
        assert.equal(
          reloaded.providerInstances[instanceId]?.environment?.[redactedLast ? 1 : 0]?.value,
          expected,
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("removes a kept secret once every row with its name is deleted", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const instanceId = ProviderInstanceId.make("codex_personal");
      const save = (environment: ProviderInstanceEnvironment) =>
        service.updateSettings({
          providerInstances: {
            [instanceId]: { driver: ProviderDriverKind.make("codex"), environment, config: {} },
          },
        });
      yield* save([{ name: "FOO", value: "stored-foo", sensitive: true }]);
      yield* save([
        { name: "FOO", value: "", sensitive: true, valueRedacted: true },
        { name: "FOO", value: "plain-foo", sensitive: false },
      ]);
      const secretName = "provider-env-Y29kZXhfcGVyc29uYWw-Rk9P";
      assert.isTrue(Option.isSome(yield* store.get(secretName)));
      yield* save([]);
      assert.isTrue(Option.isNone(yield* store.get(secretName)));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect.each([true, false])(
    "preserves duplicate secret operation order (sensitive last: %s)",
    (sensitiveLast) =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const instanceId = ProviderInstanceId.make("codex_duplicate");
        const secret = { name: "API_TOKEN", value: "secret-last", sensitive: true };
        const plain = { name: "API_TOKEN", value: "plain-last", sensitive: false };
        const next = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: sensitiveLast ? [plain, secret] : [secret, plain],
              config: {},
            },
          },
        });
        assert.equal(
          next.providerInstances[instanceId]?.environment?.at(-1)?.value,
          sensitiveLast ? "secret-last" : "plain-last",
        );
        assert.equal(
          next.providerInstances[instanceId]?.environment?.find((v) => v.sensitive)?.value,
          sensitiveLast ? "secret-last" : "",
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "uses the same secret lifecycle for provider config, environment, GitHub tokens, and text generators while stripping removed forges and unknown drivers",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const instanceId = ProviderInstanceId.make("antigravity_secrets");
        const removedDriverId = ProviderInstanceId.make("cursor_removed");
        const routerId = ProviderInstanceId.make("openrouter_secrets");
        const deepseekId = ProviderInstanceId.make("deepseek-test");
        const saved = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { apiKey: "config-secret" },
              environment: [
                { name: "API_TOKEN", value: "env-secret", sensitive: true },
                { name: "BASE_URL", value: "https://example.test", sensitive: false },
              ],
            },
            [removedDriverId]: {
              driver: ProviderDriverKind.make("cursor"),
              config: { apiKey: "removed-driver-secret" },
            },
            [ProviderInstanceId.make("grok")]: {
              driver: ProviderDriverKind.make("grok"),
              enabled: true,
              config: { binaryPath: "/opt/grok/bin/grok" },
            },
            [deepseekId]: {
              driver: ProviderDriverKind.make("deepseek"),
              enabled: true,
              config: { binaryPath: "/opt/dsh", dshHomePath: "/opt/dsh-home" },
              environment: [
                { name: "deepseek_api_key", value: "deepseek-secret", sensitive: false },
              ],
            },
          },
          sourceControlHosts: {
            github: { tokens: { "github.com": "github-secret" } },
            bitbucket: { email: "me@example.test", accessToken: "bitbucket-secret" },
            gitcafe: { token: "gitcafe-secret" },
            gitlab: { tokens: { "gitlab.com": "gitlab-secret" } },
          },
          textGenerators: {
            [routerId]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: "router-secret",
              enabled: true,
            },
          },
        });
        const liveValues = [
          "config-secret",
          "env-secret",
          "github-secret",
          "router-secret",
          "deepseek-secret",
        ];
        const strippedValues = [
          "removed-driver-secret",
          "bitbucket-secret",
          "gitcafe-secret",
          "gitlab-secret",
        ];
        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        const disk = yield* fs.readFileString(config.settingsPath);
        for (const value of liveValues) {
          assert.include(JSON.stringify(saved), value);
          assert.notInclude(JSON.stringify(client), value);
          assert.notInclude(disk, value);
        }
        for (const value of strippedValues) {
          assert.notInclude(JSON.stringify(saved), value);
          assert.notInclude(JSON.stringify(client), value);
          assert.notInclude(disk, value);
        }
        assert.isUndefined(saved.sourceControlHosts.bitbucket);
        assert.isUndefined(saved.sourceControlHosts.gitcafe);
        assert.isUndefined(saved.sourceControlHosts.gitlab);
        assert.isUndefined(saved.providerInstances[removedDriverId]?.config);
        assert.deepEqual(saved.providerInstances[ProviderInstanceId.make("grok")]?.config, {
          binaryPath: "/opt/grok/bin/grok",
        });
        assert.deepEqual(client.providerInstances[deepseekId]?.config, {
          binaryPath: "/opt/dsh",
          dshHomePath: "/opt/dsh-home",
        });
        assert.deepInclude(client.providerInstances[deepseekId]?.environment?.[0], {
          name: "deepseek_api_key",
          sensitive: true,
          valueRedacted: true,
        });
        assert.include(JSON.stringify(client), "https://example.test");
        const echoed = yield* service.updateSettings({
          providerInstances: client.providerInstances,
          sourceControlHosts: client.sourceControlHosts,
          textGenerators: client.textGenerators,
        });
        for (const value of liveValues) assert.include(JSON.stringify(echoed), value);
        const renamed = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...client.providerInstances[instanceId]!, displayName: "Renamed" },
        });
        assert.propertyVal(
          renamed.providerInstances[instanceId]?.config,
          "apiKey",
          "config-secret",
        );

        for (const apiKey of ["replacement-secret", ""]) {
          const changed = yield* service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { ...client.providerInstances[instanceId]!, config: { apiKey } },
          });
          assert.propertyVal(changed.providerInstances[instanceId]?.config, "apiKey", apiKey);
          const redacted = ServerSettingsModule.redactServerSettingsForClient(changed, {
            secretReferences: true,
          });
          assert.propertyVal(
            redacted.providerInstances[instanceId]?.config,
            "apiKey",
            apiKey ? "••••••" : "",
          );
        }

        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: saved.providerInstances[instanceId]!,
        });

        const secretNames = [
          "provider-config-YW50aWdyYXZpdHlfc2VjcmV0cw-YW50aWdyYXZpdHk-YXBpS2V5",
          "provider-env-YW50aWdyYXZpdHlfc2VjcmV0cw-QVBJX1RPS0VO",
          `provider-env-${Buffer.from(deepseekId).toString("base64url")}-${Buffer.from("deepseek_api_key").toString("base64url")}`,
          sourceControlHostSecretName({
            kind: "github",
            field: "tokens",
            serverHost: "github.com",
          }),
          `text-generator-${Buffer.from(routerId, "utf8").toString("base64url")}-${Buffer.from("apiKey", "utf8").toString("base64url")}`,
        ];
        for (const name of secretNames) {
          assert.isTrue(Option.isSome(yield* store.get(name)), name);
        }
        const secret = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Antigravity/token",
        };
        const referenced = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...client.providerInstances[instanceId]!,
            environment: [
              { name: "API_TOKEN", value: secret, sensitive: true, valueRedacted: true },
            ],
          },
        });
        assert.isTrue(Option.isNone(yield* store.get(secretNames[1]!)));
        assert.deepEqual(
          ServerSettingsModule.redactServerSettingsForClient(referenced, { secretReferences: true })
            .providerInstances[instanceId]?.environment,
          [{ name: "API_TOKEN", value: secret, sensitive: true }],
        );
        yield* service.updateSettings({
          providerInstances: {},
          sourceControlHosts: { github: { tokens: {} } },
          textGenerators: { [routerId]: null },
        });
        for (const name of secretNames) {
          assert.isTrue(Option.isNone(yield* store.get(name)));
        }
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps GLM API keys on ACP registry instances secret, migrating plaintext ones", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const instanceId = ProviderInstanceId.make("glm-acp");
      const key = "1234567890abcdef.SecretPart9876";
      const alias = "fedcba0987654321.AliasPart1234";
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            [instanceId]: {
              driver: "acpRegistry",
              environment: [
                { name: "Z_AI_API_KEY", value: key, sensitive: false },
                { name: "zai_api_key", value: alias },
                { name: "GLM_REGION", value: "intl", sensitive: false },
              ],
              config: { source: "local", commandPath: "/opt/glm/bin/glm-acp-agent" },
            },
          },
        }),
      );
      const redactedEnvironment = (settings: ServerSettings) =>
        ServerSettingsModule.redactServerSettingsForClient(settings, { secretReferences: true })
          .providerInstances[instanceId]?.environment;
      const expectRedacted = (settings: ServerSettings) => {
        const environment = redactedEnvironment(settings);
        assert.deepInclude(environment?.[0], {
          name: "Z_AI_API_KEY",
          sensitive: true,
          valueRedacted: true,
        });
        assert.deepInclude(environment?.[1], {
          name: "zai_api_key",
          sensitive: true,
          valueRedacted: true,
        });
        assert.deepInclude(environment?.[2], {
          name: "GLM_REGION",
          value: "intl",
          sensitive: false,
        });
        assert.notInclude(JSON.stringify(environment), key);
        assert.notInclude(JSON.stringify(environment), alias);
      };

      const secretName = (name: string) =>
        `provider-env-${Buffer.from(instanceId).toString("base64url")}-${Buffer.from(name).toString("base64url")}`;
      const storedText = (name: string) =>
        store
          .get(secretName(name))
          .pipe(Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))));

      const loaded = yield* service.getSettings;
      expectRedacted(loaded);
      // Startup alone moves the plaintext keys into the secret store, before any save.
      const migratedDisk = yield* fs.readFileString(config.settingsPath);
      assert.notInclude(migratedDisk, key);
      assert.notInclude(migratedDisk, alias);
      assert.include(migratedDisk, "intl");
      assert.deepEqual(yield* storedText("Z_AI_API_KEY"), Option.some(key));
      assert.deepEqual(yield* storedText("zai_api_key"), Option.some(alias));
      assert.deepEqual(
        loaded.providerInstances[instanceId]?.environment?.map(({ value }) => value),
        [key, alias, "intl"],
      );
      const saved = yield* service.updateSettings({
        providerInstances: ServerSettingsModule.redactServerSettingsForClient(loaded, {
          secretReferences: true,
        }).providerInstances,
      });
      assert.deepEqual(
        saved.providerInstances[instanceId]?.environment?.map(({ value }) => value),
        [key, alias, "intl"],
      );
      expectRedacted(saved);
      const disk = yield* fs.readFileString(config.settingsPath);
      assert.notInclude(disk, key);
      assert.notInclude(disk, alias);
      assert.include(disk, "intl");
      assert.isTrue(Option.isSome(yield* store.get(secretName("Z_AI_API_KEY"))));
      assert.isTrue(Option.isSome(yield* store.get(secretName("zai_api_key"))));
      expectRedacted(yield* service.getSettings);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect(
    "fail-closes redaction for every string leaf on unknown forge kinds and unknown provider drivers",
    () =>
      Effect.gen(function* () {
        const raw = yield* decodeServerSettings({
          sourceControlHosts: {
            github: {
              hosts: { "github.com": { account: "work" } },
              tokens: { "github.com": "ghp_live" },
            },
            bitbucket: { email: "me@example.test", accessToken: "bb-raw-token" },
            gitlab: { tokens: { "gitlab.com": "glpat-raw-token" }, nested: ["arr-secret"] },
          },
          providerInstances: {
            cursor: {
              driver: "cursor",
              config: {
                apiKey: "cursor-raw-token",
                nested: { secret: "nested-provider-secret", count: 3, enabled: true },
                tokens: ["list-token"],
              },
            },
          },
        });

        const redacted = ServerSettingsModule.redactServerSettingsForClient(raw, {
          secretReferences: true,
        });
        const serialized = JSON.stringify(redacted);
        for (const secret of [
          "ghp_live",
          "bb-raw-token",
          "me@example.test",
          "glpat-raw-token",
          "arr-secret",
          "cursor-raw-token",
          "nested-provider-secret",
          "list-token",
        ]) {
          assert.notInclude(serialized, secret);
        }
        assert.deepEqual(redacted.sourceControlHosts.github, {
          hosts: { "github.com": { account: "work" } },
          tokens: { "github.com": SECRET_REDACTED },
        });
        assert.deepEqual(redacted.sourceControlHosts.bitbucket, {
          email: SECRET_REDACTED,
          accessToken: SECRET_REDACTED,
        });
        assert.deepEqual(redacted.sourceControlHosts.gitlab, {
          tokens: { "gitlab.com": SECRET_REDACTED },
          nested: [SECRET_REDACTED],
        });
        assert.deepEqual(redacted.providerInstances[ProviderInstanceId.make("cursor")]?.config, {
          apiKey: SECRET_REDACTED,
          nested: { secret: SECRET_REDACTED, count: 3, enabled: true },
          tokens: [SECRET_REDACTED],
        });
      }),
  );

  it.effect("moves saved provider credentials to the secret store when settings load", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            antigravity: { driver: "antigravity", config: { apiKey: "legacy-api-key" } },
          },
        }),
      );
      const saved = yield* service.getSettings;
      const antigravity = ProviderInstanceId.make("antigravity");
      assert.propertyVal(saved.providerInstances[antigravity]?.config, "apiKey", "legacy-api-key");
      const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      assert.notInclude(yield* fs.readFileString(config.settingsPath), "legacy-api-key");
      assert.notInclude(JSON.stringify(client), "legacy-api-key");
      const clientConfig = client.providerInstances[antigravity]?.config as Record<string, unknown>;
      const edited = yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: antigravity,
        instance: {
          ...client.providerInstances[antigravity]!,
          config: { ...clientConfig, binaryPath: "/opt/antigravity" },
        },
      });
      assert.deepInclude(edited.providerInstances[antigravity]?.config, {
        binaryPath: "/opt/antigravity",
        apiKey: "legacy-api-key",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "keeps source control host secrets in the secret store and tells clients only that one is set",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        const saved = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { email: "me@example.com", accessToken: "bb-access" },
            github: {
              hosts: { "github.com": { account: "work" } },
              tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" },
            },
          },
        });
        assert.isUndefined(saved.sourceControlHosts.bitbucket);
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        for (const secret of ["bb-access", "ghp_dotcom", "ghp_ghe"]) assert.notInclude(raw, secret);

        const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        }).sourceControlHosts;
        assert.isUndefined(forClient.bitbucket);
        assert.deepEqual(forClient.github?.hosts, { "github.com": { account: "work" } });
        assert.notInclude(JSON.stringify(forClient), "ghp_dotcom");

        yield* serverSettings.updateSettings({ sourceControlHosts: forClient });
        yield* serverSettings.updateSettings({
          sourceControlHosts: { github: { hosts: { "github.com": { account: "personal" } } } },
        });
        const kept = (yield* serverSettings.getSettings).sourceControlHosts;
        assert.deepEqual(kept.github?.hosts, { "github.com": { account: "personal" } });
        assert.deepEqual(kept.github?.tokens, {
          "github.com": "ghp_dotcom",
          "ghe.acme.test": "ghp_ghe",
        });

        const cleared = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            github: {
              tokens: {
                "github.com": "",
                "ghe.acme.test": (forClient.github!.tokens as Record<string, string>)[
                  "ghe.acme.test"
                ],
              },
            },
          },
        });
        assert.deepEqual(cleared.sourceControlHosts.github?.tokens, {
          "github.com": "",
          "ghe.acme.test": "ghp_ghe",
        });
        const stored = (kind: string, field: string, serverHost: string | null) =>
          secrets.get(sourceControlHostSecretName({ kind, field, serverHost }));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));

        const gitHubReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/GitHub/token",
        };
        yield* serverSettings.updateSettings({
          sourceControlHosts: {
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "github.com")));
        const referenced = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            github: { tokens: { "github.com": gitHubReference, "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
        const redacted = ServerSettingsModule.redactServerSettingsForClient(referenced, {
          secretReferences: true,
        }).sourceControlHosts;
        const tokens = redacted.github?.tokens as Record<string, unknown>;
        assert.deepEqual(tokens["github.com"], gitHubReference);
        assert.notEqual(tokens["ghe.acme.test"], "ghp_ghe");

        // A client that cannot decode references sees saved secrets and can send them back.
        const routerReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Router/key",
        };
        const antigravityReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Gemini/key",
        };
        const antigravity = ProviderInstanceId.make("antigravity");
        const router = ProviderInstanceId.make("openrouter");
        const withReferences = yield* serverSettings.updateSettings({
          textGenerators: {
            [router]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: routerReference,
              enabled: true,
            },
          },
          providerInstances: {
            [antigravity]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { authMethod: "gemini-api-key", apiKey: antigravityReference },
            },
          },
        });
        const legacy = ServerSettingsModule.redactServerSettingsForClient(withReferences, {
          secretReferences: false,
        });
        assert.notInclude(JSON.stringify(legacy), "op://");
        assert.equal(legacy.textGenerators[router]?.apiKey, SECRET_REDACTED);
        const configOf = (settings: ServerSettings, id: ProviderInstanceId) =>
          settings.providerInstances[id]?.config as Record<string, unknown> | undefined;
        assert.equal(configOf(legacy, antigravity)?.apiKey, SECRET_REDACTED);
        const echoed = yield* serverSettings.updateSettings({
          sourceControlHosts: legacy.sourceControlHosts,
          textGenerators: legacy.textGenerators,
          providerInstances: legacy.providerInstances,
        });
        assert.deepEqual(echoed.sourceControlHosts.github?.tokens, {
          "github.com": gitHubReference,
          "ghe.acme.test": "ghp_ghe",
        });
        assert.deepEqual(echoed.textGenerators[router]?.apiKey, routerReference);
        assert.deepEqual(configOf(echoed, antigravity)?.apiKey, antigravityReference);
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("a kept secret is dropped when the address it is sent to changes", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const router = ProviderInstanceId.make("openrouter");
      const reference = {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/Router/key",
      };
      const patch = (input: {
        readonly baseUrl: string;
        readonly secret: SettingsSecretValue;
      }) => ({
        textGenerators: {
          [router]: {
            kind: "openaiCompatible" as const,
            baseUrl: input.baseUrl,
            apiKey: input.secret,
            enabled: true,
          },
        },
      });
      const saved = { baseUrl: "https://router.test/v1" };
      const elsewhere = { baseUrl: "https://elsewhere.test/v1" };
      const apiKey = (settings: ServerSettings) => settings.textGenerators[router]?.apiKey;

      yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
      assert.equal(
        apiKey(yield* service.updateSettings(patch({ ...saved, secret: SECRET_REDACTED }))),
        "saved-fixture",
      );
      assert.equal(
        apiKey(yield* service.updateSettings(patch({ ...elsewhere, secret: SECRET_REDACTED }))),
        "",
      );
      assert.equal(
        apiKey(yield* service.updateSettings(patch({ ...saved, secret: "typed-fixture" }))),
        "typed-fixture",
      );

      yield* service.updateSettings(patch({ ...saved, secret: reference }));
      assert.equal(
        apiKey(yield* service.updateSettings(patch({ ...elsewhere, secret: reference }))),
        "",
      );

      const sameAddress = [
        { baseUrl: "https://router.test/v1/" },
        { baseUrl: "https://Router.test/v1//" },
      ];
      const otherAddress = [
        { baseUrl: "https://router.test:8443/v1" },
        { baseUrl: "http://router.test/v1" },
        { baseUrl: "https://router.test/V1" },
        { baseUrl: "https://router.test/v1/v1/" },
      ];
      for (const [addresses, expected] of [
        [sameAddress, "saved-fixture"],
        [otherAddress, ""],
      ] as const) {
        for (const address of addresses) {
          yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
          assert.equal(
            apiKey(yield* service.updateSettings(patch({ ...address, secret: SECRET_REDACTED }))),
            expected,
            JSON.stringify(address),
          );
        }
      }
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("knows every strictly decoded field that can hold a secret reference", () =>
    Effect.sync(() => {
      // Shipped clients decode these as strings. Each must be covered by the older-client case above.
      assert.deepEqual(strictSecretReferencePaths(ServerSettings.ast), ["textGenerators.*.apiKey"]);
    }),
  );

  it.effect("compares the materialized sign-in under the settings writer lock", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const patch = (value: string) => ({
        sourceControlHosts: { github: { signIns: { "github.com": value } } },
      });
      yield* settings.updateSettings(patch("old-session"));
      const original = yield* fs.readFileString(settingsPath);
      assert.notInclude(original, "old-session");

      const replace = () =>
        settings.mutateSettings((current) =>
          (current.sourceControlHosts.github?.signIns as Record<string, unknown>)?.[
            "github.com"
          ] === "old-session"
            ? patch("next-session")
            : undefined,
        );
      assert.isTrue(yield* replace());
      const updated = yield* fs.readFileString(settingsPath);
      assert.notInclude(updated, "next-session");
      assert.isFalse(yield* replace());
      assert.equal(yield* fs.readFileString(settingsPath), updated);
      assert.deepEqual((yield* settings.getSettings).sourceControlHosts.github?.signIns, {
        "github.com": "next-session",
      });
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("preserves the legacy file and refuses saves until the token can be copied", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const legacyKey = `github-token-${Buffer.from("github.com", "utf8").toString("base64url")}`;
      const target = sourceControlHostSecretName({
        kind: "github",
        field: "tokens",
        serverHost: "github.com",
      });
      let copyBlocked = true;
      const cause = new ServerSecretStore.SecretStoreReadError({
        resource: legacyKey,
        cause: PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFile",
          pathOrDescriptor: legacyKey,
          description: "Secret backend unavailable.",
        }),
      });
      const layerSettings = Layer.fresh(ServerSettingsModule.layer).pipe(
        Layer.provide(
          Layer.succeed(ServerSecretStore.ServerSecretStore, {
            ...secrets,
            get: (name) =>
              copyBlocked && name === legacyKey ? Effect.fail(cause) : secrets.get(name),
          }),
        ),
      );
      const legacy = JSON.stringify(
        {
          providers: {},
          github: {
            hosts: { "github.com": { account: "work" } },
            tokens: { "github.com": SECRET_REDACTED },
          },
        },
        null,
        2,
      );
      yield* secrets.set(legacyKey, new TextEncoder().encode("ghp_saved"));
      yield* fileSystem.writeFileString(serverConfig.settingsPath, legacy);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        yield* settings.getSettings;
        assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), legacy);
        const failedSave = yield* Effect.flip(settings.updateSettings({ idleCompaction: "off" }));
        assert.equal(failedSave._tag, "ServerSettingsError");
        assert.equal(failedSave.operation, "read-file");
        assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), legacy);

        let cliCalls = 0;
        yield* Effect.gen(function* () {
          const host = yield* SourceControlHost.SourceControlHost;
          assert.deepInclude(yield* Effect.flip(host.settings.get), {
            _tag: "ServerSettingsError",
            operation: "read-secret",
          });
          const { discovery } = yield* github.make;
          if (discovery.type !== "managed-cli")
            return yield* Effect.die("Expected GitHub discovery");
          cliCalls = 0;
          const failure = yield* discovery
            .refineUnknownRemote({
              cwd: "/example",
              context: {
                provider: { kind: github.kind, name: "GitHub", baseUrl: "https://github.com" },
                remoteName: "origin",
                remoteUrl: "https://github.com/owner/repo",
              },
            })
            .pipe(Effect.flip);
          if (!isServerSettingsError(failure)) return yield* Effect.die(failure);
          assert.equal(failure.operation, "read-secret");
          assert.equal(cliCalls, 0);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerFeatureFlagsTest({}),
              SourceControlRateLimit.layer,
              ServerSourceControlHost.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
                    Layer.mock(VcsProcess.VcsProcess)({
                      run: () =>
                        Effect.sync(() => {
                          cliCalls++;
                          return {
                            exitCode: ChildProcessSpawner.ExitCode(0),
                            stdout: "",
                            stderr: "",
                            stdoutTruncated: false,
                            stderrTruncated: false,
                          };
                        }),
                    }),
                  ),
                ),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Environment, { GH_TOKEN: "ambient-token" }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("Unexpected GitHub HTTP request")),
          ),
        );
      }).pipe(Effect.provide(layerSettings));

      copyBlocked = false;
      const loaded = yield* Effect.service(ServerSettingsModule.ServerSettingsService).pipe(
        Effect.flatMap((settings) => settings.getSettings),
        Effect.provide(layerSettings),
      );
      assert.deepEqual(loaded.sourceControlHosts.github?.hosts, {
        "github.com": { account: "work" },
      });
      assert.deepEqual(loaded.sourceControlHosts.github?.tokens, { "github.com": "ghp_saved" });
      assert.isTrue(Option.isNone(yield* secrets.get(legacyKey)));
      assert.isTrue(Option.isSome(yield* secrets.get(target)));
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, '"providers"');
      assert.include(raw, '"sourceControlHosts"');
    }).pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
          Layer.provideMerge(ServerConfig.layerTest("/example", { prefix: "hb-settings-legacy-" })),
        ),
      ),
    ),
  );

  it.effect("migrates retired github keys on load while stripping removed bitbucket keys", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const marker = "\u2022\u2022\u2022\u2022\u2022\u2022";
      const legacyGitHubSecret = `github-token-${Buffer.from("github.com", "utf8").toString("base64url")}`;
      yield* secrets.set(legacyGitHubSecret, new TextEncoder().encode("ghp_saved"));
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          bitbucket: { email: "me@example.com", accessToken: "bb-plaintext-secret" },
          github: {
            hosts: { "github.com": { account: "work" } },
            tokens: { "github.com": marker },
          },
        }),
      );

      const loaded = (yield* serverSettings.getSettings).sourceControlHosts;

      assert.isUndefined(loaded.bitbucket);
      assert.deepEqual(loaded.github?.tokens, { "github.com": "ghp_saved" });
      assert.deepEqual(loaded.github?.hosts, { "github.com": { account: "work" } });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "bitbucket");
      assert.notInclude(raw, "bb-plaintext-secret");
      assert.notInclude(raw, "ghp_saved");
      assert.include(raw, "sourceControlHosts");
      assert.isTrue(Option.isNone(yield* secrets.get(legacyGitHubSecret)));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect(
    "moves a hand-edited github token into the secret store and strips removed forge or unknown driver secrets on load",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        yield* fileSystem.writeFileString(
          serverConfig.settingsPath,
          JSON.stringify({
            sourceControlHosts: {
              github: { tokens: { "github.com": "hand-edited-ghp" } },
              bitbucket: { accessToken: "hand-edited-bitbucket-token" },
            },
            providerInstances: {
              cursor_old: { driver: "cursor", config: { apiKey: "hand-edited-cursor-token" } },
            },
          }),
        );

        const loaded = yield* serverSettings.getSettings;
        const client = ServerSettingsModule.redactServerSettingsForClient(loaded, {
          secretReferences: true,
        });
        const onDisk = yield* fileSystem.readFileString(serverConfig.settingsPath);

        assert.deepEqual(loaded.sourceControlHosts.github?.tokens, {
          "github.com": "hand-edited-ghp",
        });
        assert.isUndefined(loaded.sourceControlHosts.bitbucket);
        assert.isUndefined(loaded.providerInstances[ProviderInstanceId.make("cursor_old")]?.config);
        for (const secret of [
          "hand-edited-ghp",
          "hand-edited-bitbucket-token",
          "hand-edited-cursor-token",
        ]) {
          assert.notInclude(onDisk, secret);
          assert.notInclude(JSON.stringify(client), secret);
        }
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reports directory sync failure without rolling back a visible settings commit",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let directory: string | undefined;
        const failure = PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "sync",
          cause: Object.assign(new Error("fsync"), { code: "EIO" }),
        });
        const failing = FileSystem.FileSystem.of({
          ...fs,
          open: (file, options) =>
            fs
              .open(file, options)
              .pipe(
                Effect.map((handle): FileSystem.File =>
                  file === directory
                    ? Object.create(handle, { sync: { value: Effect.fail(failure) } })
                    : handle,
                ),
              ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const { settingsPath } = yield* ServerConfig.ServerConfig;
          directory = path.dirname(settingsPath);
          const id = ProviderInstanceId.make("codex_personal");
          const changes = yield* service.subscribeChanges;
          const failed = yield* service
            .updateSettings({
              providerInstances: {
                [id]: {
                  driver: ProviderDriverKind.make("codex"),
                  environment: [{ name: "FOO", value: "new", sensitive: true }],
                  config: {},
                },
              },
            })
            .pipe(Effect.flip);
          assert.equal(failed.operation, "write-file");
          const stored = yield* ServerSecretStore.ServerSecretStore;
          assert.equal(
            new TextDecoder().decode(
              Option.getOrThrow(yield* stored.get("provider-env-Y29kZXhfcGVyc29uYWw-Rk9P")),
            ),
            "new",
          );
          const disk = yield* decodeServerSettingsJson(yield* fs.readFileString(settingsPath));
          assert.isTrue(disk.providerInstances[id]?.environment?.[0]?.valueRedacted);
          assert.equal(
            (yield* service.getSettings).providerInstances[id]?.environment?.[0]?.value,
            "new",
          );
          assert.equal(
            Option.getOrThrow(yield* Stream.runHead(changes)).providerInstances[id]
              ?.environment?.[0]?.value,
            "new",
          );
        }).pipe(
          Effect.provide(
            layerServerSettingsWithSecrets().pipe(
              Layer.provide(Layer.succeed(FileSystem.FileSystem, failing)),
            ),
          ),
        );
      }),
  );

  it.effect("rolls back provider secret changes when the settings file commit fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let failRename = false;
      let settingsPathToFail: string | undefined;
      let readDuringWrite: Effect.Effect<void> = Effect.void;
      const writeFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "rename",
        description: "Forced settings write failure.",
      });
      const failingFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        rename: (fromPath, toPath) =>
          failRename && toPath === settingsPathToFail
            ? readDuringWrite.pipe(Effect.andThen(Effect.fail(writeFailure)))
            : fileSystem.rename(fromPath, toPath),
      });
      const instanceId = ProviderInstanceId.make("antigravity_write_failure");
      const layerSettings = layerServerSettings().pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
      );

      yield* Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        settingsPathToFail = (yield* ServerConfig.ServerConfig).settingsPath;
        yield* serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
            config: { apiKey: "config-kept" },
          },
        });

        failRename = true;
        readDuringWrite = Effect.ignore(serverSettings.getSettings);
        const failedUpdate = yield* serverSettings
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
              config: { apiKey: "config-new" },
            },
          })
          .pipe(Effect.result);
        assert.equal(failedUpdate._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );

        const failed = yield* serverSettings
          .updateProviderInstance({ operation: "remove", instanceId })
          .pipe(Effect.result);
        assert.equal(failed._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    }),
  );

  it.effect.each(["response materialization", "partially committed write"] as const)(
    "rolls back provider secret changes after %s fails",
    (failure) => {
      const textDecoder = new TextDecoder();
      const secrets = new Map<string, Uint8Array>();
      let rejectNewSecret = false;
      const layerSecretStore = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) =>
            Effect.suspend(() => {
              const value = secrets.get(name);
              if (
                failure === "response materialization" &&
                rejectNewSecret &&
                value !== undefined &&
                textDecoder.decode(value) === "sk-new"
              ) {
                return Effect.fail(
                  new ServerSecretStore.SecretStoreReadError({
                    resource: `secret ${name}`,
                    cause: "Forced response materialization failure.",
                  }),
                );
              }
              return Effect.succeed(
                value === undefined ? Option.none() : Option.some(Uint8Array.from(value)),
              );
            }),
          set: (name, value) =>
            Effect.suspend(() => {
              secrets.set(name, Uint8Array.from(value));
              return failure === "partially committed write" &&
                rejectNewSecret &&
                textDecoder.decode(value) === "sk-new"
                ? Effect.fail(
                    new ServerSecretStore.SecretStorePersistError({
                      resource: `secret ${name}`,
                      cause: "chmod failed after rename",
                    }),
                  )
                : Effect.void;
            }),
          create: (name, value) =>
            Effect.sync(() => {
              secrets.set(name, Uint8Array.from(value));
            }),
          getOrCreateRandom: (name, bytes) =>
            Effect.sync(() => {
              const value = secrets.get(name) ?? new Uint8Array(bytes);
              secrets.set(name, value);
              return Uint8Array.from(value);
            }),
          remove: (name) =>
            Effect.sync(() => {
              secrets.delete(name);
            }),
        }),
      );
      const layerSettings = ServerSettingsModule.layer.pipe(
        Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
        Layer.provide(layerSecretStore),
        Layer.provideMerge(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3code-server-settings-materialization-failure-test-",
            }),
          ),
        ),
      );
      const instanceId = ProviderInstanceId.make("codex_materialization_failure");

      return Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        yield* serverSettings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
              config: { apiKey: "config-kept" },
            },
          },
        });

        rejectNewSecret = true;
        const failedUpdate = yield* serverSettings
          .updateSettings({
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
                config: { apiKey: "config-new" },
              },
            },
          })
          .pipe(Effect.result);

        assert.equal(failedUpdate._tag, "Failure");
        rejectNewSecret = false;
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    },
  );

  it.effect("folds legacy project overrides into projectSettingsOverrides once", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacyProject = ProjectId.make("project-legacy");
      const scriptedProject = ProjectId.make("project-scripted");
      const script: ProjectScript = {
        id: "check",
        name: "Check",
        command: "npm test",
        icon: "play",
        runOnWorktreeCreate: false,
      };
      const model = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
      const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));

      const modelJson = yield* encodeModelSelection(model);
      const encodeProjectScripts = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(ProjectScript)),
      );

      const scriptsJson = yield* encodeProjectScripts([script]);
      for (const [projectId, modelColumn, envMode, autoPull, scripts] of [
        [legacyProject, modelJson, "worktree", 1, scriptsJson],
        [scriptedProject, null, null, 0, scriptsJson],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            default_thread_env_mode, auto_pull, scripts_json, created_at, updated_at
          )
          VALUES (
            ${projectId}, ${"Project"}, ${`/tmp/${projectId}`}, ${modelColumn},
            ${envMode}, ${autoPull}, ${scripts},
            ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
          )
        `;
      }
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{"projectAgentBrowserAccessOverrides":{"${legacyProject}":false},"projectAutoPullOverrides":{"${scriptedProject}":true},"projectScriptOverrides":{"${legacyProject}":null}}`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.isTrue(settings.projectSettingsFolded);
      assert.deepEqual<ServerSettings["projectSettingsOverrides"]>(
        settings.projectSettingsOverrides,
        {
          [legacyProject]: {
            enableAgentBrowserAccess: false,
            defaultModelSelection: model,
            defaultThreadEnvMode: "worktree",
            defaultAutoPull: true,
          },
          [scriptedProject]: { defaultAutoPull: true, defaultProjectScripts: [script] },
        },
      );

      assert.deepEqual<ServerSettings["projectAutoPullOverrides"]>(
        settings.projectAutoPullOverrides,
        {
          [legacyProject]: true,
          [scriptedProject]: true,
        },
      );
      assert.deepEqual<ServerSettings["projectScriptOverrides"]>(settings.projectScriptOverrides, {
        [scriptedProject]: [script],
      });

      yield* serverSettings.updateSettings({
        projectSettingsOverrides: { [legacyProject]: null },
      });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      const persisted = yield* decodeServerSettings(JSON.parse(raw));
      assert.isTrue(persisted.projectSettingsFolded);
      assert.isUndefined(persisted.projectSettingsOverrides[legacyProject]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "folds legacy projectScriptOverrides entries with removed preview keys while preserving command, icon, and lifecycle flags",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const legacyFileProject = ProjectId.make("project-legacy-file-script");
        yield* fileSystem.writeFileString(
          serverConfig.settingsPath,
          JSON.stringify({
            projectScriptOverrides: {
              [legacyFileProject]: [
                {
                  id: "setup",
                  name: "Setup",
                  command: "vp i",
                  icon: "configure",
                  runOnWorktreeCreate: true,
                  runOnSettle: false,
                  stopOnSettle: true,
                  async: false,
                  previewUrl: "http://127.0.0.1:5173",
                  autoOpenPreview: true,
                },
              ],
            },
          }),
        );

        const settings = yield* serverSettings.getSettings;
        assert.isTrue(settings.projectSettingsFolded);
        assert.deepEqual(
          settings.projectSettingsOverrides[legacyFileProject]?.defaultProjectScripts,
          [
            {
              id: "setup",
              name: "Setup",
              command: "vp i",
              icon: "configure",
              runOnWorktreeCreate: true,
              runOnSettle: false,
              stopOnSettle: true,
              async: false,
            },
          ],
        );
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    { label: "malformed JSON", broken: '{"defaultAutoPull": tru' },
    { label: "an invalid auto-settle age", broken: '{"sidebarAutoSettleAfterDays": 0}' },
  ])("leaves settings.json with $label untouched and disables destructive defaults", ({ broken }) =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, auto_pull, scripts_json, created_at, updated_at
        )
        VALUES (
          ${"project-broken"}, ${"Project"}, ${"/tmp/project-broken"}, ${1}, ${"[]"},
          ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
        )
      `;
      yield* fileSystem.writeFileString(serverConfig.settingsPath, broken);

      const settings = yield* serverSettings.getSettings;
      assert.isFalse(settings.projectSettingsFolded);
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.equal(settings.defaultRuntimeMode, "approval-required");
      assert.deepEqual(settings.projectSettingsOverrides, {});

      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), broken);
    }).pipe(Effect.provide(layerServerSettings())),
  );
});

it.live("reloads a symlinked settings file after its target directory is replaced", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(
      path.join(active, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );
    yield* fs.remove(config.settingsPath, { force: true });
    yield* fs.symlink(path.join(active, "settings.json"), config.settingsPath);
    yield* service.start;
    const changes = yield* service.subscribeChanges;

    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn", "defaultAutoPull": true }`,
    );
    yield* fs.rename(active, path.join(dotfiles, "previous"));
    yield* fs.rename(restored, active);

    const restoredSettings = yield* changes.pipe(
      Stream.filter((settings) => settings.defaultAutoPull),
      Stream.runHead,
    );
    assert.isTrue(Option.isSome(restoredSettings));

    yield* fs.writeFileString(
      path.join(active, "settings.json"),
      `{ "responseStreamingMode": "paragraph" }`,
    );

    const reloaded = yield* changes.pipe(
      Stream.filter((settings) => settings.responseStreamingMode === "paragraph"),
      Stream.runHead,
    );
    assert.isTrue(Option.isSome(reloaded));
  }).pipe(
    Effect.scoped,
    // @effect-diagnostics-next-line multipleEffectProvide:off -- the settings layer reads the Node services provided below.
    Effect.provide(layerServerSettings()),
    Effect.provide(layerNodePlatform),
  ),
);

it.effect("reloads edits made while a settings watch retries registration", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let attempts = 0;
    const recovering = FileSystem.FileSystem.of({
      ...fs,
      watch: (_, options) =>
        Stream.suspend(() => {
          attempts++;
          if (attempts < 3)
            return Stream.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "watch",
              }),
            );
          options?.onReady?.();
          return Stream.never;
        }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      yield* service.start;
      const changes = yield* service.subscribeChanges;
      yield* fs.writeFileString(settingsPath, '{"responseStreamingMode":"turn"}');
      yield* TestClock.adjust("2 seconds");
      assert.equal(attempts, 2);
      yield* TestClock.adjust("2 seconds");
      assert.equal(attempts, 3);
      assert.equal(Option.getOrThrow(yield* Stream.runHead(changes)).responseStreamingMode, "turn");
      assert.equal((yield* service.getSettings).responseStreamingMode, "turn");
    }).pipe(
      Effect.provide(
        layerServerSettings().pipe(Layer.provide(Layer.succeed(FileSystem.FileSystem, recovering))),
      ),
    );
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect.each([false, true])(
  "suppresses only the save echo when a secret changes externally (during rename: %s)",
  (duringRename) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      let replaceAfterRename: (target: string) => Effect.Effect<void> = () => Effect.void;
      const watched = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          fs.rename(from, to).pipe(Effect.andThen(() => replaceAfterRename(to))),
        watch: (_, options) =>
          Stream.suspend(() => {
            options?.onReady?.();
            return Stream.fromQueue(events);
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const notify = Effect.gen(function* () {
          yield* Queue.offer(events, { _tag: "Create", path: path.basename(settingsPath) }).pipe(
            Effect.delay(1),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* TestClock.adjust("1 second");
          yield* service.withSettingsSnapshot(() => Effect.void);
        });
        yield* service.start;
        const changes = yield* service.subscribeChanges;
        const id = ProviderInstanceId.make("codex_personal");
        const replace = Effect.gen(function* () {
          yield* store.set(
            "provider-env-Y29kZXhfcGVyc29uYWw-Rk9P",
            new TextEncoder().encode("external"),
          );
          yield* writeFileStringAtomically({
            filePath: settingsPath,
            contents: yield* fs.readFileString(settingsPath),
          });
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (duringRename)
          replaceAfterRename = (target) =>
            target === settingsPath ? replace.pipe(Effect.orDie) : Effect.void;
        yield* service.updateSettings({
          providerInstances: {
            [id]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "FOO", value: "initial", sensitive: true }],
              config: {},
            },
          },
        });
        if (!duringRename) {
          yield* notify;
          yield* replace;
        }
        yield* notify;
        const values = yield* changes.pipe(Stream.take(2), Stream.runCollect);
        assert.deepEqual(
          values.map((settings) => settings.providerInstances[id]?.environment?.[0]?.value),
          ["initial", "external"],
        );
      }).pipe(
        Effect.provide(
          layerServerSettingsWithSecrets().pipe(
            Layer.provide(Layer.succeed(FileSystem.FileSystem, watched)),
          ),
        ),
      );
    }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("starts with symlinked settings when the settings directory watch fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let settingsDirectory: string | undefined;
    const watchFailure = PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "watch",
      description: "No file watches available.",
    });
    const failingFileSystem = FileSystem.FileSystem.of({
      ...fs,
      watch: (directory, options) =>
        directory === settingsDirectory ? Stream.fail(watchFailure) : fs.watch(directory, options),
    });
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      settingsDirectory = path.dirname(config.settingsPath);
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const target = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(target, config.settingsPath);

      yield* service.start;

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("publishes edits made before the restored settings watch is registered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    const target = path.join(active, "settings.json");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(target, `{ "responseStreamingMode": "turn" }`);
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );

    const replaced = yield* Deferred.make<void>();
    const registering = yield* Deferred.make<void>();
    const allowRegistration = yield* Deferred.make<void>();
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            watch: (directory, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  if (directory === dotfiles) {
                    options?.onReady?.();
                    return Stream.fromEffect(Deferred.await(replaced)).pipe(
                      Stream.as({ _tag: "Create", path: "active" } as const),
                      Stream.concat(Stream.never),
                    );
                  }
                  if (directory !== active) return fs.watch(directory, options);
                  if (yield* Deferred.isDone(replaced)) {
                    yield* Deferred.succeed(registering, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  options?.onReady?.();
                  return Stream.never;
                }),
              ),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.symlink(target, config.settingsPath);
      yield* service.start;
      const changes = yield* service.subscribeChanges;

      yield* fs.rename(active, path.join(dotfiles, "previous"));
      yield* fs.rename(restored, active);
      // Deliver the event on the test clock so it drains the watcher and any eager debounce.
      yield* Deferred.succeed(replaced, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(registering);
      yield* service.withSettingsSnapshot(() => Effect.void);
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* Deferred.succeed(allowRegistration, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");

      const published = yield* changes.pipe(Stream.runHead);
      assert.equal(Option.getOrThrow(published).responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("persists and reloads all voice settings including custom shortcuts atomically", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    yield* service.start;

    // Saving a non-default shortcut (e.g. Razer M6 / F13) keeps all 6 required shortcut fields intact.
    const f13 = {
      code: "F13",
      key: "F13",
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
    };
    const afterShortcut = yield* service.updateSettings({ voice: { shortcut: f13 } });
    assert.deepEqual(afterShortcut.voice.shortcut, f13);
    const rawAfterShortcut = yield* fs.readFileString(config.settingsPath);
    const reloadedShortcut = yield* decodeServerSettingsJson(rawAfterShortcut);
    assert.deepEqual(reloadedShortcut.voice.shortcut, f13);

    // Clearing shortcut to null and updating partial local/cleanup/customWords fields also persist cleanly.
    const afterNullShortcut = yield* service.updateSettings({
      voice: {
        enabled: true,
        shortcut: null,
        shortcutMode: "hold",
        language: "sr",
        maxDurationMs: 120_000,
        local: { baseUrl: "http://127.0.0.1:8178" },
        customWords: [{ term: "Хоботница", aliases: ["hobotnica"] }],
        cleanup: {
          enabled: true,
          consentedAt: "2026-12-15T10:00:00.000Z",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.3-astra",
          },
          correctionCue: "исправка",
        },
      },
    });
    assert.equal(afterNullShortcut.voice.enabled, true);
    assert.equal(afterNullShortcut.voice.shortcut, null);
    assert.equal(afterNullShortcut.voice.local.baseUrl, "http://127.0.0.1:8178");
    assert.equal(afterNullShortcut.voice.local.model, DEFAULT_SERVER_SETTINGS.voice.local.model);
    const rawFull = yield* fs.readFileString(config.settingsPath);
    const reloadedFull = yield* decodeServerSettingsJson(rawFull);
    assert.deepEqual(reloadedFull.voice, afterNullShortcut.voice);

    // Resetting shortcut back to the default persists cleanly without error.
    const afterReset = yield* service.updateSettings({
      voice: { shortcut: DEFAULT_SERVER_SETTINGS.voice.shortcut },
    });
    assert.deepEqual(afterReset.voice.shortcut, DEFAULT_SERVER_SETTINGS.voice.shortcut);
  }).pipe(Effect.provide(layerServerSettings().pipe(Layer.provideMerge(layerNodePlatform)))),
);

it.effect("preserves the previous implicit Voxtral model for sparse legacy voice settings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    yield* fs.writeFileString(config.settingsPath, JSON.stringify({ voice: { enabled: true } }));

    yield* service.start;
    const loaded = yield* service.getSettings;
    assert.equal(loaded.voice.local.model, "mistralai/Voxtral-Mini-4B-Realtime-2602");

    const persisted = JSON.parse(yield* fs.readFileString(config.settingsPath)) as {
      voice?: { local?: { model?: string } };
    };
    assert.equal(persisted.voice?.local?.model, "mistralai/Voxtral-Mini-4B-Realtime-2602");
  }).pipe(Effect.provide(layerServerSettings().pipe(Layer.provideMerge(layerNodePlatform)))),
);

it.effect("keeps the last valid settings when an edit does not parse", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
    const watched = FileSystem.FileSystem.of({
      ...fs,
      watch: (_, options) =>
        Stream.suspend(() => {
          options?.onReady?.();
          return Stream.fromQueue(events);
        }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const id = ProviderInstanceId.make("codex_personal");
      const edit = Effect.fnUntraced(function* (contents: string) {
        yield* fs.writeFileString(settingsPath, contents);
        yield* Queue.offer(events, { _tag: "Update", path: path.basename(settingsPath) }).pipe(
          Effect.delay(1),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("1 second");
        yield* service.withSettingsSnapshot(() => Effect.void);
      });
      yield* service.start;
      yield* service.updateSettings({
        providerInstances: {
          [id]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [{ name: "FOO", value: "secret", sensitive: true }],
            config: {},
          },
        },
      });
      const saved = yield* fs.readFileString(settingsPath);
      const changes = yield* service.subscribeChanges;

      yield* edit(saved.slice(0, -5));
      const kept = (yield* service.getSettings).providerInstances[id];
      assert.equal(kept?.environment?.[0]?.value, "secret");
      const refused = yield* service.updateSettings({ defaultAutoPull: true }).pipe(Effect.flip);
      assert.equal(refused.operation, "read-file");
      assert.isDefined((yield* service.getSettings).providerInstances[id]);

      yield* edit(saved.replace("{", '{ "defaultAutoPull": true,'));
      // The first change published after the save is the repaired file, never the defaults.
      const next = yield* changes.pipe(Stream.runHead);
      assert.isTrue(Option.getOrThrow(next).defaultAutoPull);
      assert.isDefined(Option.getOrThrow(next).providerInstances[id]);
    }).pipe(
      Effect.provide(
        layerServerSettingsWithSecrets().pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, watched)),
        ),
      ),
    );
  }).pipe(Effect.provide(layerNodePlatform)),
);

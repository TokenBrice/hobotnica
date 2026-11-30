import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  SecretProviderId,
  SecretProviderKind,
  type ServerSettings,
} from "@hobotnica/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GLM_ACP_BINARY_NAME, GLM_ACP_INSTANCE_ID } from "./GlmAcpDiscovery.ts";
import {
  DEV_REPLAY_INSTANCE_ID,
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
  providerHostLayer,
  seedDevReplayInstance,
  seedLocalGlmInstance,
} from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("clears a nested config.enabled:false flag when a project enables the instance", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          config: { enabled: false },
        },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: { enabled: true },
    });
  });

  it("does not revive an instance a project override references but settings no longer configure", () => {
    const settings = settingsWith({
      providerInstances: {},
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBeUndefined();
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });

  it("seeds the built-in grok default instance disabled until enabled in settings", () => {
    const merged = deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS);
    const grok = merged[ProviderInstanceId.make("grok")];

    expect(grok).toEqual({ driver: ProviderDriverKind.make("grok") });
    expect(resolveProviderInstanceEnabled(grok!)).toBe(false);
  });
});

describe("seedDevReplayInstance", () => {
  const seed = (devUrl: URL | undefined) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      yield* seedDevReplayInstance().pipe(
        Effect.provideService(ServerConfig.ServerConfig, { ...config, devUrl }),
      );
      const settings = yield* ServerSettingsService;
      return (yield* settings.getSettings).providerInstances[DEV_REPLAY_INSTANCE_ID];
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-dev-replay-seed-" }),
          ServerSettingsService.layerTest({
            providerInstances: {
              [DEV_REPLAY_INSTANCE_ID]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "My replay",
                enabled: false,
                config: { source: "local", commandPath: "/old/node" },
              },
            },
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );

  effectIt.effect("leaves settings alone outside dev", () =>
    seed(undefined).pipe(
      Effect.map((instance) =>
        expect(instance?.config).toEqual({ source: "local", commandPath: "/old/node" }),
      ),
    ),
  );

  effectIt.effect("points a dev server at the replay agent and keeps user edits", () =>
    seed(new URL("http://localhost:5733")).pipe(
      Effect.map((instance) => {
        expect(instance?.displayName).toBe("My replay");
        expect(instance?.enabled).toBe(false);
        expect(instance?.config).toMatchObject({
          source: "local",
          commandArgs: [expect.stringMatching(/scripts[/\\]dev-replay-agent\.ts$/)],
        });
      }),
    ),
  );
});

describe("seedLocalGlmInstance", () => {
  const createExecutable = Effect.fnUntraced(function* (filePath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, "#!/bin/sh\nexit 0\n");
    yield* fileSystem.chmod(filePath, 0o755);
  });

  const runSeed = <E = never>(options: {
    readonly initialProviderInstances?: ServerSettings["providerInstances"];
    readonly setup?: (
      root: string,
    ) => Effect.Effect<
      { readonly env: NodeJS.ProcessEnv; readonly homeDir: string },
      E,
      FileSystem.FileSystem | Path.Path
    >;
  }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-seed-" }),
      );
      const { env, homeDir } = options.setup
        ? yield* options.setup(root)
        : { env: { PATH: "" } as NodeJS.ProcessEnv, homeDir: path.join(root, "home") };

      const result = yield* seedLocalGlmInstance().pipe(
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.WorkingDirectory, root),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      const settings = yield* (yield* ServerSettingsService).getSettings;
      return { result, providerInstances: settings.providerInstances, root };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSettingsService.layerTest({
          providerInstances: options.initialProviderInstances ?? {},
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );

  effectIt.effect("returns updated: false when no local GLM executable exists", () =>
    runSeed({}).pipe(
      Effect.map(({ result, providerInstances }) => {
        expect(result).toEqual({ updated: false, commandPath: null });
        expect(providerInstances[GLM_ACP_INSTANCE_ID]).toBeUndefined();
      }),
    ),
  );

  effectIt.effect("creates glm-acp when absent", () =>
    runSeed({
      setup: (root) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const homeDir = path.join(root, "home");
          const binaryPath = path.join(
            homeDir,
            ".local",
            "share",
            GLM_ACP_BINARY_NAME,
            "39ecd3f",
            GLM_ACP_BINARY_NAME,
          );
          yield* createExecutable(binaryPath);
          return { env: { PATH: "" }, homeDir };
        }),
    }).pipe(
      Effect.map(({ result, providerInstances, root }) => {
        const expectedPath = `${root}/home/.local/share/${GLM_ACP_BINARY_NAME}/39ecd3f/${GLM_ACP_BINARY_NAME}`;
        expect(result).toEqual({ updated: true, commandPath: expectedPath });
        expect(providerInstances[GLM_ACP_INSTANCE_ID]).toEqual({
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "GLM",
          enabled: true,
          config: { source: "local", commandPath: expectedPath },
        });
      }),
    ),
  );

  effectIt.effect(
    "self-heals bare glm-acp-agent while preserving enabled: false, displayName, commandArgs, and environment",
    () =>
      runSeed({
        initialProviderInstances: {
          [GLM_ACP_INSTANCE_ID]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "My GLM",
            enabled: false,
            environment: [{ name: "ZHIPU_API_KEY", value: "secret-key", sensitive: true }],
            config: {
              source: "local",
              commandPath: GLM_ACP_BINARY_NAME,
              commandArgs: ["--stdio"],
            },
          },
        },
        setup: (root) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const homeDir = path.join(root, "home");
            const binaryPath = path.join(
              homeDir,
              ".local",
              "share",
              GLM_ACP_BINARY_NAME,
              "39ecd3f",
              GLM_ACP_BINARY_NAME,
            );
            yield* createExecutable(binaryPath);
            return { env: { PATH: "" }, homeDir };
          }),
      }).pipe(
        Effect.map(({ result, providerInstances, root }) => {
          const expectedPath = `${root}/home/.local/share/${GLM_ACP_BINARY_NAME}/39ecd3f/${GLM_ACP_BINARY_NAME}`;
          expect(result).toEqual({ updated: true, commandPath: expectedPath });
          expect(providerInstances[GLM_ACP_INSTANCE_ID]).toEqual({
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "My GLM",
            enabled: false,
            environment: [{ name: "ZHIPU_API_KEY", value: "secret-key", sensitive: true }],
            config: {
              source: "local",
              commandPath: expectedPath,
              commandArgs: ["--stdio"],
            },
          });
        }),
      ),
  );

  effectIt.effect(
    "self-heals a deleted old commit-hash path without flipping enabled: false or dropping environment",
    () => {
      const customGlmId = ProviderInstanceId.make("acpRegistry_glm_work");
      return runSeed({
        initialProviderInstances: {
          [customGlmId]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "GLM Work",
            enabled: false,
            environment: [
              { name: "GLM_ENDPOINT", value: "https://example.test", sensitive: false },
            ],
            config: {
              source: "local",
              commandPath: "/nonexistent/glm-acp-agent/old0000/glm-acp-agent",
              commandArgs: ["--verbose"],
            },
          },
        },
        setup: (root) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const homeDir = path.join(root, "home");
            const binaryPath = path.join(
              homeDir,
              ".local",
              "share",
              GLM_ACP_BINARY_NAME,
              "new9999",
              GLM_ACP_BINARY_NAME,
            );
            yield* createExecutable(binaryPath);
            return { env: { PATH: "" }, homeDir };
          }),
      }).pipe(
        Effect.map(({ result, providerInstances, root }) => {
          const expectedPath = `${root}/home/.local/share/${GLM_ACP_BINARY_NAME}/new9999/${GLM_ACP_BINARY_NAME}`;
          expect(result).toEqual({ updated: true, commandPath: expectedPath });
          expect(providerInstances[GLM_ACP_INSTANCE_ID]).toBeUndefined();
          expect(providerInstances[customGlmId]).toEqual({
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "GLM Work",
            enabled: false,
            environment: [
              { name: "GLM_ENDPOINT", value: "https://example.test", sensitive: false },
            ],
            config: {
              source: "local",
              commandPath: expectedPath,
              commandArgs: ["--verbose"],
            },
          });
        }),
      );
    },
  );

  effectIt.effect("leaves a valid custom commandPath on disk untouched", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-custom-" }),
      );
      const homeDir = path.join(root, "home");
      const customBin = path.join(root, "custom", "my-glm-agent");
      const discoveredBin = path.join(
        homeDir,
        ".local",
        "share",
        GLM_ACP_BINARY_NAME,
        "39ecd3f",
        GLM_ACP_BINARY_NAME,
      );
      yield* createExecutable(customBin);
      yield* createExecutable(discoveredBin);

      const settingsLayer = ServerSettingsService.layerTest({
        providerInstances: {
          [GLM_ACP_INSTANCE_ID]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "Custom GLM",
            enabled: true,
            config: {
              source: "local",
              commandPath: customBin,
            },
          },
        },
      });

      const outcome = yield* Effect.gen(function* () {
        const result = yield* seedLocalGlmInstance().pipe(
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.WorkingDirectory, root),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        const settings = yield* (yield* ServerSettingsService).getSettings;
        return { result, instance: settings.providerInstances[GLM_ACP_INSTANCE_ID] };
      }).pipe(Effect.provide(settingsLayer));

      expect(outcome.result).toEqual({ updated: false, commandPath: discoveredBin });
      expect(outcome.instance).toEqual({
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Custom GLM",
        enabled: true,
        config: {
          source: "local",
          commandPath: customBin,
        },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "self-heals missing/empty commandPath while preserving enabled: false and is idempotent on repeat",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-empty-" }),
        );
        const homeDir = path.join(root, "home");
        const discoveredBin = path.join(
          homeDir,
          ".local",
          "share",
          GLM_ACP_BINARY_NAME,
          "39ecd3f",
          GLM_ACP_BINARY_NAME,
        );
        yield* createExecutable(discoveredBin);

        const settingsLayer = ServerSettingsService.layerTest({
          providerInstances: {
            [GLM_ACP_INSTANCE_ID]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "GLM",
              enabled: false,
              environment: [{ name: "ZHIPU_API_KEY", value: "sk-123", sensitive: true }],
              config: {
                source: "local",
                commandPath: "   ",
              },
            },
          },
        });

        const outcome = yield* Effect.gen(function* () {
          const seedOnce = seedLocalGlmInstance().pipe(
            Effect.provideService(HostProcess.Environment, { PATH: "" }),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.WorkingDirectory, root),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          const first = yield* seedOnce;
          const second = yield* seedOnce;
          const settings = yield* (yield* ServerSettingsService).getSettings;
          return { first, second, instance: settings.providerInstances[GLM_ACP_INSTANCE_ID] };
        }).pipe(Effect.provide(settingsLayer));

        expect(outcome.first).toEqual({ updated: true, commandPath: discoveredBin });
        expect(outcome.second).toEqual({ updated: false, commandPath: discoveredBin });
        expect(outcome.instance).toEqual({
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "GLM",
          enabled: false,
          environment: [{ name: "ZHIPU_API_KEY", value: "sk-123", sensitive: true }],
          config: {
            source: "local",
            commandPath: discoveredBin,
          },
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "preserves an existing GLM ACP instance whose config.source is registry without rewriting it to local",
    () =>
      runSeed({
        initialProviderInstances: {
          [GLM_ACP_INSTANCE_ID]: {
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "GLM Registry",
            enabled: true,
            config: {
              source: "registry",
              agentId: "glm",
            },
          },
        },
        setup: (root) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const homeDir = path.join(root, "home");
            const binaryPath = path.join(
              homeDir,
              ".local",
              "share",
              GLM_ACP_BINARY_NAME,
              "39ecd3f",
              GLM_ACP_BINARY_NAME,
            );
            yield* createExecutable(binaryPath);
            return { env: { PATH: "" }, homeDir };
          }),
      }).pipe(
        Effect.map(({ result, providerInstances, root }) => {
          const expectedPath = `${root}/home/.local/share/${GLM_ACP_BINARY_NAME}/39ecd3f/${GLM_ACP_BINARY_NAME}`;
          expect(result).toEqual({ updated: false, commandPath: expectedPath });
          expect(providerInstances[GLM_ACP_INSTANCE_ID]).toEqual({
            driver: ProviderDriverKind.make("acpRegistry"),
            displayName: "GLM Registry",
            enabled: true,
            config: {
              source: "registry",
              agentId: "glm",
            },
          });
        }),
      ),
  );
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect(
    "compares a change queued during startup with the settings the registry started from",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const started = yield* settings.getSettings;
        const saved = yield* settings.updateSettings({ secretProviders: provider("Personal") });
        const { reloads, change } = yield* watch(started);

        yield* change(saved);

        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});

describe("providerHostLayer", () => {
  const layerHostDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "provider-host-hydration-test",
  }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(ServerSettingsService.layerTest()),
  );

  effectIt.effect(
    "gives drivers trackAgent when a host without PortDiscovery was built first",
    () =>
      Effect.gen(function* () {
        const seen = new Map<string, ProviderHost.ProviderHost["Service"]>();
        const capture = (label: string) =>
          Layer.effectDiscard(
            Effect.map(ProviderHost.ProviderHost, (host) => {
              seen.set(label, host);
            }),
          );
        // Like server.ts: the ACP registry builds ProviderHostLive.layer before PortDiscovery exists.
        const early = capture("early").pipe(
          Layer.provide(ProviderHostLive.layer),
          Layer.provide(layerHostDeps),
        );
        const hydrated = capture("hydrated").pipe(
          Layer.provide(providerHostLayer),
          Layer.provide(
            Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
          ),
          Layer.provide(layerHostDeps),
        );
        // Build in order on one memo map, so a reused early host would fail the hydrated check.
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        yield* Layer.buildWithMemoMap(early, memoMap, scope);
        yield* Layer.buildWithMemoMap(hydrated, memoMap, scope);
        expect(seen.size).toBe(2);
        expect(seen.get("early")?.trackAgent).toBeUndefined();
        expect(seen.get("hydrated")?.trackAgent).toBeTypeOf("function");
      }),
  );
});

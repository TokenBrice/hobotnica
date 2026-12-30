import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfigMap,
  type ServerSettings,
  type ServerSettingsError,
} from "@hobotnica/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { assert, describe, expect, it } from "vite-plus/test";
import { AcpRegistrySettings } from "@hobotnica/provider-acp-registry/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ServerSecretStore from "../security/ServerSecretStore.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GLM_ACP_BINARY_NAME, GLM_ACP_INSTANCE_ID } from "./GlmAcpDiscovery.ts";
import {
  DEV_REPLAY_INSTANCE_ID,
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
  migrateRegistryCommandInstances,
  seedDevReplayInstance,
  seedLocalGlmInstance,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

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
          configTest("t3-dev-replay-seed-"),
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
      const customBin = path.join(root, "custom", GLM_ACP_BINARY_NAME);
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
              agentId: "glm-acp-agent",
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
              agentId: "glm-acp-agent",
            },
          });
        }),
      ),
  );
});

describe("seedLocalGlmInstance ownership", () => {
  const createExecutable = Effect.fnUntraced(function* (filePath: string, mode = 0o755) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, "#!/bin/sh\nexit 0\n");
    yield* fileSystem.chmod(filePath, mode);
  });

  /** A GLM install under a temp home, a settings store, and a state dir for the seed marker. */
  /** Runs `write` right after the first settings read, as a concurrent edit would. */
  const settingsWithConcurrentWrite = (
    initialProviderInstances: ServerSettings["providerInstances"],
    write?: (
      service: ServerSettingsService["Service"],
    ) => Effect.Effect<unknown, ServerSettingsError>,
  ) => {
    const base = ServerSettingsService.layerTest({ providerInstances: initialProviderInstances });
    if (write === undefined) return base;
    return Layer.effect(
      ServerSettingsService,
      Effect.gen(function* () {
        const service = yield* ServerSettingsService;
        let reads = 0;
        return {
          ...service,
          getSettings: service.getSettings.pipe(
            Effect.tap(() => (reads++ === 0 ? write(service).pipe(Effect.orDie) : Effect.void)),
          ),
        };
      }),
    ).pipe(Layer.provide(base));
  };

  const withGlmHome = <A, E>(
    initialProviderInstances: ServerSettings["providerInstances"],
    body: (input: {
      readonly root: string;
      readonly homeDir: string;
      readonly binaryPath: string;
      readonly seed: Effect.Effect<
        { readonly updated: boolean; readonly commandPath: string | null },
        never,
        ServerSettingsService | ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
      >;
      readonly instances: Effect.Effect<
        ServerSettings["providerInstances"],
        never,
        ServerSettingsService
      >;
      readonly remove: (
        id: ProviderInstanceId,
      ) => Effect.Effect<void, never, ServerSettingsService>;
    }) => Effect.Effect<
      A,
      E,
      ServerSettingsService | ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
    >,
    concurrentWrite?: (
      service: ServerSettingsService["Service"],
    ) => Effect.Effect<unknown, ServerSettingsError>,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-owner-" }),
      );
      const homeDir = path.join(root, "home");
      const binaryPath = path.join(
        homeDir,
        ".local",
        "share",
        GLM_ACP_BINARY_NAME,
        "39ecd3f",
        GLM_ACP_BINARY_NAME,
      );
      const seed = seedLocalGlmInstance().pipe(
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, homeDir),
        Effect.provideService(HostProcess.WorkingDirectory, root),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.orDie,
      );
      const instances = ServerSettingsService.pipe(
        Effect.flatMap((service) => service.getSettings),
        Effect.map((settings) => settings.providerInstances),
        Effect.orDie,
      );
      const remove = (id: ProviderInstanceId) =>
        ServerSettingsService.pipe(
          Effect.flatMap((service) =>
            service.updateProviderInstance({ operation: "remove", instanceId: id }),
          ),
          Effect.asVoid,
          Effect.orDie,
        );
      return yield* body({ root, homeDir, binaryPath, seed, instances, remove });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          settingsWithConcurrentWrite(initialProviderInstances, concurrentWrite),
          configTest("t3-glm-owner-state-"),
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    );

  effectIt.effect("never takes over a glm-acp id another provider owns", () =>
    withGlmHome(
      {
        [GLM_ACP_INSTANCE_ID]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "GLM via Codex",
        },
        [ProviderInstanceId.make("opencode-glm")]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "OpenCode (GLM)",
          config: { source: "local", commandPath: "/usr/bin/opencode" },
        },
      },
      ({ binaryPath, seed, instances }) =>
        Effect.gen(function* () {
          yield* createExecutable(binaryPath);
          expect(yield* seed).toEqual({ updated: false, commandPath: null });
          const after = yield* instances;
          expect(after[GLM_ACP_INSTANCE_ID]).toEqual({
            driver: ProviderDriverKind.make("codex"),
            displayName: "GLM via Codex",
          });
          expect(after[ProviderInstanceId.make("opencode-glm")]?.config).toEqual({
            source: "local",
            commandPath: "/usr/bin/opencode",
          });
        }),
    ),
  );

  effectIt.effect("leaves a glm-acp row that runs another executable alone", () =>
    Effect.gen(function* () {
      for (const opencodeExists of [true, false]) {
        yield* withGlmHome({}, ({ root, binaryPath, seed, instances }) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const settings = yield* ServerSettingsService;
            yield* createExecutable(binaryPath);
            const opencode = path.join(root, "usr", "bin", "opencode");
            if (opencodeExists) yield* createExecutable(opencode);
            const instance = {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "GLM",
              environment: [
                { name: "OPENCODE_CONFIG", value: "/etc/opencode.json", sensitive: false },
              ],
              config: { source: "local", commandPath: opencode, commandArgs: ["acp"] },
            };
            yield* settings
              .updateProviderInstance({
                operation: "upsert",
                instanceId: GLM_ACP_INSTANCE_ID,
                instance,
              })
              .pipe(Effect.orDie);
            expect(yield* seed).toEqual({ updated: false, commandPath: null });
            expect((yield* instances)[GLM_ACP_INSTANCE_ID]).toEqual(instance);
          }),
        );
      }
    }),
  );

  effectIt.effect("records an upgraded GLM row even while its binary is missing", () =>
    withGlmHome(
      {
        [GLM_ACP_INSTANCE_ID]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "GLM",
          config: { source: "local", commandPath: GLM_ACP_BINARY_NAME },
        },
      },
      ({ binaryPath, seed, instances, remove }) =>
        Effect.gen(function* () {
          expect(yield* seed).toEqual({ updated: false, commandPath: null });
          yield* remove(GLM_ACP_INSTANCE_ID);
          yield* createExecutable(binaryPath);
          expect(yield* seed).toEqual({ updated: false, commandPath: null });
          expect((yield* instances)[GLM_ACP_INSTANCE_ID]).toBeUndefined();
        }),
    ),
  );

  effectIt.effect("treats a dangling marker symlink as recorded and never writes through it", () =>
    Effect.gen(function* () {
      for (const upgraded of [false, true]) {
        const initial: ServerSettings["providerInstances"] = upgraded
          ? {
              [ProviderInstanceId.make("glm-work")]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "GLM",
                config: { source: "local", commandPath: GLM_ACP_BINARY_NAME },
              },
            }
          : {};
        yield* withGlmHome(initial, ({ root, binaryPath, seed, instances }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { stateDir } = yield* ServerConfig.ServerConfig;
            yield* createExecutable(binaryPath);
            const outside = path.join(root, "outside", "target.json");
            yield* fileSystem.makeDirectory(path.dirname(outside), { recursive: true });
            yield* fileSystem.makeDirectory(stateDir, { recursive: true });
            yield* fileSystem.symlink(outside, path.join(stateDir, "glm-acp-seeded.json"));

            const result = yield* seed;
            expect(yield* fileSystem.exists(outside)).toBe(false);
            if (upgraded) {
              expect(result).toEqual({ updated: true, commandPath: binaryPath });
            } else {
              expect(result).toEqual({ updated: false, commandPath: null });
              expect((yield* instances)[GLM_ACP_INSTANCE_ID]).toBeUndefined();
            }
          }),
        );
      }
    }),
  );

  const opencodeRow = {
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName: "OpenCode",
    config: { source: "local", commandPath: "/usr/bin/opencode" },
  };

  effectIt.effect("never overwrites a glm-acp row created while seeding", () =>
    withGlmHome(
      {},
      ({ binaryPath, seed, instances }) =>
        Effect.gen(function* () {
          yield* createExecutable(binaryPath);
          expect(yield* seed).toEqual({ updated: false, commandPath: null });
          expect((yield* instances)[GLM_ACP_INSTANCE_ID]).toEqual(opencodeRow);
        }),
      (service) =>
        service.updateProviderInstance({
          operation: "upsert",
          instanceId: GLM_ACP_INSTANCE_ID,
          instance: opencodeRow,
        }),
    ),
  );

  effectIt.effect("skips a path repair when the row changed during validation", () =>
    Effect.gen(function* () {
      const workId = ProviderInstanceId.make("glm-work");
      const stale = {
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "GLM",
        config: { source: "local", commandPath: "/opt/missing/glm-acp-agent" },
      };
      const edited = {
        ...stale,
        config: { source: "local", commandPath: "/opt/new/glm-acp-agent" },
      };
      for (const write of [
        (service: ServerSettingsService["Service"]) =>
          service.updateProviderInstance({
            operation: "upsert",
            instanceId: workId,
            instance: edited,
          }),
        (service: ServerSettingsService["Service"]) =>
          service.updateProviderInstance({ operation: "remove", instanceId: workId }),
      ]) {
        yield* withGlmHome(
          { [workId]: stale },
          ({ binaryPath, seed, instances }) =>
            Effect.gen(function* () {
              yield* createExecutable(binaryPath);
              expect(yield* seed).toEqual({ updated: false, commandPath: binaryPath });
              const after = (yield* instances)[workId];
              expect(after === undefined || after.config).toEqual(
                after === undefined ? true : edited.config,
              );
            }),
          write,
        );
      }
    }),
  );

  effectIt.effect("seeds glm-acp once and does not bring it back after a delete", () =>
    withGlmHome({}, ({ binaryPath, seed, instances, remove }) =>
      Effect.gen(function* () {
        // No binary yet: nothing seeded and nothing recorded, so a later install still seeds.
        expect(yield* seed).toEqual({ updated: false, commandPath: null });
        yield* createExecutable(binaryPath);
        expect(yield* seed).toEqual({ updated: true, commandPath: binaryPath });
        yield* remove(GLM_ACP_INSTANCE_ID);
        expect(yield* seed).toEqual({ updated: false, commandPath: null });
        expect((yield* instances)[GLM_ACP_INSTANCE_ID]).toBeUndefined();
      }),
    ),
  );

  effectIt.effect("records an upgraded install's existing GLM so deleting it sticks", () =>
    withGlmHome(
      {
        [GLM_ACP_INSTANCE_ID]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "GLM",
          enabled: false,
          config: { source: "local", commandPath: GLM_ACP_BINARY_NAME },
        },
      },
      ({ binaryPath, seed, instances, remove }) =>
        Effect.gen(function* () {
          yield* createExecutable(binaryPath);
          expect(yield* seed).toEqual({ updated: true, commandPath: binaryPath });
          expect((yield* instances)[GLM_ACP_INSTANCE_ID]?.enabled).toBe(false);
          yield* remove(GLM_ACP_INSTANCE_ID);
          expect(yield* seed).toEqual({ updated: false, commandPath: null });
          expect((yield* instances)[GLM_ACP_INSTANCE_ID]).toBeUndefined();
        }),
    ),
  );

  effectIt.effect("repairs a commandPath that lost its execute bit or resolves into ~/.t3", () =>
    withGlmHome({}, ({ root, homeDir, binaryPath, seed, instances }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const settings = yield* ServerSettingsService;
        yield* createExecutable(binaryPath);
        const plainFile = path.join(root, "stale", GLM_ACP_BINARY_NAME);
        yield* createExecutable(plainFile, 0o644);
        // A launcher outside `~/.t3` whose target lives inside it (a temp home, never the real one).
        const stockTarget = path.join(homeDir, ".t3", "bin", GLM_ACP_BINARY_NAME);
        yield* createExecutable(stockTarget);
        const launcher = path.join(root, "launchers", GLM_ACP_BINARY_NAME);
        yield* fileSystem.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fileSystem.symlink(stockTarget, launcher);

        const plainId = ProviderInstanceId.make("glm-plain");
        const linkedId = ProviderInstanceId.make("glm-linked");
        for (const [instanceId, commandPath] of [
          [plainId, plainFile],
          [linkedId, launcher],
        ] as const) {
          yield* settings
            .updateProviderInstance({
              operation: "upsert",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "GLM",
                config: { source: "local", commandPath },
              },
            })
            .pipe(Effect.orDie);
        }
        expect(yield* seed).toEqual({ updated: true, commandPath: binaryPath });
        const after = yield* instances;
        expect(after[plainId]?.config).toEqual({ source: "local", commandPath: binaryPath });
        expect(after[linkedId]?.config).toEqual({ source: "local", commandPath: binaryPath });
      }),
    ),
  );
});

const decodeAcpRegistryConfig = Schema.decodeUnknownSync(AcpRegistrySettings);

describe("v0.3.3 GLM upgrade", () => {
  const layerWithSecrets = ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
    Layer.provideMerge(Layer.fresh(configTest("t3-glm-upgrade-"))),
    Layer.provideMerge(layerNodePlatform),
  );

  effectIt.effect(
    "secures a disabled glm-acp's legacy key and repairs its path without enabling it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const service = yield* ServerSettingsService;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const root = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-glm-upgrade-home-" }),
        );
        const homeDir = path.join(root, "home");
        const binaryPath = path.join(
          homeDir,
          ".local",
          "share",
          GLM_ACP_BINARY_NAME,
          "39ecd3f",
          GLM_ACP_BINARY_NAME,
        );
        yield* fileSystem.makeDirectory(path.dirname(binaryPath), { recursive: true });
        yield* fileSystem.writeFileString(binaryPath, "#!/bin/sh\nexit 0\n");
        yield* fileSystem.chmod(binaryPath, 0o755);

        // A v0.3.3 settings.json: plaintext legacy key, no delegated-session cap.
        const key = "0123456789abcdef.LegacyKey4321";
        yield* fileSystem.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [GLM_ACP_INSTANCE_ID]: {
                driver: "acpRegistry",
                displayName: "GLM",
                enabled: false,
                environment: [{ name: "ZAI_API_KEY", value: key, sensitive: false }],
                config: { source: "local", commandPath: GLM_ACP_BINARY_NAME },
              },
            },
          }),
        );
        yield* service.getSettings;
        assert.notInclude(yield* fileSystem.readFileString(config.settingsPath), key);
        const secretName = `provider-env-${Buffer.from(GLM_ACP_INSTANCE_ID).toString("base64url")}-${Buffer.from("ZAI_API_KEY").toString("base64url")}`;
        assert.deepEqual(
          Option.map(yield* store.get(secretName), (bytes) => new TextDecoder().decode(bytes)),
          Option.some(key),
        );

        const seeded = yield* seedLocalGlmInstance().pipe(
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.WorkingDirectory, root),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        assert.deepEqual(seeded, { updated: true, commandPath: binaryPath });
        const upgraded = (yield* service.getSettings).providerInstances[GLM_ACP_INSTANCE_ID];
        assert.equal(upgraded?.enabled, false);
        assert.deepEqual(upgraded?.config, { source: "local", commandPath: binaryPath });
        assert.deepInclude(upgraded?.environment?.[0], { name: "ZAI_API_KEY", value: key });
        assert.notInclude(yield* fileSystem.readFileString(config.settingsPath), key);
        // The adapter decodes the old config with no cap, so GLM's default of 3 applies.
        const decoded = decodeAcpRegistryConfig(upgraded?.config);
        assert.isUndefined(decoded.maxConcurrentDelegatedSessions);
      }).pipe(Effect.scoped, Effect.provide(layerWithSecrets)),
  );
});

describe("migrateRegistryCommandInstances", () => {
  const layerPersistedSettings = ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(Layer.fresh(SqliteTestkit.layerMemory)),
    Layer.provideMerge(Layer.fresh(configTest("t3-registry-migration-"))),
    Layer.provideMerge(layerNodePlatform),
  );

  effectIt.effect(
    "saves registry rows with an executable as local, from a settings.json with retired keys",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const service = yield* ServerSettingsService;
        const withCommand = ProviderInstanceId.make("devin-local");
        const bare = ProviderInstanceId.make("devin-registry");
        const otherDriver = ProviderInstanceId.make("codex-odd");
        const bareConfig = { source: "registry", agentId: "devin", commandPath: "  " };
        const otherConfig = { source: "registry", commandPath: "/opt/bin/codex" };
        yield* fileSystem.writeFileString(
          config.settingsPath,
          JSON.stringify({
            enableProviderUpdateChecks: false,
            defaultAutoPull: true,
            providerInstances: {
              [withCommand]: {
                driver: "acpRegistry",
                displayName: "Devin",
                enabled: false,
                config: {
                  source: "registry",
                  agentId: "devin",
                  commandPath: "/opt/bin/devin",
                  commandArgs: ["acp"],
                },
              },
              [bare]: { driver: "acpRegistry", config: bareConfig },
              [otherDriver]: { driver: "codex", config: otherConfig },
            },
          }),
        );

        yield* migrateRegistryCommandInstances();
        const settings = yield* service.getSettings;
        assert.isTrue(settings.defaultAutoPull);
        assert.notProperty(settings, "enableProviderUpdateChecks");
        assert.deepEqual(settings.providerInstances[withCommand], {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Devin",
          enabled: false,
          config: {
            source: "local",
            agentId: "devin",
            commandPath: "/opt/bin/devin",
            commandArgs: ["acp"],
          },
        });
        assert.deepEqual(settings.providerInstances[bare]?.config, bareConfig);
        assert.deepEqual(settings.providerInstances[otherDriver]?.config, otherConfig);

        const saved = yield* fileSystem.readFileString(config.settingsPath);
        assert.include(saved, '"local"');
        yield* migrateRegistryCommandInstances();
        assert.equal(yield* fileSystem.readFileString(config.settingsPath), saved);
      }).pipe(Effect.scoped, Effect.provide(layerPersistedSettings)),
  );
});

describe("layerSettingsWatcher", () => {
  effectIt.effect("reconciles each settings change from the settings it reads then", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<ProviderInstanceConfigMap>();
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: (configMap) => Queue.offer(reconciled, configMap),
        rebuild: () => Effect.void,
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes)).pipe(Layer.provide(mutator)),
      );
      const stale = yield* settings.getSettings;
      const saved = yield* settings.updateSettings({
        providerInstances: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
      });

      yield* Queue.offer(changes, stale);

      expect(yield* Queue.take(reconciled)).toEqual(deriveProviderInstanceConfigMap(saved));
    }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});

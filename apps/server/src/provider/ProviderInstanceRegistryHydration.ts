import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ServerSettings,
} from "@hobotnica/contracts";

import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as Settings from "../serverSettings.ts";
import { BUILT_IN_DRIVERS, type BuiltInDriversEnv } from "./builtInDrivers.ts";
import {
  discoverLocalGlmAcpExecutable,
  GLM_ACP_BINARY_NAME,
  GLM_ACP_INSTANCE_ID,
  isGlmAcpRepairCandidate,
  validateGlmExecutableCandidate,
} from "./GlmAcpDiscovery.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as AcpRegistrySupport from "@hobotnica/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import type * as ProviderHost from "@hobotnica/provider-core/server/ProviderHost";
import type * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";

type ProviderInstanceRegistryHydrationEnv =
  | Exclude<
      BuiltInDriversEnv,
      | ProviderOrchestrationAdapterInfrastructure.ProviderOrchestrationAdapterInfrastructure
      | AcpRegistrySupport.AcpRegistryCatalog
      | ProviderHost.ProviderHost
    >
  | Settings.ServerSettingsService
  | BackgroundPolicy.BackgroundPolicy
  | ServerConfig.ServerConfig
  | Path.Path
  | FileSystem.FileSystem
  // Adapter ids read which subagent threads predate short ids.
  | SqlClient.SqlClient;

export const deriveProviderInstanceConfigMap = (
  settings: ServerSettings,
): ProviderInstanceConfigMap => {
  const merged: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };

  for (const driver of BUILT_IN_DRIVERS) {
    if (driver.metadata.hasDefaultInstance === false) continue;
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (instanceId in merged) continue;
    merged[instanceId] = { driver: driver.driverKind };
  }

  // Probe project-enabled instances even if disabled machine-wide; project threads can still route to them.
  for (const overrides of Object.values(settings.projectSettingsOverrides)) {
    for (const [rawInstanceId, projectOverride] of Object.entries(
      overrides?.providerInstances ?? {},
    )) {
      if (projectOverride.enabled !== true) continue;
      const instanceId = rawInstanceId as ProviderInstanceId;
      const existing = merged[instanceId];
      if (existing === undefined || resolveProviderInstanceEnabled(existing)) continue;
      merged[instanceId] = {
        ...existing,
        enabled: true,
        ...(providerInstanceConfigEnabledFlag(existing.config) === false
          ? { config: { ...(existing.config as Record<string, unknown>), enabled: true } }
          : {}),
      };
    }
  }

  return merged as ProviderInstanceConfigMap;
};

export const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");

/**
 * Dev servers run from source keep a free ACP agent that replays recorded turns, so UI checks
 * need no paid model. Bundled servers, such as desktop dev, have no agent script and skip it.
 */
export const seedDevReplayInstance = Effect.fn(
  "ProviderInstanceRegistryHydration.seedDevReplayInstance",
)(function* () {
  const config = yield* ServerConfig.ServerConfig;
  if (config.devUrl === undefined) return;
  const path = yield* Path.Path;
  const agentPath = yield* path.fromFileUrl(
    new URL("../../scripts/dev-replay-agent.ts", import.meta.url),
  );
  if (!(yield* (yield* FileSystem.FileSystem).exists(agentPath))) return;
  const commandPath = yield* HostProcess.ExecutablePath;
  const serverSettings = yield* Settings.ServerSettingsService;
  const existing = (yield* serverSettings.getSettings).providerInstances[DEV_REPLAY_INSTANCE_ID];
  const existingConfig = existing?.config as Record<string, unknown> | undefined;
  // Rewritten only when stale: the node and checkout paths can move.
  if (
    existingConfig?.commandPath === commandPath &&
    (existingConfig.commandArgs as ReadonlyArray<unknown> | undefined)?.[0] === agentPath
  ) {
    return;
  }
  // Keeps user edits, such as turning the provider off.
  const instance: ProviderInstanceConfig = {
    displayName: "Replay (dev)",
    ...existing,
    driver: ProviderDriverKind.make("acpRegistry"),
    config: { ...existingConfig, source: "local", commandPath, commandArgs: [agentPath] },
  };
  yield* serverSettings.updateProviderInstance({
    operation: "upsert",
    instanceId: DEV_REPLAY_INSTANCE_ID,
    instance,
  });
});

const isBareGlmCommandPath = (commandPath: string, platform: NodeJS.Platform): boolean =>
  commandPath === GLM_ACP_BINARY_NAME ||
  (platform === "win32" && commandPath.toLowerCase() === `${GLM_ACP_BINARY_NAME}.exe`);

/** Records that `glm-acp` was offered once, so a user who deletes it is not given it back. */
const GLM_ACP_SEEDED_MARKER = "glm-acp-seeded.json";

const configRecord = (instance: ProviderInstanceConfig): Record<string, unknown> | undefined =>
  instance.config !== null && typeof instance.config === "object" && !Array.isArray(instance.config)
    ? (instance.config as Record<string, unknown>)
    : undefined;

const configCommandPath = (config: Record<string, unknown> | undefined): string =>
  typeof config?.commandPath === "string" ? config.commandPath.trim() : "";

export const seedLocalGlmInstance = Effect.fn(
  "ProviderInstanceRegistryHydration.seedLocalGlmInstance",
)(function* () {
  const notSeeded = { updated: false, commandPath: null as string | null };
  const serverSettings = yield* Settings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const markerPath = Option.map(config, ({ stateDir }) =>
    path.join(stateDir, GLM_ACP_SEEDED_MARKER),
  );
  // Any entry counts, a dangling symlink included, so nothing ever follows one.
  const hasMarker = Option.match(markerPath, {
    onNone: () => Effect.succeed(false),
    onSome: (filePath) =>
      fileSystem.readLink(filePath).pipe(
        Effect.as(true),
        Effect.catch(() => fileSystem.exists(filePath)),
        Effect.orElseSucceed(() => false),
      ),
  });
  const recordSeeded = Option.match(markerPath, {
    onNone: () => Effect.void,
    onSome: (filePath) =>
      assertNotStockT3Home(filePath).pipe(
        Effect.andThen(fileSystem.makeDirectory(path.dirname(filePath), { recursive: true })),
        // O_CREAT | O_EXCL never follows a symlink at the marker path, dangling or not.
        Effect.andThen(
          fileSystem.writeFileString(
            filePath,
            JSON.stringify({ instanceId: GLM_ACP_INSTANCE_ID }),
            { flag: "wx" },
          ),
        ),
        Effect.catchIf(
          (error) => error._tag === "PlatformError" && error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
        Effect.tapError(() => Effect.logWarning("Could not record the GLM ACP seed marker.")),
        Effect.ignore,
      ),
  });

  const settings = yield* serverSettings.getSettings;
  const existingGlmEntries = Object.entries(settings.providerInstances).filter(
    ([instanceId, instance]) => isGlmAcpRepairCandidate(instanceId, instance),
  );
  // Upgraded installs already have GLM, even while its binary is missing; deleting it later
  // must not bring it back. Without either, no marker, so installing it later still seeds.
  if (existingGlmEntries.length > 0) yield* recordSeeded;

  const discoveredPath = yield* discoverLocalGlmAcpExecutable();
  if (discoveredPath === null) return notSeeded;

  if (existingGlmEntries.length === 0) {
    // Another provider the user named `glm-acp` keeps its id.
    if (Object.hasOwn(settings.providerInstances, GLM_ACP_INSTANCE_ID)) return notSeeded;
    if (yield* hasMarker) return notSeeded;
    const instance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "GLM",
      enabled: true,
      config: { source: "local", commandPath: discoveredPath },
    };
    // `create` refuses an id something else wrote meanwhile instead of overwriting it.
    const created = yield* serverSettings
      .updateProviderInstance({ operation: "create", instanceId: GLM_ACP_INSTANCE_ID, instance })
      .pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.operation === "create-provider-instance",
          () => Effect.succeed(false),
        ),
      );
    if (!created) return notSeeded;
    yield* recordSeeded;
    return { updated: true, commandPath: discoveredPath as string | null };
  }

  let updated = false;
  for (const [rawInstanceId, existing] of existingGlmEntries) {
    const instanceId = rawInstanceId as ProviderInstanceId;
    const existingConfig = configRecord(existing);
    if (existingConfig?.source !== undefined && existingConfig.source !== "local") {
      continue;
    }
    const rawCommandPath = configCommandPath(existingConfig);

    // Missing, non-executable, or `~/.t3`-backed paths are repaired like absent ones.
    const existingExecutableValid =
      path.isAbsolute(rawCommandPath) &&
      (yield* validateGlmExecutableCandidate(rawCommandPath, platform)) !== null;

    const shouldRewrite =
      rawCommandPath.length === 0 ||
      isBareGlmCommandPath(rawCommandPath, platform) ||
      (path.isAbsolute(rawCommandPath) && !existingExecutableValid);

    if (!shouldRewrite) continue;

    // Validation can race an edit or delete: repair only a row still on the inspected path,
    // and build it from the fresh read so a concurrent disable or rename survives.
    const current = (yield* serverSettings.getSettings).providerInstances[instanceId];
    const currentConfig = current === undefined ? undefined : configRecord(current);
    if (
      current?.driver !== existing.driver ||
      (currentConfig?.source !== undefined && currentConfig.source !== "local") ||
      configCommandPath(currentConfig) !== rawCommandPath
    ) {
      continue;
    }

    // Preserves user choices such as enabled: false, displayName, environment, and commandArgs.
    const instance: ProviderInstanceConfig = {
      ...current,
      config: { ...currentConfig, source: "local", commandPath: discoveredPath },
    };
    yield* serverSettings.updateProviderInstance({
      operation: "upsert",
      instanceId,
      instance,
    });
    updated = true;
  }

  return { updated, commandPath: discoveredPath as string | null };
});

/**
 * Registry rows that name an executable already run it as a local agent, so they are saved as
 * `local`. Rows without one keep `registry`, whose readiness check reports that downloads are off.
 */
export const migrateRegistryCommandInstances = Effect.fn(
  "ProviderInstanceRegistryHydration.migrateRegistryCommandInstances",
)(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const needsMigration = (instance: ProviderInstanceConfig | undefined) => {
    if (instance?.driver !== "acpRegistry") return false;
    const config = configRecord(instance);
    return config?.source === "registry" && configCommandPath(config).length > 0;
  };
  const { providerInstances } = yield* serverSettings.getSettings;
  for (const [rawInstanceId, saved] of Object.entries(providerInstances)) {
    if (!needsMigration(saved)) continue;
    const instanceId = rawInstanceId as ProviderInstanceId;
    // Build from a fresh read so a concurrent edit or delete survives.
    const current = (yield* serverSettings.getSettings).providerInstances[instanceId];
    if (current === undefined || !needsMigration(current)) continue;
    yield* serverSettings.updateProviderInstance({
      operation: "upsert",
      instanceId,
      instance: { ...current, config: { ...configRecord(current), source: "local" } },
    });
  }
});

export const layerSettingsWatcher = (settingsChanges: Stream.Stream<ServerSettings>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
      const serverSettings = yield* Settings.ServerSettingsService;
      yield* settingsChanges.pipe(
        Stream.runForEach(() =>
          // The subscription predates the seed read, so a queued change can be
          // older than the seed. A failed current read must leave the registry intact.
          serverSettings.getSettings.pipe(
            Effect.flatMap((current) =>
              mutator.reconcile(deriveProviderInstanceConfigMap(current)),
            ),
            Effect.catchCause((cause) =>
              Effect.logError("ProviderInstanceRegistry reconcile failed", cause),
            ),
          ),
        ),
        Effect.forkScoped,
      );
    }),
  );

export const layer: Layer.Layer<
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  ProviderInstanceRegistryHydrationEnv
> = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    yield* seedDevReplayInstance().pipe(
      Effect.catchCause((cause) => Effect.logWarning("Dev replay agent unavailable", cause)),
    );
    // Before GLM discovery, which repairs only `local` rows.
    yield* migrateRegistryCommandInstances().pipe(
      Effect.catchCause((cause) => Effect.logWarning("ACP Registry row migration failed", cause)),
    );
    yield* seedLocalGlmInstance().pipe(
      Effect.catchCause((cause) => Effect.logWarning("Local GLM ACP discovery failed", cause)),
    );
    // Subscribe before the seed read so saves during registry construction are queued.
    const settingsChanges = yield* serverSettings.subscribeChanges;
    const initialSettings: ServerSettings | undefined = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const initialConfigMap =
      initialSettings === undefined
        ? ({} as ProviderInstanceConfigMap)
        : deriveProviderInstanceConfigMap(initialSettings);

    const hostEnvironment = yield* HostProcess.Environment;
    const layerMutable = ProviderInstanceRegistry.layer({
      drivers: BUILT_IN_DRIVERS,
      configMap: initialConfigMap,
    }).pipe(
      Layer.provide(ProviderOrchestrationAdapterInfrastructure.layer),
      Layer.provide(AcpRegistrySupport.layerFromHost),
      Layer.provide(ProviderHostLive.layer),
      Layer.provide(Layer.succeed(HostProcess.Environment, hostEnvironment)),
    );

    return layerSettingsWatcher(settingsChanges).pipe(Layer.provideMerge(layerMutable));
  }),
) as Layer.Layer<
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  ProviderInstanceRegistryHydrationEnv
>;

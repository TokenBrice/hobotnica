import {
  DEFAULT_SERVER_SETTINGS,
  type ProviderInstanceMutation,
  ProviderDriverKind,
  resolveProviderInstanceEnabled,
  type ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  isSecretReference,
  type SecretReference,
} from "@hobotnica/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import { type DeepPartial, deepMerge } from "@hobotnica/shared/Struct";
import {
  applyServerSettingsPatch,
  fallbackTextGenerationModelSelection,
  isModelSelectionProviderEnabled,
} from "@hobotnica/shared/serverSettings";

import * as ServerConfig from "./config.ts";
import * as ServerSecretStore from "./security/ServerSecretStore.ts";
import {
  mapSettingsSecrets,
  mapSettingsSecretValues,
  withoutRedirectedSecrets,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";
import {
  SettingsFileConflictError,
  type SettingsSnapshot,
  encodeServerSettingsJson,
  loadAndMigrateSettingsFromDisk,
  normalizeServerSettings,
  readServerSettingsFromDisk,
  stripDefaultServerSettings,
} from "./serverSettings/migration.ts";
import { startSettingsWatcher } from "./serverSettings/watcher.ts";

export { resolveSourceControlWriterModelSelection } from "@hobotnica/shared/serverSettings";
export { readServerSettingsFromDisk };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function quotaFailoverSettingsIssue(settings: ServerSettings): string | undefined {
  const seen = new Set<string>();
  for (const candidate of settings.quotaFailoverChain) {
    const options = candidate.options ?? [];
    if (new Set(options.map(({ id }) => id)).size !== options.length) {
      return `Quota failover chain "default" has duplicate option IDs.`;
    }
    const sortedOptions = options.map(({ id, value }) => [id, value]).toSorted();
    const key = JSON.stringify([candidate.instanceId, candidate.model, sortedOptions]);
    if (seen.has(key)) return `Quota failover chain "default" has duplicate candidates.`;
    seen.add(key);
  }
}

const validateQuotaFailoverSettings = Effect.fn("ServerSettings.validateQuotaFailoverSettings")(
  function* (settings: ServerSettings, settingsPath: string) {
    const issue = quotaFailoverSettingsIssue(settings);
    if (issue !== undefined) {
      return yield* new ServerSettingsError({
        settingsPath,
        operation: "validate-quota-failover",
        cause: issue,
      });
    }
  },
);

export interface SettingsClient {
  readonly secretReferences: boolean;
}

export function redactServerSettingsForClient(
  settings: ServerSettings,
  client: SettingsClient,
): ServerSettings {
  const redacted = mapSettingsSecrets(settings, (secret) =>
    secret.sensitive
      ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
      : { value: secret.value, redacted: false },
  );
  // Older clients decode secret fields as strings and fail on a reference, so they see a saved secret.
  const shaped = client.secretReferences
    ? redacted
    : mapSettingsSecretValues(redacted, (value) =>
        isSecretReference(value) ? SECRET_REDACTED : value,
      );
  return shaped;
}

/** A client shown a reference as a saved secret sends that marker back; it keeps the reference. */
function withEchoedSecretReferences(current: ServerSettings, next: ServerSettings): ServerSettings {
  const references = new Map<string, SecretReference>();
  mapSettingsSecretValues(current, (value, secretName) => {
    if (isSecretReference(value)) references.set(secretName, value);
    return value;
  });
  if (references.size === 0) return next;
  return mapSettingsSecretValues(next, (value, secretName) =>
    value === SECRET_REDACTED ? (references.get(secretName) ?? value) : value,
  );
}

export function applyProviderInstanceMutation(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  if (mutation.operation === "upsert" || mutation.operation === "create") {
    providerInstances[mutation.instanceId] = mutation.instance;
  } else {
    delete providerInstances[mutation.instanceId];
  }
  return { ...settings, providerInstances };
}

function ensureProviderInstanceMutationAllowed(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  if (!Object.hasOwn(settings.providerInstances, mutation.instanceId)) return Effect.void;
  if (
    mutation.operation === "create" ||
    (mutation.operation === "upsert" &&
      mutation.expectedDriver !== undefined &&
      settings.providerInstances[mutation.instanceId]?.driver !== mutation.expectedDriver)
  ) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "create-provider-instance",
        providerInstanceId: mutation.instanceId,
      }),
    );
  }
  return Effect.void;
}

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly start: Effect.Effect<void, ServerSettingsError>;

    readonly ready: Effect.Effect<void, ServerSettingsError>;

    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
    readonly getSourceControlSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateSettings: (
      patch: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly mutateSettings: (
      patch: (current: ServerSettings) => ServerSettingsPatch | undefined,
    ) => Effect.Effect<boolean, ServerSettingsError>;

    readonly updateProviderInstance: (
      mutation: ProviderInstanceMutation,
      patch?: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ServerSettingsError, R>;

    readonly streamChanges: Stream.Stream<ServerSettings>;

    /** Subscribe before reading a snapshot to retain changes before lazy stream startup. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("hobotnica/serverSettings/ServerSettingsService") {
  static readonly layerTest = (overrides: DeepPartial<ServerSettings> = {}) => layerTest(overrides);
}

type DriverAllowed = (driver: ProviderDriverKind) => boolean;
const anyDriver: DriverAllowed = () => true;

function resolveEffectiveSettings(
  stored: ServerSettings,
  isDriverAllowed: DriverAllowed = anyDriver,
): ServerSettings {
  const settings =
    stored.backgroundCompactionEnabled === undefined
      ? { ...stored, backgroundCompactionEnabled: false }
      : stored;
  const selection = settings.textGenerationModelSelection;
  return isModelSelectionProviderEnabled(settings, selection) &&
    isDriverAllowed(
      settings.providerInstances[selection.instanceId]?.driver ??
        ProviderDriverKind.make(selection.instanceId),
    )
    ? settings
    : fallbackTextGenerationProvider(settings, isDriverAllowed);
}

function fallbackTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed,
): ServerSettings {
  const fallback = fallbackTextGenerationModelSelection(
    settings.providerInstances,
    (instanceId, driver) =>
      // A default instance id can be configured with another driver.
      isDriverAllowed(settings.providerInstances[instanceId]?.driver ?? driver) &&
      resolveProviderInstanceEnabled(
        settings.providerInstances[instanceId] ?? { driver, config: {} },
      ),
    { defaultModelSelection: settings.defaultModelSelection },
  );
  return fallback === null ? settings : { ...settings, textGenerationModelSelection: fallback };
}

const makeTest = Effect.fn("serverSettings.makeTest")(function* (
  overrides: DeepPartial<ServerSettings> = {},
) {
  const { automaticGitFetchInterval, providerHealthRefreshInterval, ...overridesForMerge } =
    overrides;
  const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overridesForMerge);
  const initialSettings = yield* normalizeServerSettings({
    ...merged,
    ...(automaticGitFetchInterval !== undefined
      ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
      : {}),
    ...(providerHealthRefreshInterval !== undefined
      ? { providerHealthRefreshInterval: providerHealthRefreshInterval as Duration.Duration }
      : {}),
  }).pipe(Effect.orDie);
  const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
  const writeSemaphore = yield* Semaphore.make(1);
  const getSettings = Ref.get(currentSettingsRef).pipe(Effect.map(resolveEffectiveSettings));

  const updateTestSettings = (
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError>,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Ref.get(currentSettingsRef).pipe(
        Effect.flatMap((current) =>
          update(current).pipe(
            Effect.flatMap(normalizeServerSettings),
            Effect.tap((next) => validateQuotaFailoverSettings(next, "test settings")),
          ),
        ),
        Effect.tap((nextSettings) => Ref.set(currentSettingsRef, nextSettings)),
        Effect.map(resolveEffectiveSettings),
      ),
    );

  return {
    start: Effect.void,
    ready: Effect.void,
    getSettings,
    getSourceControlSettings: getSettings,
    updateSettings: (patch) =>
      updateTestSettings((currentSettings) =>
        Effect.succeed(applyServerSettingsPatch(currentSettings, patch)),
      ),
    mutateSettings: (choosePatch) =>
      writeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(currentSettingsRef);
          const patch = choosePatch(current);
          if (patch === undefined) return false;
          const next = yield* normalizeServerSettings(applyServerSettingsPatch(current, patch));
          yield* validateQuotaFailoverSettings(next, "test settings");
          yield* Ref.set(currentSettingsRef, next);
          return true;
        }),
      ),
    updateProviderInstance: (mutation, patch = {}) =>
      updateTestSettings((currentSettings) =>
        Effect.gen(function* () {
          yield* ensureProviderInstanceMutationAllowed(currentSettings, mutation, "test settings");
          const patched = applyServerSettingsPatch(currentSettings, patch);
          return applyProviderInstanceMutation(patched, mutation);
        }),
      ),
    withSettingsSnapshot: (use) =>
      writeSemaphore.withPermits(1)(getSettings.pipe(Effect.flatMap(use))),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.succeed(Stream.empty),
  } satisfies ServerSettingsService["Service"];
});

export const layerTest = (overrides: DeepPartial<ServerSettings> = {}) =>
  Layer.effect(ServerSettingsService, makeTest(overrides));

export const SETTINGS_CHANGE_CAPACITY = 32;

const isServerSettingsError = Schema.is(ServerSettingsError);

const make = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const sql = yield* SqlClient.SqlClient;
  const toEffective = (settings: ServerSettings) => resolveEffectiveSettings(settings, () => true);
  const writeSemaphore = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.sliding<ServerSettings>(SETTINGS_CHANGE_CAPACITY);
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "check-exists",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  // What the last load read, or `undefined` without a file. A save starts from it, so other
  // contents on disk mean someone edited the file in between.
  let loadedContents: string | undefined;
  const changedSinceLoadAt = (targetPath: string) =>
    fs.readFileString(targetPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.map((contents) => contents !== loadedContents),
      Effect.mapError(
        (cause) => new ServerSettingsError({ settingsPath, operation: "read-file", cause }),
      ),
    );
  const changedSinceLoad = changedSinceLoadAt(settingsPath);
  const assertUnchangedBeforeRename = (resolvedTarget: string) =>
    changedSinceLoadAt(resolvedTarget).pipe(
      Effect.flatMap((changed) =>
        changed
          ? Effect.fail(
              new ServerSettingsError({
                settingsPath,
                operation: "write-file",
                cause: new SettingsFileConflictError(),
              }),
            )
          : Effect.void,
      ),
    );

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (
      settings: ServerSettings,
      onCommit?: (contents: string, info: FileSystem.File.Info | undefined) => void,
    ) {
      const stripped = stripDefaultServerSettings(settings, DEFAULT_SERVER_SETTINGS) ?? {};
      const sparseSettingsJson = yield* encodeServerSettingsJson(stripped);

      const contents = `${sparseSettingsJson}\n`;
      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents,
        beforeRename: assertUnchangedBeforeRename,
        ...(onCommit && { onCommit: (info) => onCommit(contents, info) }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError((cause) =>
      isServerSettingsError(cause)
        ? cause
        : new ServerSettingsError({
            settingsPath,
            operation: "write-file",
            cause,
          }),
    ),
  );

  // A later edit that does not parse keeps these, for every reader and not only for subscribers.
  let lastValid: SettingsSnapshot | undefined;

  const loaderOptions = {
    settingsPath,
    sql,
    secretStore,
    readConfigExists,
    readRawConfig,
    changedSinceLoad,
    writeSettingsAtomically,
    getLastValid: () => lastValid,
    setLastValid: (snapshot: SettingsSnapshot) => {
      lastValid = snapshot;
    },
    setLoadedContents: (contents: string | undefined) => {
      loadedContents = contents;
    },
  };

  const materializeSettingsSecrets = Effect.fn("serverSettings.materializeSettingsSecrets")(
    function* (settings: ServerSettings): Effect.fn.Return<ServerSettings, ServerSettingsError> {
      const storedSecrets = new Map<string, string>();
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        if (secret.sensitive && secret.redacted) pending.set(secret.secretName, secret);
        return secret;
      });
      for (const secret of pending.values()) {
        const value = yield* secretStore.get(secret.secretName).pipe(
          Effect.mapError(
            (cause) =>
              new ServerSettingsError({
                settingsPath,
                operation: "read-secret",
                providerInstanceId: secret.providerInstanceId,
                environmentVariable: secret.environmentVariable,
                cause,
              }),
          ),
        );
        storedSecrets.set(
          secret.secretName,
          Option.isSome(value) ? textDecoder.decode(value.value) : "",
        );
      }
      return mapSettingsSecrets(settings, (secret) => ({
        value:
          secret.sensitive && secret.redacted
            ? (storedSecrets.get(secret.secretName) ?? "")
            : secret.value,
        redacted: secret.sensitive && secret.kind === "environment" && secret.redacted,
      }));
    },
  );

  // Background sweeps read settings every few seconds; reading secret files each time is wasted.
  // Every secret write rewrites the settings file, so a new cached object implies fresh secrets.
  let materialized: { readonly source: ServerSettings; readonly value: ServerSettings } | null =
    null;
  // Odd from the first secret change through publication or rollback. Keep the previous
  // snapshot available until the new settings and their secrets are visible together.
  let secretWriteGeneration = 0;
  const bumpSecretWriteGeneration = Effect.sync(() => {
    secretWriteGeneration++;
  });
  const withSecretWrite = <A, E>(write: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      bumpSecretWriteGeneration,
      () => write,
      () => bumpSecretWriteGeneration,
    );

  // All disk loads hold the writer permit: even a cache miss can copy legacy keys or
  // move inline secrets. Publish the corresponding settings before the generation turns even.
  let cached: SettingsSnapshot | undefined;
  const reloadSettings = withSecretWrite(
    Effect.gen(function* () {
      const loaded = yield* loadAndMigrateSettingsFromDisk(loaderOptions);
      if (loaded.migratedSecrets) {
        const resolved = yield* Effect.result(materializeSettingsSecrets(loaded.settings));
        materialized = Result.isSuccess(resolved)
          ? { source: loaded.settings, value: toEffective(resolved.success) }
          : null;
      }
      cached = loaded.migrationPostponed ? undefined : loaded;
      return loaded;
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          cached = undefined;
        }),
      ),
    ),
  );
  const loadIfMissing = Effect.suspend(() =>
    cached === undefined ? reloadSettings : Effect.succeed(cached),
  );
  const getMaterializedSettings = Effect.fn("serverSettings.getMaterializedSettings")(function* (
    sourceControl = false,
    underPermit = false,
  ): Effect.fn.Return<ServerSettings, ServerSettingsError> {
    // Release the permit after a cold load so secret reads do not block writers.
    const snapshot =
      cached ?? (yield* underPermit ? loadIfMissing : writeSemaphore.withPermits(1)(loadIfMissing));
    const { settings: source, legacyGitHubMigrationError } = snapshot;
    if (sourceControl && legacyGitHubMigrationError !== undefined)
      return yield* legacyGitHubMigrationError;
    if (materialized?.source === source) return materialized.value;
    const generation = secretWriteGeneration;
    if (generation % 2 === 0 && snapshot === cached) {
      const result = yield* Effect.result(materializeSettingsSecrets(source));
      if (generation === secretWriteGeneration) {
        if (Result.isFailure(result)) return yield* result.failure;
        materialized = { source, value: toEffective(result.success) };
        return materialized.value;
      }
    }
    if (materialized !== null && secretWriteGeneration % 2 !== 0) return materialized.value;
    return yield* writeSemaphore.withPermits(1)(getMaterializedSettings(sourceControl, true));
  });

  type SecretChange = {
    readonly secretName: string;
    readonly providerInstanceId?: string;
    readonly environmentVariable?: string;
  } & (
    | { readonly kind: "write"; readonly value: Uint8Array }
    | { readonly kind: "remove"; readonly operation: "remove-secret" | "remove-stale-secret" }
  );

  const persistSettingsSecrets = (current: ServerSettings, next: ServerSettings) =>
    Effect.sync(() => {
      // Only sensitive rows own a stored secret; a plain duplicate must not hide one from cleanup.
      const previous = new Map<string, SettingsSecret>();
      const inlineValues = new Map<string, string>();
      mapSettingsSecrets(current, (secret) => {
        if (!secret.sensitive) return secret;
        previous.set(secret.secretName, secret);
        if (!secret.redacted && secret.value.length > 0) {
          inlineValues.set(secret.secretName, secret.value);
        }
        return secret;
      });
      const changes: SecretChange[] = [];
      const nextSecretNames = new Set<string>();
      const keptSecretNames = new Set<string>();
      const writtenSecretNames = new Set<string>();
      const inlineWrites = new Map<string, SecretChange>();
      const settings = mapSettingsSecrets(withEchoedSecretReferences(current, next), (secret) => {
        const metadata = {
          secretName: secret.secretName,
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        };
        if (!secret.sensitive) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: secret.value, redacted: false };
        }
        if (secret.redacted) {
          keptSecretNames.add(secret.secretName);
          nextSecretNames.add(secret.secretName);
          const inlineValue = inlineValues.get(secret.secretName);
          if (inlineValue !== undefined) {
            inlineWrites.set(secret.secretName, {
              ...metadata,
              kind: "write",
              value: textEncoder.encode(inlineValue),
            });
          }
          return { value: "", redacted: true };
        }
        if (secret.value.length === 0) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        nextSecretNames.add(secret.secretName);
        writtenSecretNames.add(secret.secretName);
        changes.push({ ...metadata, kind: "write", value: textEncoder.encode(secret.value) });
        return { value: "", redacted: true };
      });
      // A legacy inline value only moves to the store when no row in this save replaces it.
      for (const [secretName, change] of inlineWrites) {
        if (!writtenSecretNames.has(secretName)) changes.push(change);
      }
      for (const secret of previous.values()) {
        if (nextSecretNames.has(secret.secretName)) continue;
        if (changes.some((change) => change.secretName === secret.secretName)) continue;
        changes.push({
          kind: "remove",
          secretName: secret.secretName,
          operation: "remove-stale-secret",
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        });
      }
      return {
        settings,
        // A redacted row still claims its stored secret, so a duplicate row must not remove it.
        changes: changes.filter(
          (change) => change.kind === "write" || !keptSecretNames.has(change.secretName),
        ),
      };
    });

  const rollbackSettingsSecretWrites = (
    writes: ReadonlyArray<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }>,
  ) =>
    Effect.forEach(
      writes.toReversed(),
      (write) =>
        (Option.isSome(write.previousValue)
          ? secretStore.set(write.secretName, write.previousValue.value)
          : secretStore.remove(write.secretName)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to roll back settings secret", {
              providerInstanceId: write.providerInstanceId,
              environmentVariable: write.environmentVariable,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  const applySettingsSecretChanges = (changes: ReadonlyArray<SecretChange>) => {
    const applied: Array<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }> = [];
    const rollback = Effect.suspend(() => rollbackSettingsSecretWrites(applied));
    return Effect.forEach(
      changes,
      (change) =>
        Effect.gen(function* () {
          const previousValue = yield* secretStore.get(change.secretName).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-secret",
                  providerInstanceId: change.providerInstanceId,
                  environmentVariable: change.environmentVariable,
                  cause,
                }),
            ),
          );
          // A store operation may mutate before reporting an error (for example chmod after rename).
          applied.push({ ...change, previousValue });
          yield* (
            change.kind === "write"
              ? secretStore.set(change.secretName, change.value)
              : secretStore.remove(change.secretName)
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: change.kind === "write" ? "write-secret" : change.operation,
                  providerInstanceId: change.providerInstanceId,
                  environmentVariable: change.environmentVariable,
                  cause,
                }),
            ),
          );
        }),
      { discard: true },
    ).pipe(
      Effect.tapError(() => rollback),
      Effect.as(rollback),
    );
  };

  const applyPatch = (current: ServerSettings, patch: ServerSettingsPatch) =>
    Effect.succeed(applyServerSettingsPatch(current, patch));

  const revisionOf = (info: FileSystem.File.Info | undefined) =>
    info && Option.isSome(info.ino) && Option.isSome(info.mtime)
      ? `${info.dev}:${info.ino.value}:${info.size}:${info.mtime.value.getTime()}`
      : undefined;
  const fileRevision = fs.stat(settingsPath).pipe(
    Effect.map(revisionOf),
    Effect.orElseSucceed(() => undefined),
  );
  let savedRevision: string | undefined;

  const updateAndPersistSettings = (
    patchInput:
      | ServerSettingsPatch
      | ((current: ServerSettings) => ServerSettingsPatch | undefined),
    update: (
      current: ServerSettings,
      patch: ServerSettingsPatch,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>,
  ): Effect.Effect<{ settings: ServerSettings; changed: boolean }, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const { settings: current, parseFailure } = yield* reloadSettings;
        if (Option.isSome(parseFailure)) {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "read-file",
            cause: parseFailure.value,
          });
        }
        const patch =
          typeof patchInput === "function"
            ? patchInput(yield* materializeSettingsSecrets(current))
            : patchInput;
        if (patch === undefined) return { settings: current, changed: false };
        const updated = withoutRedirectedSecrets(
          current,
          withEchoedSecretReferences(current, yield* update(current, patch)),
        );
        const normalizedUpdated = yield* normalizeServerSettings(updated);
        yield* validateQuotaFailoverSettings(normalizedUpdated, settingsPath);
        const persisted = yield* persistSettingsSecrets(current, normalizedUpdated);
        const next = yield* normalizeServerSettings(persisted.settings);
        let committedRevision: string | undefined;
        let durabilityFailure: Cause.Cause<ServerSettingsError> | undefined;
        const resolved = yield* withSecretWrite(
          Effect.gen(function* () {
            const rollbackSecretChanges = yield* applySettingsSecretChanges(persisted.changes);
            const materializedExit = yield* Effect.exit(materializeSettingsSecrets(next));
            if (Exit.isFailure(materializedExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(materializedExit.cause);
            }
            const conflict = yield* Effect.exit(changedSinceLoad);
            if (Exit.isFailure(conflict) || conflict.value) {
              yield* rollbackSecretChanges;
              savedRevision = undefined;
              cached = undefined;
              if (Exit.isFailure(conflict)) return yield* Effect.failCause(conflict.cause);
              return yield* new ServerSettingsError({
                settingsPath,
                operation: "write-file",
                cause: new SettingsFileConflictError(),
              });
            }
            let renamedContents: string | undefined;
            const writeExit = yield* Effect.exit(
              writeSettingsAtomically(next, (contents, info) => {
                renamedContents = contents;
                committedRevision = revisionOf(info);
              }),
            );
            if (Exit.isFailure(writeExit)) {
              if (renamedContents === undefined) {
                yield* rollbackSecretChanges;
                savedRevision = undefined;
                cached = undefined;
                return yield* Effect.failCause(writeExit.cause);
              }
              // A failed directory sync leaves the rename visible. Never restore old credentials
              // unless we can confirm that the new settings are absent.
              const visible = yield* Effect.result(fs.readFileString(settingsPath));
              if (Result.isFailure(visible) || visible.success !== renamedContents) {
                if (Result.isSuccess(visible) || visible.failure.reason._tag === "NotFound") {
                  yield* rollbackSecretChanges;
                }
                savedRevision = undefined;
                cached = undefined;
                return yield* Effect.failCause(writeExit.cause);
              }
              durabilityFailure = writeExit.cause;
            }
            lastValid = { settings: next, legacyGitHubMigrationError: undefined };
            cached = lastValid;
            materialized = { source: next, value: toEffective(materializedExit.value) };
            return materialized.value;
          }).pipe(Effect.uninterruptible),
        );
        yield* emitChange(resolved);
        savedRevision = committedRevision;
        if (durabilityFailure !== undefined) return yield* Effect.failCause(durabilityFailure);
        return { settings: resolved, changed: true };
      }),
    );

  const withSettingsSnapshot: ServerSettingsService["Service"]["withSettingsSnapshot"] = (use) =>
    writeSemaphore.withPermits(1)(getMaterializedSettings(false, true).pipe(Effect.flatMap(use)));

  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const revision = savedRevision;
      savedRevision = undefined;
      if (revision !== undefined && (yield* fileRevision) === revision) return;
      const { settings, parseFailure, legacyGitHubMigrationError } = yield* reloadSettings;
      // An unreadable file changes nothing: defaults would tear down custom provider instances.
      // A failed secret copy also sets parseFailure, but its settings did decode.
      if (Option.isSome(parseFailure) && legacyGitHubMigrationError === undefined) return;
      const resolved = yield* getMaterializedSettings().pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to materialize settings secrets", {
            operation: error.operation,
            providerInstanceId: error.providerInstanceId,
            environmentVariable: error.environmentVariable,
            cause: error.cause,
          }).pipe(Effect.as(toEffective(settings))),
        ),
      );
      yield* emitChange(resolved);
    }),
  );

  const startWatcher = startSettingsWatcher({
    settingsPath,
    fs,
    pathService,
    watcherScope,
    onWatchRetry: () => {
      savedRevision = undefined;
    },
    onChange: revalidateAndEmit,
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* writeSemaphore.withPermits(1)(reloadSettings);
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    start,
    ready: Deferred.await(startedDeferred),
    getSettings: getMaterializedSettings(),
    getSourceControlSettings: getMaterializedSettings(true),
    updateSettings: (patch) =>
      updateAndPersistSettings(patch, applyPatch).pipe(Effect.map(({ settings }) => settings)),
    mutateSettings: (choosePatch) =>
      updateAndPersistSettings(choosePatch, applyPatch).pipe(Effect.map(({ changed }) => changed)),
    updateProviderInstance: (mutation, patch = {}) =>
      updateAndPersistSettings(patch, (current) =>
        Effect.gen(function* () {
          yield* ensureProviderInstanceMutationAllowed(current, mutation, settingsPath);
          const patched = applyServerSettingsPatch(current, patch);
          return applyProviderInstanceMutation(patched, mutation);
        }),
      ).pipe(Effect.map(({ settings }) => settings)),
    withSettingsSnapshot,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(Effect.map(Stream.fromSubscription));
    },
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make);

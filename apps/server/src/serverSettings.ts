import {
  DEFAULT_SERVER_SETTINGS,
  ModelSelection,
  PersistedDelegationGuidance,
  PersistedTeamRoster,
  ProjectId,
  ProjectScript,
  keepUnknownOverrideKeys,
  ProjectSettingsOverrides,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  ProviderDriverKind,
  resolveProviderInstanceEnabled,
  ResponseStreamingMode,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  globalIdleCompaction,
  isSecretReference,
  type SecretReference,
  withIdleCompaction,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "./lib/nodeSqliteClient.ts";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@hobotnica/shared/atomicWrite";
import { resolveSymlinkTarget } from "@hobotnica/shared/symlink";
import * as ServerConfig from "./config.ts";
import { type DeepPartial, deepMerge } from "@hobotnica/shared/Struct";
import { fromJsonStringPretty, fromLenientJson } from "@hobotnica/shared/schemaJson";
import {
  applyServerSettingsPatch,
  deriveLegacyProjectOverrides,
  fallbackTextGenerationModelSelection,
  isModelSelectionProviderEnabled,
} from "@hobotnica/shared/serverSettings";
import * as ServerSecretStore from "./security/ServerSecretStore.ts";
import { watchDirectoryReplacements } from "./watchDirectoryReplacements.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "./sourceControl/sourceControlHostSecrets.ts";

import {
  KNOWN_PROVIDER_DRIVER_KINDS,
  KNOWN_SOURCE_CONTROL_HOST_KINDS,
  mapSettingsSecrets,
  mapSettingsSecretValues,
  withoutRedirectedSecrets,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";

export { resolveSourceControlWriterModelSelection } from "@hobotnica/shared/serverSettings";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(fromJsonStringPretty(ServerSettings));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Conflicting flags resolve to false to preserve user disables.
const foldProviderInstanceEnabledFlags = (settings: ServerSettings): ServerSettings => {
  let changed = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    const config = instance.config;
    // Leave malformed flags for driver schema validation rather than silently repairing them.
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      typeof (config as { readonly enabled?: unknown }).enabled !== "boolean"
    ) {
      providerInstances[instanceId] = instance;
      continue;
    }
    const { enabled: configEnabled, ...restConfig } = config as Record<string, unknown> & {
      readonly enabled: boolean;
    };
    const resolved =
      instance.enabled === false || configEnabled === false
        ? false
        : (instance.enabled ?? configEnabled);
    changed = true;
    providerInstances[instanceId] = {
      ...instance,
      enabled: resolved,
      config: restConfig,
    } satisfies ProviderInstanceConfig;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: providerInstances as ServerSettings["providerInstances"],
  };
};

// Strip unknown source-control hosts and unknown provider driver configs so tokens for removed
// forges or providers cannot be persisted in plaintext or broadcast over `subscribeServerConfig`.
const stripUnknownSettingsSecrets = (settings: ServerSettings): ServerSettings => {
  let hostsChanged = false;
  const sourceControlHosts: Record<string, ServerSettings["sourceControlHosts"][string]> = {};
  for (const [kind, fields] of Object.entries(settings.sourceControlHosts)) {
    if (!KNOWN_SOURCE_CONTROL_HOST_KINDS.has(kind)) {
      hostsChanged = true;
      continue;
    }
    sourceControlHosts[kind] = fields;
  }

  let providersChanged = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    if (!KNOWN_PROVIDER_DRIVER_KINDS.has(instance.driver) && instance.config !== undefined) {
      const { config: _droppedConfig, ...envelope } = instance;
      providerInstances[instanceId] = envelope;
      providersChanged = true;
      continue;
    }
    providerInstances[instanceId] = instance;
  }

  if (!hostsChanged && !providersChanged) return settings;
  return {
    ...settings,
    ...(hostsChanged ? { sourceControlHosts } : {}),
    ...(providersChanged
      ? { providerInstances: providerInstances as ServerSettings["providerInstances"] }
      : {}),
  };
};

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

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map(foldProviderInstanceEnabledFlags),
    Effect.map(stripUnknownSettingsSecrets),
    Effect.map((next) => withIdleCompaction(next, globalIdleCompaction(next))),
    Effect.map((next) => ({ ...next, ...deriveLegacyProjectOverrides(next) })),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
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

// Accept retired token delivery only on load so one old value cannot reset all settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  teamRosters: Schema.Array(PersistedTeamRoster).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  delegationGuidance: PersistedDelegationGuidance.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(
      Schema.Struct({
        ...ProjectSettingsOverrides.fields,
        responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
// Parse first and decode second, so a managed policy can fill its defaults in between.
const decodeSettingsFileJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodePersistedServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);

/**
 * The settings on disk with the managed policy laid over them, read without the service: no
 * database, no write, no legacy migration. A missing or unreadable file reads as the defaults.
 */
export const readServerSettingsFromDisk = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
  return Option.isNone(raw) ? DEFAULT_SERVER_SETTINGS : decodeSettingsFile(raw.value).settings;
}).pipe(Effect.withSpan("ServerSettings.readServerSettingsFromDisk"));
const LegacyProviderSettingsJson = fromLenientJson(
  Schema.Struct({
    providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeLegacyProviderSettingsJsonExit = Schema.decodeUnknownExit(LegacyProviderSettingsJson);

/**
 * A settings file as the server reads it: its settings, or the defaults when the file or its
 * legacy fields are rejected, with the cause. Pure, so the CLI reads files as the server does.
 */
function decodeSettingsFile(raw: string) {
  const parsed = decodeSettingsFileJsonExit(raw);
  const decoded = Exit.isFailure(parsed) ? parsed : decodePersistedServerSettingsExit(parsed.value);
  const legacy = decodeLegacyProviderSettingsJsonExit(raw);
  const failure = Exit.isFailure(decoded)
    ? decoded.cause
    : Exit.isFailure(legacy)
      ? legacy.cause
      : undefined;
  const settings: ServerSettings =
    Exit.isSuccess(decoded) && failure === undefined
      ? decoded.value
      : // The file may hold choices we can no longer read, so opt-in behaviour stays off.
        {
          ...DEFAULT_SERVER_SETTINGS,
          continueThreadsAfterServerUpdate: false,
          enableAgentBrowserAccess: false,
          defaultRuntimeMode: "approval-required",
        };
  return { settings, legacy: Exit.isSuccess(legacy) ? legacy.value : undefined, failure };
}

const legacyGitHubTokenSecretName = (host: string) =>
  `github-token-${Buffer.from(host.trim().toLowerCase(), "utf8").toString("base64url")}`;

function migrateLegacySourceControlSettings(
  settings: ServerSettings,
  legacy: {
    readonly bitbucket?: Readonly<Record<string, unknown>> | undefined;
    readonly github?: Readonly<Record<string, unknown>> | undefined;
  },
): {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
} {
  const sourceControlHosts = { ...settings.sourceControlHosts };
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  if (legacy.github !== undefined && sourceControlHosts.github === undefined) {
    sourceControlHosts.github = legacy.github;
    for (const [serverHost, value] of readSecretFieldValues(legacy.github.tokens)) {
      if (serverHost === null || value !== SECRET_REDACTED) continue;
      secretMoves.push({
        from: legacyGitHubTokenSecretName(serverHost),
        to: sourceControlHostSecretName({ kind: "github", field: "tokens", serverHost }),
      });
    }
  }
  return { settings: { ...settings, sourceControlHosts }, secretMoves };
}

function migrateLegacyProviderSettings(
  settings: ServerSettings,
  legacyProviders: Readonly<Record<string, unknown>>,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  for (const [kind, blob] of Object.entries(legacyProviders)) {
    if (!isProviderDriverKind(kind) || blob === null || typeof blob !== "object") continue;
    if (Array.isArray(blob)) continue;
    const driver = kind;
    const instanceId = defaultInstanceIdForDriver(driver);
    if (Object.hasOwn(providerInstances, instanceId)) continue;

    const { enabled: rawEnabled, ...config } = blob as Record<string, unknown>;
    const enabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined;
    const driverDefault = resolveProviderInstanceEnabled({ driver, config: {} });
    if (Object.keys(config).length === 0 && (enabled === undefined || enabled === driverDefault)) {
      continue;
    }
    providerInstances[instanceId] = {
      driver,
      ...(enabled === undefined ? {} : { enabled }),
      config,
    } satisfies ProviderInstanceConfig;
  }

  return {
    ...settings,
    providerInstances,
  };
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

const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "textGenerationModelSelection",
  "fallbackModelSelection",
  "shortcut",
  "modelSelection",
  // Empty by default, these hold one whole value, which a managed policy can default.
  ...Object.entries(DEFAULT_SERVER_SETTINGS).flatMap(([key, value]) =>
    value === null ? [key] : [],
  ),
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const decodeProjectScriptsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);

interface LegacyProjectSettingsRow {
  readonly projectId: string;
  readonly defaultModelSelection: string | null;
  readonly defaultThreadEnvMode: string | null;
  readonly autoPull: number;
  readonly scripts: string;
}

// projectSettingsFolded prevents restarts from undoing later UI resets.
function foldLegacyProjectSettings(
  settings: ServerSettings,
  rows: ReadonlyArray<LegacyProjectSettingsRow>,
): ServerSettings {
  if (settings.projectSettingsFolded) return settings;
  if (
    rows.length === 0 &&
    Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0 &&
    Object.keys(settings.projectAutoPullOverrides).length === 0 &&
    Object.keys(settings.projectScriptOverrides).length === 0
  ) {
    return settings;
  }
  const entries: Record<string, ProjectSettingsOverrides> = {
    ...settings.projectSettingsOverrides,
  };
  const set = <K extends keyof ProjectSettingsOverrides>(
    projectId: string,
    key: K,
    value: ProjectSettingsOverrides[K] | undefined,
  ) => {
    if (value === undefined) return;
    const entry = entries[projectId] ?? {};
    if (Object.hasOwn(entry, key)) return;
    entries[projectId] = { ...entry, [key]: value };
  };
  for (const [projectId, value] of Object.entries(settings.projectAgentBrowserAccessOverrides)) {
    set(projectId, "enableAgentBrowserAccess", value);
  }
  for (const [projectId, value] of Object.entries(settings.projectAutoPullOverrides)) {
    set(projectId, "defaultAutoPull", value);
  }
  // A stored null resets to machine defaults, so the project's aggregate scripts must not resurface.
  const resetScripts = new Set<string>();
  for (const [projectId, value] of Object.entries(settings.projectScriptOverrides)) {
    if (value === null) resetScripts.add(projectId);
    else set(projectId, "defaultProjectScripts", value);
  }
  for (const row of rows) {
    const model = decodeModelSelectionJson(row.defaultModelSelection ?? "null");
    if (Option.isSome(model) && model.value !== null) {
      set(row.projectId, "defaultModelSelection", model.value);
    }
    if (row.defaultThreadEnvMode === "local" || row.defaultThreadEnvMode === "worktree") {
      set(row.projectId, "defaultThreadEnvMode", row.defaultThreadEnvMode);
    }
    if (row.autoPull === 1) set(row.projectId, "defaultAutoPull", true);
    const scripts = decodeProjectScriptsJson(row.scripts);
    if (Option.isSome(scripts) && scripts.value.length > 0 && !resetScripts.has(row.projectId)) {
      set(row.projectId, "defaultProjectScripts", scripts.value);
    }
  }
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(entries).filter(([, entry]) => Object.keys(entry).length > 0),
  );
  return {
    ...settings,
    projectSettingsOverrides,
    projectSettingsFolded: true,
    ...deriveLegacyProjectOverrides({ projectSettingsOverrides }),
  };
}

export const SETTINGS_CHANGE_CAPACITY = 32;

class SettingsFileConflictError extends Schema.TaggedError<SettingsFileConflictError>()(
  "SettingsFileConflictError",
  {},
) {
  override get message(): string {
    return "settings.json changed on disk while this update was being saved. Try again.";
  }
}

const isServerSettingsError = Schema.is(ServerSettingsError);
const isSettingsFileConflictError = Schema.is(SettingsFileConflictError);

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

  const moveInlineSettingsSecrets = Effect.fn("serverSettings.moveInlineSettingsSecrets")(
    function* (settings: ServerSettings) {
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        // Sensitive environment literals (API keys such as `Z_AI_API_KEY`) move too.
        if (secret.sensitive && !secret.redacted && secret.value.length > 0) {
          pending.set(secret.secretName, secret);
        }
        return secret;
      });
      const moved = new Set<string>();
      for (const secret of pending.values()) {
        const stored = yield* secretStore
          .set(secret.secretName, textEncoder.encode(secret.value))
          .pipe(
            Effect.as(true),
            Effect.catch(() =>
              Effect.logWarning("failed to move a settings secret into the secret store").pipe(
                Effect.as(false),
              ),
            ),
          );
        if (stored) moved.add(secret.secretName);
      }
      if (moved.size === 0) return settings;
      return mapSettingsSecrets(settings, (secret) =>
        secret.sensitive &&
        !secret.redacted &&
        secret.value.length > 0 &&
        moved.has(secret.secretName)
          ? { value: "", redacted: true }
          : secret,
      );
    },
  );

  // A later edit that does not parse keeps these, for every reader and not only for subscribers.
  type SettingsSnapshot = {
    readonly settings: ServerSettings;
    readonly legacyGitHubMigrationError: ServerSettingsError | undefined;
  };
  let lastValid: SettingsSnapshot | undefined;

  const loadSettingsFromDisk = Effect.gen(function* () {
    let settings = DEFAULT_SERVER_SETTINGS;
    let legacyProviders: Readonly<Record<string, unknown>> | undefined;
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let parseFailure = Option.none<unknown>();
    let legacyGitHubMigrationError: ServerSettingsError | undefined;

    loadedContents = undefined;
    if (yield* readConfigExists) {
      loadedContents = yield* readRawConfig;
      const file = decodeSettingsFile(loadedContents);
      if (file.failure !== undefined && lastValid !== undefined) {
        yield* Effect.logWarning("failed to parse settings.json, keeping the last valid settings", {
          path: settingsPath,
          issues: Cause.pretty(file.failure),
          cause: file.failure,
        });
        return {
          ...lastValid,
          parseFailure: Option.some<unknown>(Cause.squash(file.failure)),
          migratedSecrets: false,
          migrationPostponed: false,
        };
      }
      if (file.legacy !== undefined) {
        legacyProviders = file.legacy.providers;
        legacySourceControl = { bitbucket: file.legacy.bitbucket, github: file.legacy.github };
      }
      settings = file.settings;
      if (file.failure !== undefined) {
        parseFailure = Option.some(Cause.squash(file.failure));
        yield* Effect.logWarning("failed to parse settings.json, using defaults", {
          path: settingsPath,
          issues: Cause.pretty(file.failure),
          cause: file.failure,
        });
      }
    }
    // Settings saved by a server that kept the mode in `compactIdleThreads` move
    // it to `idleCompaction`, so that switch goes to clients as a boolean. The
    // defaults gain the field too, which tells clients this server reads modes.
    settings = withIdleCompaction(settings, globalIdleCompaction(settings));

    // A file that failed to decode must stay on disk for the user to repair.
    const settingsFileTrusted = Option.isNone(parseFailure);

    const legacyProjectRows =
      settings.projectSettingsFolded || !settingsFileTrusted
        ? []
        : yield* sql<LegacyProjectSettingsRow>`
          SELECT
            project_id AS "projectId",
            default_model_selection_json AS "defaultModelSelection",
            default_thread_env_mode AS "defaultThreadEnvMode",
            auto_pull AS "autoPull",
            scripts_json AS "scripts"
          FROM projection_projects
          WHERE deleted_at IS NULL
        `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-project-settings",
                  cause,
                }),
            ),
          );

    const loaded = foldProviderInstanceEnabledFlags(
      legacyProviders === undefined
        ? settings
        : migrateLegacyProviderSettings(settings, legacyProviders),
    );
    const folded = settingsFileTrusted
      ? foldLegacyProjectSettings(loaded, legacyProjectRows)
      : loaded;
    const hasLegacySourceControl =
      settingsFileTrusted &&
      (legacySourceControl.bitbucket !== undefined || legacySourceControl.github !== undefined);
    const sourceControlMigration = hasLegacySourceControl
      ? migrateLegacySourceControlSettings(folded, legacySourceControl)
      : { settings: folded, secretMoves: [] };
    // Keep the legacy file and secret names until every copy succeeds.
    for (const move of sourceControlMigration.secretMoves) {
      const copied = yield* Effect.result(
        secretStore
          .get(move.from)
          .pipe(
            Effect.flatMap((secret) =>
              Option.isNone(secret) ? Effect.void : secretStore.set(move.to, secret.value),
            ),
          ),
      );
      if (Result.isFailure(copied)) {
        parseFailure = Option.some(copied.failure);
        legacyGitHubMigrationError = new ServerSettingsError({
          settingsPath,
          operation: "read-secret",
          cause: copied.failure,
        });
        yield* Effect.logWarning("failed to copy a source control secret to its new name", {
          secretName: move.to,
        });
        break;
      }
    }
    const canRewrite = Option.isNone(parseFailure);
    const sanitized = stripUnknownSettingsSecrets(
      canRewrite ? sourceControlMigration.settings : folded,
    );
    const migrated = canRewrite ? yield* moveInlineSettingsSecrets(sanitized) : sanitized;
    let migrationPostponed = false;
    if (
      canRewrite &&
      (migrated !== loaded || legacyProviders !== undefined || hasLegacySourceControl)
    ) {
      // The legacy file and secrets stay usable, so the next load migrates the newer edit.
      if (yield* changedSinceLoad) {
        migrationPostponed = true;
        yield* Effect.logWarning("settings.json changed on disk, postponing its migration", {
          path: settingsPath,
        });
      } else {
        const migratedOnDisk = yield* writeSettingsAtomically(migrated, (contents) => {
          loadedContents = contents;
        }).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) => isSettingsFileConflictError(error.cause),
            () =>
              Effect.logWarning("settings.json changed on disk, postponing its migration", {
                path: settingsPath,
              }).pipe(Effect.as(false)),
          ),
        );
        if (migratedOnDisk) {
          for (const move of sourceControlMigration.secretMoves) {
            yield* secretStore.remove(move.from).pipe(Effect.ignore);
          }
        } else {
          migrationPostponed = true;
        }
      }
    }
    if (settingsFileTrusted) lastValid = { settings: migrated, legacyGitHubMigrationError };
    return {
      settings: migrated,
      parseFailure,
      legacyGitHubMigrationError,
      migratedSecrets: migrated !== sanitized || sourceControlMigration.secretMoves.length > 0,
      migrationPostponed,
    };
  });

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
      const loaded = yield* loadSettingsFromDisk;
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

  // `ready` completes once the watch is registered, or once it fails to be.
  const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
    const directory = pathService.dirname(filePath);
    const fileName = pathService.basename(filePath);
    const resolvedFilePath = pathService.resolve(filePath);
    return Stream.unwrap(
      Effect.gen(function* () {
        const retry = yield* Deferred.isDone(ready);
        const registered = yield* Deferred.make<void>();
        const events = fs
          .watch(directory, {
            onReady: () => {
              if (retry) savedRevision = undefined;
              Deferred.doneUnsafe(ready, Exit.void);
              Deferred.doneUnsafe(registered, Exit.void);
            },
          })
          .pipe(
            Stream.filter(
              (event) =>
                event.path === fileName ||
                event.path === filePath ||
                pathService.resolve(directory, event.path) === resolvedFilePath,
            ),
            Stream.as(undefined),
            Stream.ensuring(Deferred.succeed(ready, undefined)),
          );
        // A watch gap may hide both edits and symlink repoints. Recheck once armed again.
        return retry
          ? Stream.merge(events, Stream.fromEffect(Deferred.await(registered)), {
              haltStrategy: "left",
            })
          : events;
      }),
    ).pipe(
      Stream.ignoreCause({ log: true }),
      Stream.repeat(
        Schedule.exponential("1 second").pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Duration.min(duration, Duration.seconds(60))),
          ),
        ),
      ),
    );
  };

  // A directory watch follows the directory's inode, so when the target's
  // directory is renamed away and another takes its path, watch the new one.
  const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
    watchDirectoryReplacements(
      (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
      Stream.unwrap(
        Effect.gen(function* () {
          const registered = yield* Deferred.make<void>();
          return Stream.merge(
            watchFileChanges(linkTargetPath, registered),
            // Startup reloads once ready. Later watches trigger their own reload.
            Stream.fromEffect(
              Deferred.await(registered).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ).pipe(
              Stream.filter((completedStartup) => !completedStartup),
              Stream.as(undefined),
            ),
          );
        }),
      ),
    );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Watch symlink targets' directories for rewrites; re-resolve link changes to follow repointing.
    const watchLinkTarget = Effect.gen(function* () {
      const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
      if (linkTargetPath === pathService.resolve(settingsPath)) {
        return Option.none<string>();
      }
      yield* fs
        .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
        .pipe(Effect.ignore({ log: true }));
      return Option.some(linkTargetPath);
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    const settingsReady = yield* Deferred.make<void>();
    const linkTargetReady = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const [settingsEvents, resolveEvents] = yield* watchFileChanges(
        settingsPath,
        settingsReady,
      ).pipe(Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }));
      // Buffer settings path changes while resolving the first target.
      const linkTargetEvents = Stream.fromEffect(
        Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
      ).pipe(
        Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () =>
              Stream.fromEffect(Deferred.succeed(linkTargetReady, undefined)).pipe(Stream.drain),
            onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, linkTargetReady),
          }),
        ),
      );

      // Saves emit multiple events; fs.watch may fire before content is flushed.
      yield* Stream.merge(settingsEvents, linkTargetEvents).pipe(
        Stream.debounce(Duration.millis(100)),
        Stream.runForEach(() => revalidateAndEmitSafely),
      );
    }).pipe(
      Effect.scoped,
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(linkTargetReady, undefined)),
      Effect.forkIn(watcherScope),
    );
    // Edits made once `start` returns must reach a registered watch.
    yield* Deferred.await(linkTargetReady);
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

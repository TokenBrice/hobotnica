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
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  resolveProviderInstanceEnabled,
  ResponseStreamingMode,
  ServerSettings,
  ServerSettingsError,
  TrimmedNonEmptyString,
  VOICE_DEFAULT_BASE_URL,
  VOICE_DEFAULT_MODEL,
  VoiceDeviceId,
  VoiceLanguage,
  VoiceLocalSttBaseUrl,
  VoiceLocalSttModel,
  VoiceSettings,
  globalIdleCompaction,
  isValidLoopbackSttBaseUrl,
  withIdleCompaction,
} from "@hobotnica/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type * as SqlClient from "effect/sql/SqlClient";
import { fromJsonStringPretty, fromLenientJson } from "@hobotnica/shared/schemaJson";
import {
  deriveLegacyProjectOverrides,
  enforceVoiceCleanupConsent,
} from "@hobotnica/shared/serverSettings";

import * as ServerConfig from "../config.ts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import type * as ServerSecretStore from "../security/ServerSecretStore.ts";
import {
  KNOWN_PROVIDER_DRIVER_KINDS,
  KNOWN_SOURCE_CONTROL_HOST_KINDS,
  SECRET_REDACTED,
  mapSettingsSecrets,
  type SettingsSecret,
} from "../settingsSecrets.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "../sourceControl/sourceControlHostSecrets.ts";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
export const encodeServerSettingsJson = Schema.encodeUnknownEffect(
  fromJsonStringPretty(ServerSettings),
);
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();

// Conflicting flags resolve to false to preserve user disables.
export const foldProviderInstanceEnabledFlags = (settings: ServerSettings): ServerSettings => {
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
export const stripUnknownSettingsSecrets = (settings: ServerSettings): ServerSettings => {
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

export const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map(foldProviderInstanceEnabledFlags),
    Effect.map(stripUnknownSettingsSecrets),
    Effect.map(enforceVoiceCleanupConsent),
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

// Older servers saved voice values that the current rules reject. Replace only those on load, so
// one of them cannot reset all settings.
const persistedVoiceValue = <A extends string | null>(
  current: Schema.Codec<A, A>,
  retired: Schema.Codec<string, string>,
  fallback: A,
) => {
  const isCurrent = Schema.is(current);
  return Schema.Union([current, retired]).pipe(
    Schema.decodeTo(
      Schema.toType(current),
      SchemaTransformation.transform<A, A | string>({
        decode: (value) => (isCurrent(value) ? value : fallback),
        encode: (value) => value,
      }),
    ),
  );
};
const PersistedVoiceSettings = Schema.Struct({
  ...VoiceSettings.fields,
  deviceId: persistedVoiceValue(
    Schema.NullOr(VoiceDeviceId),
    TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    null,
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  language: persistedVoiceValue(
    VoiceLanguage,
    TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
    "auto",
  ).pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
  local: Schema.Struct({
    baseUrl: persistedVoiceValue(
      VoiceLocalSttBaseUrl,
      TrimmedNonEmptyString.check(
        Schema.isMaxLength(2048),
        Schema.makeFilter((url) => isValidLoopbackSttBaseUrl(url.replace(/:0+(?=\/|$)/, ""))),
      ),
      VOICE_DEFAULT_BASE_URL,
    ).pipe(Schema.withDecodingDefault(Effect.succeed(VOICE_DEFAULT_BASE_URL))),
    model: persistedVoiceValue(
      VoiceLocalSttModel,
      TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      VOICE_DEFAULT_MODEL,
    ).pipe(Schema.withDecodingDefault(Effect.succeed(VOICE_DEFAULT_MODEL))),
    finalPass: Schema.Struct({
      enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
      baseUrl: persistedVoiceValue(
        Schema.NullOr(VoiceLocalSttBaseUrl),
        TrimmedNonEmptyString.check(
          Schema.isMaxLength(2048),
          Schema.makeFilter((url) => isValidLoopbackSttBaseUrl(url.replace(/:0+(?=\/|$)/, ""))),
        ),
        null,
      ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
      model: persistedVoiceValue(
        Schema.NullOr(VoiceLocalSttModel),
        TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
        null,
      ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
      sendPrompt: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  voice: PersistedVoiceSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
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

const LegacyProviderSettings = Schema.Struct({
  providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

// Parse once and decode both current and legacy schemas from the parsed value.
const decodeSettingsFileJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodePersistedServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);
const decodeLegacyProviderSettingsExit = Schema.decodeUnknownExit(LegacyProviderSettings);

const LEGACY_VOICE_DEFAULT_MODEL = "mistralai/Voxtral-Mini-4B-Realtime-2602";

function hasImplicitLegacyVoiceModel(parsed: unknown): boolean {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const voice = (parsed as Record<string, unknown>).voice;
  if (voice === null || typeof voice !== "object" || Array.isArray(voice)) return false;
  const voiceRecord = voice as Record<string, unknown>;
  const local = voiceRecord.local;
  const localRecord =
    local !== null && typeof local === "object" && !Array.isArray(local)
      ? (local as Record<string, unknown>)
      : undefined;
  const configured =
    voiceRecord.enabled === true ||
    (localRecord !== undefined && typeof localRecord.baseUrl === "string");
  return configured && (localRecord === undefined || !Object.hasOwn(localRecord, "model"));
}

/**
 * A settings file as the server reads it: its settings, or the defaults when the file or its
 * legacy fields are rejected, with the cause. Pure, so the CLI reads files as the server does.
 */
function decodeSettingsFile(raw: string) {
  const parsed = decodeSettingsFileJsonExit(raw);
  const decoded = Exit.isFailure(parsed) ? parsed : decodePersistedServerSettingsExit(parsed.value);
  const legacy = Exit.isFailure(parsed) ? parsed : decodeLegacyProviderSettingsExit(parsed.value);
  const failure = Exit.isFailure(decoded)
    ? decoded.cause
    : Exit.isFailure(legacy)
      ? legacy.cause
      : undefined;
  const migratedVoiceDefault =
    Exit.isSuccess(parsed) &&
    Exit.isSuccess(decoded) &&
    failure === undefined &&
    hasImplicitLegacyVoiceModel(parsed.value);
  const decodedSettings =
    Exit.isSuccess(decoded) && failure === undefined
      ? migratedVoiceDefault
        ? {
            ...decoded.value,
            voice: {
              ...decoded.value.voice,
              local: { ...decoded.value.voice.local, model: LEGACY_VOICE_DEFAULT_MODEL },
            },
          }
        : decoded.value
      : undefined;
  const settings: ServerSettings =
    decodedSettings !== undefined
      ? enforceVoiceCleanupConsent(decodedSettings)
      : // The file may hold choices we can no longer read, so opt-in behaviour stays off.
        {
          ...DEFAULT_SERVER_SETTINGS,
          continueThreadsAfterServerUpdate: false,
          enableAgentBrowserAccess: false,
          defaultRuntimeMode: "approval-required",
        };
  return {
    settings,
    legacy: Exit.isSuccess(legacy) ? legacy.value : undefined,
    failure,
    migratedVoiceDefault,
  };
}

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

export function stripDefaultServerSettings(
  current: unknown,
  defaults: unknown,
): unknown | undefined {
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

    // Keep voice.local.model explicit whenever voice is configured so future default-model
    // changes cannot silently switch existing installations.
    const currentVoice = currentRecord.voice;
    const defaultVoice = defaultsRecord.voice;
    if (
      currentVoice !== null &&
      typeof currentVoice === "object" &&
      !Array.isArray(currentVoice) &&
      defaultVoice !== null &&
      typeof defaultVoice === "object" &&
      !Array.isArray(defaultVoice) &&
      next.voice !== null &&
      typeof next.voice === "object" &&
      !Array.isArray(next.voice)
    ) {
      const voiceRecord = currentVoice as Record<string, unknown>;
      const defaultVoiceRecord = defaultVoice as Record<string, unknown>;
      const local = voiceRecord.local as Record<string, unknown> | undefined;
      const defaultLocal = defaultVoiceRecord.local as Record<string, unknown> | undefined;
      if (
        local &&
        typeof local.model === "string" &&
        (voiceRecord.enabled === true || local.baseUrl !== defaultLocal?.baseUrl)
      ) {
        const nextVoice = next.voice as Record<string, unknown>;
        const nextLocal =
          nextVoice.local !== null &&
          typeof nextVoice.local === "object" &&
          !Array.isArray(nextVoice.local)
            ? (nextVoice.local as Record<string, unknown>)
            : {};
        next.voice = { ...nextVoice, local: { ...nextLocal, model: local.model } };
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

export class SettingsFileConflictError extends Schema.TaggedError<SettingsFileConflictError>()(
  "SettingsFileConflictError",
  {},
) {
  override get message(): string {
    return "settings.json changed on disk while this update was being saved. Try again.";
  }
}

const isSettingsFileConflictError = Schema.is(SettingsFileConflictError);

export interface SettingsSnapshot {
  readonly settings: ServerSettings;
  readonly legacyGitHubMigrationError: ServerSettingsError | undefined;
}

const moveInlineSettingsSecrets = Effect.fn("serverSettings.moveInlineSettingsSecrets")(function* (
  secretStore: ServerSecretStore.ServerSecretStore["Service"],
  settings: ServerSettings,
) {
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
    const stored = yield* secretStore.set(secret.secretName, textEncoder.encode(secret.value)).pipe(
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
    secret.sensitive && !secret.redacted && secret.value.length > 0 && moved.has(secret.secretName)
      ? { value: "", redacted: true }
      : secret,
  );
});

export interface LoadSettingsFromDiskOptions {
  readonly settingsPath: string;
  readonly sql: SqlClient.SqlClient;
  readonly secretStore: ServerSecretStore.ServerSecretStore["Service"];
  readonly readConfigExists: Effect.Effect<boolean, ServerSettingsError>;
  readonly readRawConfig: Effect.Effect<string, ServerSettingsError>;
  readonly changedSinceLoad: Effect.Effect<boolean, ServerSettingsError>;
  readonly writeSettingsAtomically: (
    settings: ServerSettings,
    onCommit?: (contents: string, info: FileSystem.File.Info | undefined) => void,
  ) => Effect.Effect<void, ServerSettingsError>;
  readonly getLastValid: () => SettingsSnapshot | undefined;
  readonly setLastValid: (snapshot: SettingsSnapshot) => void;
  readonly setLoadedContents: (contents: string | undefined) => void;
}

export const loadAndMigrateSettingsFromDisk = Effect.fn("serverSettings.loadSettingsFromDisk")(
  function* (options: LoadSettingsFromDiskOptions) {
    const {
      settingsPath,
      sql,
      secretStore,
      readConfigExists,
      readRawConfig,
      changedSinceLoad,
      writeSettingsAtomically,
      getLastValid,
      setLastValid,
      setLoadedContents,
    } = options;
    let settings = DEFAULT_SERVER_SETTINGS;
    let legacyProviders: Readonly<Record<string, unknown>> | undefined;
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let migratedVoiceDefault = false;
    let parseFailure = Option.none<unknown>();
    let legacyGitHubMigrationError: ServerSettingsError | undefined;

    setLoadedContents(undefined);
    if (yield* readConfigExists) {
      const rawContents = yield* readRawConfig;
      setLoadedContents(rawContents);
      const file = decodeSettingsFile(rawContents);
      migratedVoiceDefault = file.migratedVoiceDefault;
      const lastValid = getLastValid();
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
    const migrated = canRewrite
      ? yield* moveInlineSettingsSecrets(secretStore, sanitized)
      : sanitized;
    let migrationPostponed = false;
    if (
      canRewrite &&
      (migrated !== loaded ||
        legacyProviders !== undefined ||
        hasLegacySourceControl ||
        migratedVoiceDefault)
    ) {
      // The legacy file and secrets stay usable, so the next load migrates the newer edit.
      if (yield* changedSinceLoad) {
        migrationPostponed = true;
        yield* Effect.logWarning("settings.json changed on disk, postponing its migration", {
          path: settingsPath,
        });
      } else {
        const migratedOnDisk = yield* writeSettingsAtomically(migrated, (contents) => {
          setLoadedContents(contents);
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
    if (settingsFileTrusted) setLastValid({ settings: migrated, legacyGitHubMigrationError });
    return {
      settings: migrated,
      parseFailure,
      legacyGitHubMigrationError,
      migratedSecrets: migrated !== sanitized || sourceControlMigration.secretMoves.length > 0,
      migrationPostponed,
    };
  },
);

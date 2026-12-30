import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  globalIdleCompaction,
  isProviderAvailable,
  isUnconfiguredDefaultInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  textGeneratorForSelection,
  isProviderTextGenerationCapable,
  type ModelSelection,
  type ProjectId,
  ProjectSettingsOverrides,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  withIdleCompaction,
} from "@hobotnica/contracts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { deepMerge } from "./Struct.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection, readCustomModelEntries } from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

// Only observability: a value the server migrates on load elsewhere in the file must not drop it.
const ServerObservabilitySettingsJson = fromLenientJson(
  Schema.Struct({ observability: ServerSettings.fields.observability }),
);
const decodeServerObservabilitySettingsJson = Schema.decodeUnknownOption(
  ServerObservabilitySettingsJson,
);

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  const generator = textGeneratorForSelection(settings, selection.instanceId);
  if (generator !== undefined) return generator.enabled;
  const instanceConfig = Object.hasOwn(settings.providerInstances, selection.instanceId)
    ? settings.providerInstances[selection.instanceId]
    : undefined;
  if (instanceConfig !== undefined) {
    return resolveProviderInstanceEnabled(instanceConfig);
  }

  return isUnconfiguredDefaultInstanceEnabled(selection.instanceId);
}

const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "muse",
  "pi",
  "opencode",
  "antigravity",
].map((driver) => ProviderDriverKind.make(driver));

/** Configured instances come after every default instance, so they only win when no default qualifies. */
export function fallbackTextGenerationModelSelection(
  providerInstances: ServerSettings["providerInstances"],
  isEnabled: (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: string) => boolean,
  options?: { readonly defaultModelSelection?: ModelSelection | null },
): ModelSelection | null {
  const threadDefault = options?.defaultModelSelection;
  // The thread default's custom model wins on its instance; the driver default still serves when that model is unusable.
  const selectionsFor = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const config = providerInstances[instanceId]?.config as { customModels?: unknown } | undefined;
    const driverDefault = { instanceId, model: defaultTextGenerationModel(driver) };
    return threadDefault?.instanceId === instanceId &&
      readCustomModelEntries(config?.customModels).some(
        (entry) => entry.slug === threadDefault.model,
      )
      ? [threadDefault, driverDefault]
      : [driverDefault];
  };
  const candidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...Object.entries(providerInstances).flatMap(([instanceId, instance]) =>
      TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
        ? [[ProviderInstanceId.make(instanceId), instance.driver] as const]
        : [],
    ),
  ];
  for (const [instanceId, driver] of candidates) {
    for (const selection of selectionsFor(instanceId, driver)) {
      if (isEnabled(instanceId, driver, selection.model)) return selection;
    }
  }
  return null;
}

function defaultTextGenerationModel(driver: ProviderDriverKind): string {
  return (
    DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_TEXT_GENERATION_MODEL
  );
}

/** A text generator, or a provider whose snapshot can generate text; no snapshots trusts settings. */
function isTextGenerationTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  if (providers === undefined || textGeneratorForSelection(settings, instanceId) !== undefined) {
    return true;
  }
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return (
    provider?.enabled === true &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
  );
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;
  return selection &&
    resolveTextGenerationSelectionEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpLogsUrl: string | undefined;
}

function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
    otlpLogsUrl: normalizePersistedServerSettingString(input.observability?.otlpLogsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerObservabilitySettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }
  return Object.fromEntries(next);
}

// Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key.
const byHost = (tokens: unknown) =>
  Object.fromEntries(
    Object.entries(Predicate.isObject(tokens) ? tokens : {}).map(([host, token]) => [
      host.trim().toLowerCase(),
      token,
    ]),
  );

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

function pickOverrideKeys(entry: ProjectSettingsOverrides | undefined, known: boolean) {
  return Object.fromEntries(
    Object.entries<unknown>(entry ?? {}).filter(
      ([key]) => knownProjectOverrideKeys.has(key) === known,
    ),
  );
}

// Older clients omit providerInstances during whole-entry replacement; preserve it to avoid wiping overrides.
function mergeProjectSettingsOverridesPatch(
  current: Readonly<Record<string, ProjectSettingsOverrides>>,
  patch: Readonly<Record<string, ProjectSettingsOverrides | null>>,
): Record<string, ProjectSettingsOverrides> {
  const next = new Map(Object.entries(current));
  for (const [projectId, entry] of Object.entries(patch)) {
    if (entry === null) {
      next.delete(projectId);
      continue;
    }
    const storedProviderInstances = current[projectId]?.providerInstances;
    next.set(projectId, {
      // Preserve downgraded storage, but reject new unknown writes so clients can detect unsupported settings.
      ...pickOverrideKeys(current[projectId], false),
      ...pickOverrideKeys(entry, true),
      ...(Object.hasOwn(entry, "providerInstances") || storedProviderInstances === undefined
        ? {}
        : { providerInstances: storedProviderInstances }),
    });
  }
  return Object.fromEntries(next);
}

export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }
    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }
    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }
  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

type VoiceCleanupSettings = ServerSettings["voice"]["cleanup"];

function parseConsentMs(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function voiceCleanupRecipientSignature(
  settings: Pick<ServerSettings, "textGenerators" | "providerInstances">,
  selection: VoiceCleanupSettings["modelSelection"],
): string | null {
  if (!selection) return null;
  const instanceId = selection.instanceId;
  const textGen = Object.hasOwn(settings.textGenerators, instanceId)
    ? settings.textGenerators[instanceId]
    : undefined;
  const provider = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  const providerConfig = Predicate.isObject(provider?.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  const providerEndpoint = providerConfig
    ? [providerConfig.baseUrl, providerConfig.apiBaseUrl, providerConfig.endpoint]
        .filter((value): value is string => typeof value === "string")
        .join("|")
    : "";
  return JSON.stringify([
    instanceId,
    selection.model,
    textGen ? [textGen.kind, textGen.baseUrl] : null,
    provider ? [provider.driver, providerEndpoint] : null,
  ]);
}

// Consent names one recipient (instance, model, and backing endpoint), so it never carries over.
function mergeVoiceCleanupPatch(
  currentSettings: Pick<ServerSettings, "voice" | "textGenerators" | "providerInstances">,
  nextEndpoints: Pick<ServerSettings, "textGenerators" | "providerInstances">,
  patch: NonNullable<ServerSettingsPatch["voice"]>["cleanup"],
): VoiceCleanupSettings {
  const current = currentSettings.voice.cleanup;
  const next = patch === undefined ? current : { ...current, ...patch };
  const recipientChanged =
    voiceCleanupRecipientSignature(nextEndpoints, next.modelSelection) !==
    voiceCleanupRecipientSignature(currentSettings, current.modelSelection);
  const nextMs = parseConsentMs(patch?.consentedAt);
  const currentMs = parseConsentMs(current.consentedAt);
  const freshConsent =
    nextMs !== null &&
    patch?.consentedAt !== current.consentedAt &&
    (currentMs === null || nextMs > currentMs);
  if (recipientChanged && !freshConsent) {
    return { ...next, enabled: false, consentedAt: null };
  }
  if (patch?.consentedAt !== undefined && patch.consentedAt !== null && nextMs === null) {
    return { ...next, enabled: false, consentedAt: null };
  }
  return next;
}

/** Cleanup sends transcripts to a model, so it stays off without a chosen model and consent. */
export function enforceVoiceCleanupConsent<S extends Pick<ServerSettings, "voice">>(
  settings: S,
): S {
  const { cleanup } = settings.voice;
  const validConsent = parseConsentMs(cleanup.consentedAt) !== null;
  if (!cleanup.enabled || (cleanup.modelSelection && validConsent)) {
    if (cleanup.consentedAt !== null && !validConsent) {
      return {
        ...settings,
        voice: { ...settings.voice, cleanup: { ...cleanup, enabled: false, consentedAt: null } },
      };
    }
    return settings;
  }
  return {
    ...settings,
    voice: {
      ...settings.voice,
      cleanup: {
        ...cleanup,
        enabled: false,
        ...(validConsent ? {} : { consentedAt: null }),
      },
    },
  };
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings {
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    migrateModelPreferences,
    setModelFavorites,
    setModelsHidden,
    setProviderModelOrder,
    providerModelPreferences,
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    textGenerators: textGeneratorsPatch,
    sourceControlHosts: sourceControlHostsPatch,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    voice: voicePatch,
    ...patchForMerge
  } = patch;
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(providerHealthRefreshInterval !== undefined
              ? { providerHealthRefreshInterval }
              : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(providerHealthRefreshInterval !== undefined
                ? { providerHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;
  const favorites =
    setModelFavorites?.reduce(
      (current, change) => {
        const exists = current.some(
          (favorite) => favorite.provider === change.provider && favorite.model === change.model,
        );
        if (change.favorite) {
          if (!exists) current.push({ provider: change.provider, model: change.model });
          return current;
        }
        return current.filter(
          (favorite) => favorite.provider !== change.provider || favorite.model !== change.model,
        );
      },
      [...(initialFavorites ?? [])],
    ) ?? initialFavorites;
  const initialModelPreferences =
    providerModelPreferences ??
    current.providerModelPreferences ??
    migrateModelPreferences?.providerModelPreferences ??
    null;
  let nextModelPreferences = initialModelPreferences;
  if (setModelsHidden?.length) {
    const updated = { ...initialModelPreferences };
    for (const change of setModelsHidden) {
      const preferences = (Object.hasOwn(updated, change.provider)
        ? updated[change.provider]
        : undefined) ?? {
        hiddenModels: [],
        modelOrder: [],
      };
      const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);
      if (change.hidden) hiddenModels.push(change.model);
      updated[change.provider] = { ...preferences, hiddenModels };
    }
    nextModelPreferences = updated;
  }
  if (setProviderModelOrder) {
    const preferences = nextModelPreferences?.[setProviderModelOrder.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    nextModelPreferences = {
      ...nextModelPreferences,
      [setProviderModelOrder.provider]: {
        ...preferences,
        modelOrder: [...setProviderModelOrder.modelOrder],
      },
    };
  }
  const nextTextGenerators =
    textGeneratorsPatch !== undefined
      ? mergeSettingsEntries(current.textGenerators, textGeneratorsPatch)
      : current.textGenerators;
  const nextProviderInstances =
    patch.providerInstances !== undefined ? patch.providerInstances : current.providerInstances;
  const nextVoiceCleanup = mergeVoiceCleanupPatch(
    current,
    { textGenerators: nextTextGenerators, providerInstances: nextProviderInstances },
    voicePatch?.cleanup,
  );
  const next = deepMerge(current, patchForMerge);
  const nextWithReplacementsBase = {
    ...next,
    voice:
      voicePatch === undefined && nextVoiceCleanup === current.voice.cleanup
        ? current.voice
        : {
            ...current.voice,
            ...voicePatch,
            local: {
              ...current.voice.local,
              ...voicePatch?.local,
              finalPass: {
                ...current.voice.local.finalPass,
                ...voicePatch?.local?.finalPass,
              },
            },
            cleanup: nextVoiceCleanup,
          },
    favorites,
    providerModelPreferences: nextModelPreferences,
    ...(worktreeCleanupPatch === undefined
      ? {}
      : {
          worktreeCleanup:
            worktreeCleanupPatch?.mode === "custom"
              ? {
                  mode: "custom" as const,
                  rules: {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...(current.worktreeCleanup?.mode === "custom"
                      ? current.worktreeCleanup.rules
                      : {}),
                    ...worktreeCleanupPatch.rules,
                  },
                }
              : worktreeCleanupPatch,
        }),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            ...(backgroundActivity.overrides !== undefined
              ? { overrides: backgroundActivity.overrides }
              : {}),
          },
        }
      : { backgroundActivity: currentBackgroundActivity }),
    ...(backgroundActivity === undefined && backgroundActivityPatch !== undefined
      ? { backgroundActivity: backgroundActivityPatch }
      : {}),
    ...(patch.providerInstances !== undefined
      ? { providerInstances: patch.providerInstances }
      : {}),
    ...(patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
      ? {
          previousWorktreesDirectories: [
            ...current.previousWorktreesDirectories.filter(
              (directory) => directory !== patch.worktreesDirectory,
            ),
            ...(current.worktreesDirectory !== "" &&
            !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
              ? [current.worktreesDirectory]
              : []),
          ],
        }
      : {}),
    // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
    ...(sourceControlHostsPatch !== undefined
      ? {
          sourceControlHosts: {
            ...current.sourceControlHosts,
            ...Object.fromEntries(
              Object.entries(sourceControlHostsPatch).map(([kind, fields]) => {
                const saved = current.sourceControlHosts[kind];
                return [
                  kind,
                  {
                    ...saved,
                    ...fields,
                    // Older clients send the whole token map; a host missing from it keeps its saved
                    // token. An empty map still clears them all.
                    ...(Predicate.isObject(fields.tokens) && Object.keys(fields.tokens).length > 0
                      ? {
                          tokens: {
                            ...byHost(saved?.tokens),
                            ...byHost(fields.tokens),
                          },
                        }
                      : {}),
                  },
                ];
              }),
            ),
          },
        }
      : {}),
    ...(projectSettingsOverridesPatch !== undefined
      ? {
          projectSettingsOverrides: Object.fromEntries(
            Object.entries(
              mergeProjectSettingsOverridesPatch(
                current.projectSettingsOverrides,
                projectSettingsOverridesPatch,
              ),
            ).filter(([, entry]) => Object.keys(entry).length > 0),
          ),
        }
      : {}),
    ...(patch.defaultModelSelection !== undefined
      ? { defaultModelSelection: patch.defaultModelSelection }
      : {}),
    ...(patch.fallbackModelSelection !== undefined
      ? { fallbackModelSelection: patch.fallbackModelSelection }
      : {}),
    ...(patch.quotaFailoverChain !== undefined
      ? { quotaFailoverChain: patch.quotaFailoverChain }
      : {}),
    ...(patch.defaultProjectScripts !== undefined
      ? { defaultProjectScripts: patch.defaultProjectScripts }
      : {}),
    ...(textGeneratorsPatch !== undefined ? { textGenerators: nextTextGenerators } : {}),
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
  };
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const nextWithReplacements = {
    ...withIdleCompaction(
      enforceVoiceCleanupConsent(nextWithReplacementsBase),
      patch.idleCompaction ?? globalIdleCompaction(current),
    ),
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };
  if (!selectionPatch) {
    return nextWithReplacements;
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
  };
}

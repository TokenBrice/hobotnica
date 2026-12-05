import type {
  WireProviderInstanceConfig,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Check, Copy, RefreshCw } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { findProviderForCanonicalKey } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  resolveProviderIdentityMeta,
  type CanonicalProviderKey,
} from "../../state/providerOptions.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { ProviderIcon } from "../ProviderIcons.tsx";
import {
  AntigravityAuthControls,
  DeepSeekConfigControls,
  DEFAULT_GLM_COMMAND_PATH,
  DEFAULT_PROVIDER_BINARY,
  GlmConfigControls,
  readProviderConfig,
} from "../ProviderInstanceConfigForm.tsx";
import { QuotasAndFailover } from "./QuotasAndFailover.tsx";
import { CANONICAL_SETTINGS_PROVIDERS } from "./shared.tsx";
import { copyWithFeedback, useTimedFeedback } from "../useTimedFeedback.ts";

const DEFAULT_GLM_INSTANCE_ID = "glm-acp";
const DEFAULT_DEEPSEEK_INSTANCE_ID = "deepseek";

// `installed: false` errors also cover unknown ACP registry agents and unsupported platforms.
const MISSING_BINARY_DIAGNOSTIC =
  /\bENOENT\b|\bnot found\b|\bnot installed\b|could not be found|not available on .*\bPATH\b|could not start .*\bCLI\b/i;

function isBinaryMissing(provider: WireProviderStatus | null): boolean {
  if (provider === null || !provider.enabled || provider.installed) return false;
  if (provider.status !== "error") return false;
  const diagnostic = (provider.unavailableReason ?? provider.message ?? "").trim();
  return diagnostic.length === 0 || MISSING_BINARY_DIAGNOSTIC.test(diagnostic);
}

function statusColorFor(provider: WireProviderStatus | null): string {
  if (provider === null || !provider.enabled || provider.status === "disabled") {
    return "var(--ink-muted)";
  }
  if (provider.status === "ready") return "var(--status-success)";
  if (provider.status === "warning" || isBinaryMissing(provider)) {
    return "var(--status-needs-you)";
  }
  if (provider.status === "error") return "var(--status-failed)";
  return "var(--ink-muted)";
}

function statusLabelFor(provider: WireProviderStatus | null): string {
  if (provider === null) return "Not configured";
  if (!provider.enabled || provider.status === "disabled") return "Disabled";
  if (isBinaryMissing(provider)) return "Not installed";
  if (provider.status === "ready") return "Ready";
  if (provider.status === "warning") return "Warning";
  return "Error";
}

function isAntigravityProvider(
  provider: WireProviderStatus | null,
  canonicalKey?: CanonicalProviderKey,
): boolean {
  if (canonicalKey === "gemini") return true;
  if (provider === null) return false;
  return (
    provider.driver.toLowerCase() === "antigravity" ||
    provider.instanceId.toLowerCase() === "antigravity"
  );
}

interface ProviderThreePartStatusProps {
  readonly provider: WireProviderStatus | null;
  readonly configuredCommandPath?: string | null;
}

function ProviderThreePartStatus({
  provider,
  configuredCommandPath,
}: ProviderThreePartStatusProps) {
  const isDisabled = provider !== null && !provider.enabled;
  const binaryText =
    provider === null
      ? "Not configured"
      : isDisabled
        ? "Disabled"
        : provider.installed
          ? "Installed"
          : "Not found";
  const binaryColor =
    provider === null || isDisabled
      ? "var(--ink-muted)"
      : provider.installed
        ? "var(--status-success)"
        : "var(--status-needs-you)";
  const binaryDetail =
    (provider?.installedVersion ?? provider?.version)
      ? `v${provider.installedVersion ?? provider.version}`
      : (configuredCommandPath ?? null);

  const accountStatus = provider?.auth.status ?? null;
  const accountLabel =
    accountStatus === null
      ? "Not configured"
      : accountStatus === "authenticated"
        ? "Authenticated"
        : accountStatus === "unauthenticated"
          ? "Unauthenticated"
          : "Unknown";
  const accountColor =
    accountStatus === "authenticated"
      ? "var(--status-success)"
      : accountStatus === "unauthenticated"
        ? "var(--status-needs-you)"
        : "var(--ink-secondary)";
  const accountDetail = provider?.auth.email ?? provider?.auth.label ?? null;

  const modelCount = provider?.models.length ?? 0;
  const zeroModelsWarning =
    provider !== null &&
    provider.enabled &&
    provider.auth.status === "authenticated" &&
    modelCount === 0;

  return (
    <div className="mt-2.5 grid grid-cols-3 gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] p-2.5 text-2xs max-sm:grid-cols-1">
      <div className="min-w-0">
        <div className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
          Binary
        </div>
        <div className="mt-0.5 flex items-center gap-1.5">
          <span className="font-medium" style={{ color: binaryColor }}>
            {binaryText}
          </span>
          {binaryDetail ? (
            <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
              {binaryDetail}
            </span>
          ) : null}
        </div>
      </div>

      <div className="min-w-0">
        <div className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
          Account
        </div>
        <div className="mt-0.5 flex min-w-0 flex-col">
          <span className="font-medium" style={{ color: accountColor }}>
            {accountLabel}
          </span>
          {accountDetail ? (
            <span className="truncate text-2xs text-[var(--ink-secondary)]">{accountDetail}</span>
          ) : null}
        </div>
      </div>

      <div className="min-w-0">
        <div className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
          Models
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
          <span className="tabular-nums font-mono font-medium text-[var(--ink-primary)]">
            {modelCount} {modelCount === 1 ? "model" : "models"}
          </span>
          {zeroModelsWarning ? (
            <span className="rounded-full bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 text-2xs text-[var(--status-needs-you)]">
              Catalog empty
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function deepseekInstanceConflictDriver(
  instance: WireProviderInstanceConfig | undefined,
): string | null {
  if (instance === undefined || instance.driver.toLowerCase() === "deepseek") return null;
  return instance.driver;
}

function glmInstanceConflictDriver(
  instance: WireProviderInstanceConfig | undefined,
): string | null {
  if (instance === undefined || instance.driver.toLowerCase() === "acpregistry") return null;
  return instance.driver;
}

const GLM_REGISTRY_AGENT_ID = "glm-acp-agent";
const GLM_EXECUTABLE_PATTERN = /^glm(?:-acp-agent)?(?:\.exe|\.cmd)?$/iu;

/**
 * The GLM card, or an ACP Registry instance the server flavors as GLM (`isGlmAcpRegistrySettings`):
 * a local executable named `glm`/`glm-acp-agent`, else the `glm-acp-agent` registry agent. Never
 * the display name, so "OpenCode (GLM)" running `opencode` stays a plain ACP agent.
 */
function isGlmProviderCard(
  provider: WireProviderStatus | null,
  existingInstance: WireProviderInstanceConfig | undefined,
  canonicalKey: CanonicalProviderKey | undefined,
): boolean {
  if (canonicalKey !== undefined) return canonicalKey === "glm";
  const driver = existingInstance?.driver ?? provider?.driver ?? "";
  if (driver.toLowerCase() !== "acpregistry") return false;
  if (existingInstance === undefined) {
    return resolveProviderIdentityMeta(driver, provider?.instanceId).key === "glm";
  }
  const config = readProviderConfig(existingInstance.config);
  const commandPath = typeof config.commandPath === "string" ? config.commandPath.trim() : "";
  if (config.source !== "registry" || commandPath.length > 0) {
    return GLM_EXECUTABLE_PATTERN.test(commandPath.split(/[\\/]/u).pop() ?? "");
  }
  return typeof config.agentId === "string" && config.agentId.trim() === GLM_REGISTRY_AGENT_ID;
}

export interface ProvidersTabProps {
  readonly refreshingAll: boolean;
  readonly onActionError: (message: string | null) => void;
}

export function ProvidersTab({ refreshingAll, onActionError }: ProvidersTabProps) {
  const providers = useCockpitStore((state) => state.providers);
  const modelRefreshErrors = useCockpitStore((state) => state.modelRefreshErrors);
  const settings = useCockpitStore((state) => state.settings);
  const providerAuthByInstanceId = useCockpitStore((state) => state.providerAuthByInstanceId);
  const subscribeProviderAuth = useCockpitStore((state) => state.subscribeProviderAuth);
  const unsubscribeProviderAuth = useCockpitStore((state) => state.unsubscribeProviderAuth);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const updateSettings = useCockpitStore((state) => state.updateSettings);

  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [grokPathDraft, setGrokPathDraft] = useState<{ instanceId: string; value: string } | null>(
    null,
  );
  const [refreshingInstanceId, setRefreshingInstanceId] = useState<string | null>(null);
  const { feedback: copiedKey, showFeedback } = useTimedFeedback<string>(1_600);

  const canonicalRows = useMemo(
    () =>
      CANONICAL_SETTINGS_PROVIDERS.map((spec) => ({
        spec,
        provider: findProviderForCanonicalKey(providers, spec.key),
      })),
    [providers],
  );

  const matchedIds = useMemo(
    () =>
      new Set(
        canonicalRows
          .map((row) => row.provider?.instanceId)
          .filter((id): id is string => typeof id === "string"),
      ),
    [canonicalRows],
  );

  const customProviders = useMemo(
    () => providers.filter((provider) => !matchedIds.has(provider.instanceId)),
    [matchedIds, providers],
  );

  const antigravityInstanceIdsKey = useMemo(
    () =>
      providers
        .filter((provider) => isAntigravityProvider(provider))
        .map((provider) => provider.instanceId)
        .join("\u0000"),
    [providers],
  );

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribes to Antigravity auth state stream only while the Providers tab is visible
  useEffect(() => {
    const ids =
      antigravityInstanceIdsKey.length > 0 ? antigravityInstanceIdsKey.split("\u0000") : [];
    for (const id of ids) {
      subscribeProviderAuth(id);
    }
    return () => {
      for (const id of ids) {
        unsubscribeProviderAuth(id);
      }
    };
  }, [antigravityInstanceIdsKey, subscribeProviderAuth, unsubscribeProviderAuth]);

  const handleCopyLogin = (key: string, command: string) => {
    if (!command) return;
    void copyWithFeedback(command, () => showFeedback(key));
  };

  const handleRefreshOne = async (instanceId: string) => {
    if (refreshingInstanceId !== null || refreshingAll) return;
    setRefreshingInstanceId(instanceId);
    onActionError(null);
    try {
      await refreshProviders({ instanceId, fresh: true, refreshModels: true });
    } catch (error) {
      onActionError(errorMessageOf(error));
    } finally {
      setRefreshingInstanceId(null);
    }
  };

  const handleToggleProvider = async (
    toggleKey: string,
    provider: WireProviderStatus | null,
    canonicalKey?: CanonicalProviderKey,
  ) => {
    if (busyProviderId !== null) return;
    if (canonicalKey === "deepseek" || provider?.driver.toLowerCase() === "deepseek") {
      const target =
        settings?.providerInstances[provider?.instanceId ?? DEFAULT_DEEPSEEK_INSTANCE_ID];
      if (settings === null || deepseekInstanceConflictDriver(target) !== null) return;
    }
    if (canonicalKey === "glm" && provider === null) {
      const target = settings?.providerInstances[DEFAULT_GLM_INSTANCE_ID];
      if (settings === null || glmInstanceConflictDriver(target) !== null) return;
    }
    setBusyProviderId(toggleKey);
    onActionError(null);
    try {
      if (provider === null) {
        if (canonicalKey === "glm") {
          const existingInstance = settings?.providerInstances[DEFAULT_GLM_INSTANCE_ID];
          await updateSettings({
            patch: {},
            providerInstanceMutation:
              existingInstance === undefined
                ? {
                    operation: "create",
                    instanceId: DEFAULT_GLM_INSTANCE_ID,
                    instance: {
                      driver: "acpRegistry",
                      displayName: "GLM",
                      enabled: true,
                      config: {
                        source: "local",
                        commandPath: DEFAULT_GLM_COMMAND_PATH,
                      },
                    },
                  }
                : {
                    operation: "upsert",
                    instanceId: DEFAULT_GLM_INSTANCE_ID,
                    instance: { ...existingInstance, enabled: true },
                  },
          });
        } else if (canonicalKey === "gemini") {
          await updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: "antigravity",
              instance: {
                driver: "antigravity",
                displayName: "Antigravity",
                enabled: true,
              },
            },
          });
        } else if (canonicalKey === "grok") {
          const existingInstance = settings?.providerInstances.grok;
          await updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: "grok",
              instance: {
                ...existingInstance,
                driver: "grok",
                displayName: existingInstance?.displayName ?? "Grok",
                enabled: true,
              },
            },
          });
        } else if (canonicalKey === "deepseek") {
          const existingInstance = settings?.providerInstances[DEFAULT_DEEPSEEK_INSTANCE_ID];
          await updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: DEFAULT_DEEPSEEK_INSTANCE_ID,
              instance: {
                ...existingInstance,
                driver: "deepseek",
                displayName: existingInstance?.displayName ?? "DeepSeek",
                enabled: true,
              },
            },
          });
        } else {
          const driver = canonicalKey === "claude" ? "claudeAgent" : "codex";
          await updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: driver,
              instance: {
                driver,
                enabled: true,
              },
            },
          });
        }
        await refreshProviders({ fresh: true, refreshModels: true });
      } else {
        const existingConfig = settings?.providerInstances?.[provider.instanceId];
        await updateSettings({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: provider.instanceId,
            instance: {
              ...(existingConfig ?? { driver: provider.driver }),
              driver: existingConfig?.driver ?? provider.driver,
              enabled: !provider.enabled,
            },
          },
        });
        await refreshProviders({
          instanceId: provider.instanceId,
          fresh: true,
          refreshModels: true,
        });
      }
    } catch (error) {
      onActionError(errorMessageOf(error));
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleSaveGrokPath = async (
    event: FormEvent,
    provider: WireProviderStatus | null,
    cardKey: string,
  ) => {
    event.preventDefault();
    const grokId = provider?.instanceId ?? "grok";
    if (busyProviderId !== null || grokPathDraft?.instanceId !== grokId) return;

    const existingInstance = settings?.providerInstances[grokId];
    const config = { ...readProviderConfig(existingInstance?.config) };
    const binaryPath = grokPathDraft.value.trim();
    if (binaryPath) config.binaryPath = binaryPath;
    else delete config.binaryPath;

    setBusyProviderId(cardKey);
    onActionError(null);
    try {
      await updateSettings({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: grokId,
          instance: {
            ...(existingInstance ?? {
              driver: provider?.driver ?? "grok",
              displayName: provider?.displayName ?? "Grok",
              enabled: provider?.enabled ?? false,
            }),
            config,
          },
        },
      });
      await refreshProviders({ instanceId: grokId, fresh: true, refreshModels: true });
      setGrokPathDraft((draft) => (draft?.instanceId === grokId ? null : draft));
    } catch (error) {
      onActionError(errorMessageOf(error));
    } finally {
      setBusyProviderId(null);
    }
  };

  const renderProviderCard = (input: {
    readonly cardKey: string;
    readonly canonicalKey?: CanonicalProviderKey;
    readonly defaultLabel: string;
    readonly loginCommand: string;
    readonly provider: WireProviderStatus | null;
  }) => {
    const { cardKey, canonicalKey, defaultLabel, loginCommand, provider } = input;
    const isBusy = busyProviderId === cardKey;
    const isRefreshing =
      refreshingAll || (provider !== null && refreshingInstanceId === provider.instanceId);
    const displayName = provider?.displayName || defaultLabel;
    const isAntigravity = isAntigravityProvider(provider, canonicalKey);
    const isGrok = canonicalKey === "grok" || provider?.driver.toLowerCase() === "grok";
    const glmId = provider?.instanceId ?? DEFAULT_GLM_INSTANCE_ID;
    const isDeepSeek = canonicalKey === "deepseek" || provider?.driver.toLowerCase() === "deepseek";
    const grokId = provider?.instanceId ?? "grok";
    const deepseekId = provider?.instanceId ?? DEFAULT_DEEPSEEK_INSTANCE_ID;
    const instanceId =
      provider?.instanceId ??
      (canonicalKey === "glm" ? glmId : isGrok ? grokId : isDeepSeek ? deepseekId : null);
    const existingInstance =
      instanceId === null ? undefined : settings?.providerInstances[instanceId];
    const isGlm = isGlmProviderCard(provider, existingInstance, canonicalKey);
    const deepseekConflictDriver = isDeepSeek
      ? deepseekInstanceConflictDriver(existingInstance)
      : null;
    const glmConflictDriver = isGlm ? glmInstanceConflictDriver(existingInstance) : null;
    const toggleBlocked =
      (isDeepSeek && (settings === null || deepseekConflictDriver !== null)) ||
      (isGlm && (settings === null || glmConflictDriver !== null));
    const rawConfig = readProviderConfig(existingInstance?.config);
    const savedGrokPath = typeof rawConfig.binaryPath === "string" ? rawConfig.binaryPath : "";
    const grokPath = grokPathDraft?.instanceId === grokId ? grokPathDraft.value : savedGrokPath;
    const configuredCommandPath =
      [rawConfig.commandPath, rawConfig.binaryPath].find(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      ) ?? null;
    const diagnosticText = provider?.unavailableReason ?? provider?.message ?? null;
    const modelRefreshError =
      provider === null
        ? null
        : (modelRefreshErrors[provider.instanceId] ?? provider.modelRefreshError ?? null);
    const binaryMissing = isBinaryMissing(provider);
    const binaryKey = isGrok ? "grok" : isDeepSeek ? "deepseek" : isGlm ? "glm" : canonicalKey;
    const expectedBinary =
      configuredCommandPath ?? (binaryKey ? DEFAULT_PROVIDER_BINARY[binaryKey] : null);
    const binaryIsPath = expectedBinary !== null && /[/\\]/.test(expectedBinary);
    const showCliLoginChip =
      !binaryMissing &&
      loginCommand.length > 0 &&
      (provider === null || provider.auth.status !== "authenticated");

    return (
      <li
        key={cardKey}
        data-provider-card={cardKey}
        className="rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 text-xs shadow-[var(--edge-light)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ProviderIcon
              provider={isGlm ? "glm" : (provider?.driver ?? canonicalKey ?? cardKey)}
              providerName={displayName}
              size={16}
              colored
            />
            <span className="truncate font-semibold text-[var(--ink-primary)]">{displayName}</span>
            {provider?.version ? (
              <span className="tabular-nums rounded-full bg-[var(--surface-chip)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-muted)]">
                v{provider.version}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-2xs font-medium"
              style={{ color: statusColorFor(provider) }}
            >
              {statusLabelFor(provider)}
            </span>
            {provider !== null ? (
              <button
                type="button"
                disabled={isRefreshing}
                onClick={() => void handleRefreshOne(provider.instanceId)}
                aria-label={`Refresh ${provider.displayName || provider.instanceId}`}
                className="inline-flex cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            ) : null}
            <button
              type="button"
              disabled={isBusy || toggleBlocked}
              onClick={() => void handleToggleProvider(cardKey, provider, canonicalKey)}
              className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isBusy
                ? "..."
                : provider === null
                  ? "Enable"
                  : provider.enabled
                    ? "Disable"
                    : "Enable"}
            </button>
          </div>
        </div>

        <ProviderThreePartStatus
          provider={provider}
          configuredCommandPath={configuredCommandPath}
        />

        {showCliLoginChip ? (
          <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-2 text-2xs text-[var(--ink-secondary)]">
            <span>Sign in via terminal CLI:</span>
            <button
              type="button"
              onClick={() => handleCopyLogin(cardKey, loginCommand)}
              aria-label={`Copy ${displayName} login command`}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1 font-mono text-2xs text-[var(--ink-primary)] transition-colors hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-hover)]"
            >
              <span>{loginCommand}</span>
              {copiedKey === cardKey ? (
                <Check className="h-3 w-3 text-[var(--status-success)]" />
              ) : (
                <Copy className="h-3 w-3 text-[var(--ink-muted)]" />
              )}
            </button>
          </div>
        ) : null}

        {isAntigravity && provider !== null ? (
          <AntigravityAuthControls
            instanceId={provider.instanceId}
            provider={provider}
            authState={providerAuthByInstanceId[provider.instanceId] ?? null}
          />
        ) : null}

        {isGlm ? (
          <GlmConfigControls
            key={glmId}
            glmId={glmId}
            provider={provider}
            existingInstance={existingInstance}
            settingsLoaded={settings !== null}
            conflictDriver={glmConflictDriver}
            pending={busyProviderId !== null}
            onPendingChange={(next) => setBusyProviderId(next ? cardKey : null)}
          />
        ) : null}

        {isDeepSeek ? (
          <DeepSeekConfigControls
            key={deepseekId}
            deepseekId={deepseekId}
            provider={provider}
            existingInstance={existingInstance}
            settingsLoaded={settings !== null}
            conflictDriver={deepseekConflictDriver}
            pending={busyProviderId !== null}
            onPendingChange={(next) => setBusyProviderId(next ? cardKey : null)}
          />
        ) : null}

        {isGrok ? (
          <form
            onSubmit={(event) => void handleSaveGrokPath(event, provider, cardKey)}
            className="mt-2.5 flex items-end gap-2 border-t border-[var(--hairline-subtle)] pt-2.5"
          >
            <label className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-2xs font-medium text-[var(--ink-muted)]">Binary path</span>
              <input
                type="text"
                value={grokPath}
                readOnly={isBusy}
                onChange={(event) =>
                  setGrokPathDraft({ instanceId: grokId, value: event.target.value })
                }
                placeholder={DEFAULT_PROVIDER_BINARY.grok}
                className="min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busyProviderId !== null || grokPath.trim() === savedGrokPath}
              className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              Save
            </button>
          </form>
        ) : null}

        {binaryMissing || (diagnosticText && provider?.status !== "ready") ? (
          <p
            className={`mt-2 break-words rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-2xs ${
              provider?.status === "error" && !binaryMissing
                ? "text-[var(--status-failed)]"
                : "text-[var(--ink-secondary)]"
            }`}
          >
            {diagnosticText}
            {diagnosticText && binaryMissing ? " " : null}
            {binaryMissing ? (
              <span className={`block text-[var(--ink-muted)] ${diagnosticText ? "mt-1" : ""}`}>
                {binaryIsPath ? "Check that " : "Install "}
                {expectedBinary ? (
                  <code className="font-mono text-[var(--ink-secondary)]">{expectedBinary}</code>
                ) : (
                  "the provider CLI"
                )}
                {binaryIsPath ? " exists and is executable" : null}
                {isGrok || isDeepSeek
                  ? `${binaryIsPath ? "," : ""} or set the binary path above or add it to PATH`
                  : binaryIsPath
                    ? null
                    : isGlm
                      ? " or set the executable path above"
                      : " or add it to PATH"}
                {isGlm ? ", then Save & Test." : ", then refresh."}
              </span>
            ) : null}
          </p>
        ) : null}

        {modelRefreshError !== null ? (
          <p
            role="status"
            data-model-refresh-error="true"
            className="mt-2 break-words rounded-[var(--radius-control)] bg-[var(--status-needs-you-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-needs-you)]"
          >
            Model refresh failed: {modelRefreshError}
          </p>
        ) : null}
      </li>
    );
  };

  return (
    <div className="space-y-5 text-xs">
      {settings ? (
        <QuotasAndFailover
          settings={settings}
          providers={providers}
          onActionError={onActionError}
        />
      ) : null}
      <section className="space-y-2.5">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Providers
        </h3>
        <ul className="space-y-2.5">
          {canonicalRows.map(({ spec, provider }) =>
            renderProviderCard({
              cardKey: spec.key,
              canonicalKey: spec.key,
              defaultLabel: spec.defaultLabel,
              loginCommand: spec.loginCommand,
              provider,
            }),
          )}
        </ul>
      </section>

      {customProviders.length > 0 ? (
        <section className="space-y-2.5">
          <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
            Additional Providers
          </h3>
          <ul className="space-y-2.5">
            {customProviders.map((provider) =>
              renderProviderCard({
                cardKey: provider.instanceId,
                defaultLabel: provider.displayName || provider.instanceId,
                loginCommand: "",
                provider,
              }),
            )}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

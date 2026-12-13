import type {
  WireProviderInstanceConfig,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  Check,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleOff,
  CircleX,
  Copy,
  Power,
  RefreshCw,
  Settings2,
  TriangleAlert,
} from "lucide-react";
import {
  type FormEvent,
  type MutableRefObject,
  type ReactNode,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useT, type Translator } from "../../i18n/index.ts";
import { findProviderForCanonicalKey } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  resolveProviderIdentityMeta,
  type CanonicalProviderKey,
} from "../../state/providerOptions.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { ProviderIcon } from "../ProviderIcons.tsx";
import type { ProviderSettingsTarget } from "../providerSettingsTarget.ts";
import {
  AntigravityAuthControls,
  DeepSeekConfigControls,
  DEFAULT_GLM_COMMAND_PATH,
  DEFAULT_PROVIDER_BINARY,
  GlmConfigControls,
  readProviderConfig,
} from "../ProviderInstanceConfigForm.tsx";
import { QuotasAndFailover } from "./QuotasAndFailover.tsx";
import { type ProvidersSectionId, SettingsSectionPanel } from "./settingsNav.tsx";
import { CANONICAL_SETTINGS_PROVIDERS, type SettingsTone, SettingsStamp } from "./shared.tsx";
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

function providerTone(provider: WireProviderStatus | null): SettingsTone {
  if (provider === null || !provider.enabled || provider.status === "disabled") return "muted";
  if (provider.status === "ready") return "ready";
  if (provider.status === "warning" || isBinaryMissing(provider)) return "warn";
  if (provider.status === "error") return "fail";
  return "muted";
}

function statusLabelFor(provider: WireProviderStatus | null): string {
  if (provider === null) return "Not configured";
  if (!provider.enabled || provider.status === "disabled") return "Disabled";
  if (isBinaryMissing(provider)) return "Not installed";
  if (provider.status === "ready") return "Ready";
  if (provider.status === "warning") return "Warning";
  return "Error";
}

const ICON_CLASS = "h-3.5 w-3.5 shrink-0";

/** Whole-sentence install guidance, so translations never stitch fragments around the binary. */
function installHintTemplate(input: {
  readonly binaryIsPath: boolean;
  readonly pathField: boolean;
  readonly isGlm: boolean;
}): string {
  const { binaryIsPath, pathField, isGlm } = input;
  if (binaryIsPath) {
    if (pathField) {
      return "Check that {binary} exists and is executable, or set the binary path above or add it to PATH, then refresh.";
    }
    return isGlm
      ? "Check that {binary} exists and is executable, then Save & Test."
      : "Check that {binary} exists and is executable, then refresh.";
  }
  if (pathField)
    return "Install {binary} or set the binary path above or add it to PATH, then refresh.";
  return isGlm
    ? "Install {binary} or set the executable path above, then Save & Test."
    : "Install {binary} or add it to PATH, then refresh.";
}

function renderInstallHint(t: Translator, template: string, binary: string | null): ReactNode {
  if (binary === null) return t(template, { binary: t("the provider CLI") });
  const [before = "", after = ""] = t(template, { binary: "\u0000" }).split("\u0000");
  return (
    <>
      {before}
      <code>{binary}</code>
      {after}
    </>
  );
}

function ToneGlyph({ tone, off }: { readonly tone: SettingsTone; readonly off?: boolean }) {
  if (tone === "ready") return <CircleCheck className={ICON_CLASS} aria-hidden="true" />;
  if (tone === "warn") return <TriangleAlert className={ICON_CLASS} aria-hidden="true" />;
  if (tone === "fail") return <CircleX className={ICON_CLASS} aria-hidden="true" />;
  if (off) return <CircleOff className={ICON_CLASS} aria-hidden="true" />;
  return <CircleDashed className={ICON_CLASS} aria-hidden="true" />;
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

interface ProviderSignalChainProps {
  readonly provider: WireProviderStatus | null;
  readonly configuredCommandPath?: string | null;
}

/** Binary, Account, and Models read as one chain: each stage gates the next. */
function ProviderSignalChain({ provider, configuredCommandPath }: ProviderSignalChainProps) {
  const t = useT("preferences");
  const isDisabled = provider !== null && !provider.enabled;
  const binaryText =
    provider === null
      ? "Not configured"
      : isDisabled
        ? "Disabled"
        : provider.installed
          ? "Installed"
          : "Not found";
  const binaryTone: SettingsTone =
    provider === null || isDisabled ? "muted" : provider.installed ? "ready" : "warn";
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
  const accountTone: SettingsTone =
    accountStatus === "authenticated"
      ? "ready"
      : accountStatus === "unauthenticated"
        ? "warn"
        : "muted";
  const accountDetail = provider?.auth.email ?? provider?.auth.label ?? null;

  const modelCount = provider?.models.length ?? 0;
  const zeroModelsWarning =
    provider !== null &&
    provider.enabled &&
    provider.auth.status === "authenticated" &&
    modelCount === 0;
  const modelTone: SettingsTone = zeroModelsWarning ? "warn" : modelCount > 0 ? "ready" : "muted";

  return (
    <div className="stg-chain" data-provider-chain="true">
      <div className="stg-chain-cell" data-tone={binaryTone}>
        <ToneGlyph tone={binaryTone} off={isDisabled} />
        <div className="min-w-0">
          <div className="stg-chain-label">{t("Binary")}</div>
          <div className="stg-chain-value">
            <span data-tone-text="true">{t(binaryText)}</span>
          </div>
          {binaryDetail ? <span className="stg-chain-detail">{binaryDetail}</span> : null}
        </div>
      </div>
      <div className="stg-chain-cell" data-tone={accountTone}>
        <ToneGlyph tone={accountTone} />
        <div className="min-w-0">
          <div className="stg-chain-label">{t("Account")}</div>
          <div className="stg-chain-value">
            <span data-tone-text="true">{t(accountLabel)}</span>
          </div>
          {accountDetail ? <span className="stg-chain-detail">{accountDetail}</span> : null}
        </div>
      </div>
      <div className="stg-chain-cell" data-tone={modelTone}>
        <ToneGlyph tone={modelTone} />
        <div className="min-w-0">
          <div className="stg-chain-label">{t("Models")}</div>
          <div className="stg-chain-value">
            <span className="tabular-nums font-mono">
              {t(modelCount === 1 ? "{count} model" : "{count} models", { count: modelCount })}
            </span>
            {zeroModelsWarning ? (
              <SettingsStamp tone="warn">{t("Catalog empty")}</SettingsStamp>
            ) : null}
          </div>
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
  readonly activeSection: ProvidersSectionId;
  readonly target?: ProviderSettingsTarget | null | undefined;
  readonly focusTargetRef?:
    | MutableRefObject<((target: ProviderSettingsTarget) => void) | null>
    | undefined;
  readonly onActionError: (message: string | null) => void;
}

function providerCardDomId(cardKey: string): string {
  return `settings-provider-${cardKey.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
}

export function ProvidersTab({
  refreshingAll,
  activeSection,
  target = null,
  focusTargetRef,
  onActionError,
}: ProvidersTabProps) {
  const t = useT("preferences");
  const providers = useCockpitStore((state) => state.providers);
  const modelRefreshErrors = useCockpitStore((state) => state.modelRefreshErrors);
  const settings = useCockpitStore((state) => state.settings);
  const providerAuthByInstanceId = useCockpitStore((state) => state.providerAuthByInstanceId);
  const subscribeProviderAuth = useCockpitStore((state) => state.subscribeProviderAuth);
  const unsubscribeProviderAuth = useCockpitStore((state) => state.unsubscribeProviderAuth);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const updateSettings = useCockpitStore((state) => state.updateSettings);

  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [grokPathDrafts, setGrokPathDrafts] = useState<Readonly<Record<string, string>>>({});
  const [refreshingInstanceId, setRefreshingInstanceId] = useState<string | null>(null);
  const [configOpenByCard, setConfigOpenByCard] = useState<Readonly<Record<string, boolean>>>({});
  const [manualHighlight, setManualHighlight] = useState<{
    readonly cardKey: string;
    readonly forRequestId: number | null;
  } | null>(null);
  const limitsTargetRef = useRef<HTMLDivElement | null>(null);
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

  const sharedDrivers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const provider of providers) {
      const key = provider.driver.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key));
  }, [providers]);

  const allRows = useMemo(
    () => [
      ...canonicalRows.map(({ spec, provider }) => ({
        cardKey: spec.key as string,
        label: provider?.displayName || spec.defaultLabel,
        iconKey: spec.key === "glm" ? "glm" : (provider?.driver ?? spec.key),
        provider,
      })),
      ...customProviders.map((provider) => ({
        cardKey: provider.instanceId,
        label: provider.displayName || provider.instanceId,
        iconKey: provider.driver,
        provider,
      })),
    ],
    [canonicalRows, customProviders],
  );

  const resolveTargetCardKey = (instanceId: string): string | null => {
    const exactRow =
      allRows.find((row) => row.provider?.instanceId === instanceId) ??
      allRows.find((row) => row.provider === null && row.cardKey === instanceId) ??
      allRows.find(
        (row) =>
          row.provider === null &&
          resolveProviderIdentityMeta(null, instanceId).key === row.cardKey,
      );
    return exactRow?.cardKey ?? null;
  };

  const targetRequestId = target?.requestId ?? null;
  const resolvedTargetCardKey =
    target !== null && target.section === "connections"
      ? resolveTargetCardKey(target.instanceId)
      : null;
  const highlightedCardKey =
    manualHighlight !== null && manualHighlight.forRequestId === targetRequestId
      ? manualHighlight.cardKey
      : resolvedTargetCardKey;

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
    const draftValue = grokPathDrafts[grokId];
    if (busyProviderId !== null || draftValue === undefined) return;

    const existingInstance = settings?.providerInstances[grokId];
    const config = { ...readProviderConfig(existingInstance?.config) };
    const binaryPath = draftValue.trim();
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
      setGrokPathDrafts((current) => {
        if (!(grokId in current)) return current;
        const { [grokId]: _saved, ...rest } = current;
        return rest;
      });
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
    const grokPath = grokPathDrafts[grokId] ?? savedGrokPath;
    const isSharedDriver = provider !== null && sharedDrivers.has(provider.driver.toLowerCase());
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

    const tone = providerTone(provider);
    const hasConfig = isGrok || isGlm || isDeepSeek;
    const configConflict = glmConflictDriver !== null || deepseekConflictDriver !== null;
    const configNeedsAttention =
      configConflict || (provider !== null && provider.enabled && provider.status !== "ready");
    const configOpen = configOpenByCard[cardKey] ?? configNeedsAttention;
    const configPanelId = `${providerCardDomId(cardKey)}-config`;
    const configHint = isGrok
      ? savedGrokPath.length > 0
        ? savedGrokPath
        : t("Binary path")
      : isGlm
        ? t("API key, executable, limits")
        : t("API key, binary, sessions");
    const hasDiagnostic = binaryMissing || (diagnosticText && provider?.status !== "ready");
    const diagnosticFails = provider?.status === "error" && !binaryMissing;

    return (
      <li
        key={cardKey}
        id={providerCardDomId(cardKey)}
        tabIndex={-1}
        data-provider-card={cardKey}
        data-provider-instance={provider?.instanceId ?? instanceId ?? undefined}
        data-targeted={highlightedCardKey === cardKey ? "true" : undefined}
        data-tone={tone}
        className="stg-provider"
      >
        <div className="stg-provider-head">
          <ProviderIcon
            provider={isGlm ? "glm" : (provider?.driver ?? canonicalKey ?? cardKey)}
            providerName={displayName}
            size={18}
            colored
          />
          <span className="stg-provider-name">{displayName}</span>
          {isSharedDriver && provider !== null ? (
            <SettingsStamp tone="muted" mono>
              {provider.instanceId}
            </SettingsStamp>
          ) : null}
          {provider?.version ? (
            <SettingsStamp tone="muted" mono>
              v{provider.version}
            </SettingsStamp>
          ) : null}
          <span className="stg-stamp" data-tone={tone} data-provider-status="true">
            <ToneGlyph tone={tone} off={provider !== null && !provider.enabled} />
            {t(statusLabelFor(provider))}
          </span>

          <div className="stg-provider-actions">
            {provider !== null ? (
              <button
                type="button"
                disabled={isRefreshing}
                onClick={() => void handleRefreshOne(provider.instanceId)}
                aria-label={t("Refresh {name}", {
                  name: provider.displayName || provider.instanceId,
                })}
                title={t("Refresh status and models")}
                className="stg-btn"
                data-variant="ghost"
                data-size="icon"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              disabled={isBusy || toggleBlocked}
              onClick={() => void handleToggleProvider(cardKey, provider, canonicalKey)}
              className="stg-btn"
              data-variant={provider === null || !provider.enabled ? "primary" : undefined}
              data-size="sm"
            >
              <Power className="h-3.5 w-3.5" aria-hidden="true" />
              {isBusy
                ? "..."
                : provider === null
                  ? t("Enable")
                  : provider.enabled
                    ? t("Disable")
                    : t("Enable")}
            </button>
          </div>
        </div>

        <div className="stg-provider-body">
          <ProviderSignalChain provider={provider} configuredCommandPath={configuredCommandPath} />

          {showCliLoginChip ? (
            <div className="stg-signin">
              <span>{t("Sign in from a terminal:")}</span>
              <button
                type="button"
                onClick={() => handleCopyLogin(cardKey, loginCommand)}
                aria-label={t("Copy {name} login command", { name: displayName })}
                title={t("Copy command")}
                className="stg-cmd"
              >
                <span className="stg-cmd-prompt" aria-hidden="true">
                  $
                </span>
                <span className="truncate">{loginCommand}</span>
                {copiedKey === cardKey ? (
                  <Check
                    className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]"
                    aria-hidden="true"
                  />
                ) : (
                  <Copy
                    className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]"
                    aria-hidden="true"
                  />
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

          {hasConfig ? (
            <div>
              <button
                type="button"
                aria-expanded={configOpen}
                aria-controls={configPanelId}
                onClick={() =>
                  setConfigOpenByCard((current) => ({ ...current, [cardKey]: !configOpen }))
                }
                className="stg-disclosure"
              >
                <ChevronRight className="stg-disclosure-chev h-4 w-4" aria-hidden="true" />
                <Settings2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{t("Configuration")}</span>
                <span className="stg-disclosure-hint">{configHint}</span>
              </button>
              <div
                id={configPanelId}
                hidden={!configOpen}
                className="stg-disclosure-panel"
                onFocusCapture={() => {
                  if (configOpenByCard[cardKey] === undefined) {
                    setConfigOpenByCard((current) => ({ ...current, [cardKey]: true }));
                  }
                }}
              >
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
                    className="flex flex-wrap items-end gap-2 pt-3"
                  >
                    <label className="stg-field min-w-0 flex-1">
                      <span className="stg-field-label">{t("Binary path")}</span>
                      <input
                        type="text"
                        value={grokPath}
                        readOnly={isBusy}
                        onChange={(event) => {
                          const value = event.target.value;
                          setGrokPathDrafts((current) => ({ ...current, [grokId]: value }));
                        }}
                        placeholder={DEFAULT_PROVIDER_BINARY.grok}
                        className="stg-input"
                        data-mono="true"
                      />
                    </label>
                    <button
                      type="submit"
                      disabled={busyProviderId !== null || grokPath.trim() === savedGrokPath}
                      className="stg-btn"
                    >
                      {t("Save")}
                    </button>
                  </form>
                ) : null}
              </div>
            </div>
          ) : null}

          {hasDiagnostic ? (
            <p
              className="stg-note"
              data-provider-diagnostic="true"
              data-tone={diagnosticFails ? "fail" : "info"}
              data-strong={diagnosticFails ? "true" : undefined}
            >
              {diagnosticText}
              {diagnosticText && binaryMissing ? " " : null}
              {binaryMissing ? (
                <span className="block" data-provider-install-hint="true">
                  {renderInstallHint(
                    t,
                    installHintTemplate({ binaryIsPath, pathField: isGrok || isDeepSeek, isGlm }),
                    expectedBinary,
                  )}
                </span>
              ) : null}
            </p>
          ) : null}

          {modelRefreshError !== null ? (
            <p role="status" data-model-refresh-error="true" className="stg-note" data-tone="warn">
              {t("Model refresh failed: {error}", { error: modelRefreshError })}
            </p>
          ) : null}
        </div>
      </li>
    );
  };

  const readyCount = allRows.filter((row) => providerTone(row.provider) === "ready").length;

  const jumpToCard = (cardKey: string) => {
    setManualHighlight({ cardKey, forRequestId: targetRequestId });
    const card = globalThis.document?.getElementById(providerCardDomId(cardKey));
    card?.scrollIntoView?.({ block: "start" });
    card?.focus({ preventScroll: true });
  };

  useImperativeHandle(focusTargetRef, () => (nextTarget) => {
    if (nextTarget.section === "limits") {
      limitsTargetRef.current?.scrollIntoView?.({ block: "start" });
      limitsTargetRef.current?.focus({ preventScroll: true });
      return;
    }
    const cardKey = resolveTargetCardKey(nextTarget.instanceId);
    if (cardKey !== null) {
      const card = globalThis.document?.getElementById(providerCardDomId(cardKey));
      card?.scrollIntoView?.({ block: "start" });
      card?.focus({ preventScroll: true });
    }
  });

  return (
    <>
      <SettingsSectionPanel id="connections" active={activeSection === "connections"}>
        <div className="stg-fleet">
          <div className="stg-fleet-readout">
            <span className="stg-kicker">{t("Fleet")}</span>
            <span className="stg-fleet-count">
              {readyCount}
              <span>/{allRows.length}</span>
            </span>
            <span className="text-[var(--ink-secondary)]">{t("ready")}</span>
          </div>
          <ul className="stg-fleet-list" aria-label={t("Jump to provider")}>
            {allRows.map((row) => {
              const tone = providerTone(row.provider);
              return (
                <li key={row.cardKey}>
                  <button
                    type="button"
                    data-tone={tone}
                    onClick={() => jumpToCard(row.cardKey)}
                    title={`${row.label}: ${t(statusLabelFor(row.provider))}`}
                    className="stg-fleet-chip"
                  >
                    <ProviderIcon
                      provider={row.iconKey}
                      providerName={row.label}
                      size={14}
                      colored
                    />
                    <span>{row.label}</span>
                    <span className="stg-dot" aria-hidden="true" />
                    <span className="sr-only">{t(statusLabelFor(row.provider))}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <section aria-labelledby="settings-providers-built-in" className="stg-stack">
          <h3 id="settings-providers-built-in" className="stg-section-label">
            {t("Built-in providers")}
          </h3>
          <ul className="stg-provider-list">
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
          <section aria-labelledby="settings-providers-additional" className="stg-stack">
            <h3 id="settings-providers-additional" className="stg-section-label">
              {t("Additional providers")}
            </h3>
            <ul className="stg-provider-list">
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
      </SettingsSectionPanel>

      <SettingsSectionPanel id="limits" active={activeSection === "limits"}>
        {target?.section === "limits" ? (
          <div
            ref={limitsTargetRef}
            tabIndex={-1}
            className="stg-limits-target"
            data-limits-focus-target="true"
            data-targeted-instance={target.instanceId}
            role="group"
            aria-label={t("Reviewing {instance}", { instance: target.instanceId })}
          >
            <span className="stg-mono">
              {t("Reviewing {instance}", { instance: target.instanceId })}
            </span>
            <span className="stg-row-desc">
              {t("Failover settings are shared across providers.")}
            </span>
          </div>
        ) : null}
        {settings ? (
          <QuotasAndFailover
            settings={settings}
            providers={providers}
            onActionError={onActionError}
          />
        ) : (
          <p className="stg-note" data-tone="muted">
            {t("Quota settings load with the server settings.")}
          </p>
        )}
      </SettingsSectionPanel>
    </>
  );
}

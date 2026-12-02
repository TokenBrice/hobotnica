import type {
  WireClaudeVilleFocusResult,
  WireModelSelection,
  WireProviderAuthState,
  WireProviderInstanceConfig,
  WireProviderStatus,
  WireRuntimeMode,
  WireServerSettings,
  WireWsUnaryRpcMap,
  WireSubagentTelemetryEntry,
  WireThreadEnvMode,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileCode2,
  KeyRound,
  Keyboard,
  LogOut,
  Radio,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

import {
  refreshClaudeVillePortraitStatus,
  useClaudeVillePortraitStatus,
} from "../state/claudevillePortraitCache.ts";
import { findProviderForCanonicalKey, resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import { useCockpitStore, type SettingsModalTab } from "../state/cockpitStore.ts";
import type { CockpitStreamWidth } from "../state/localPersistence.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { projectRemovalBlock } from "../state/projectRemoval.ts";
import { formatResetCountdown } from "../state/providerOptions.ts";
import {
  CANONICAL_PROVIDER_META,
  RUNTIME_MODE_OPTIONS,
  type CanonicalProviderKey,
} from "../state/providerOptions.ts";
import { deriveSettingsPath } from "../state/settingsPath.ts";
import { reasoningDescriptorFor } from "../state/teamRosters.ts";
import { readViewportWidth } from "../state/workspaceLayout.ts";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { shortenHomePath } from "./ProjectSwitcher.tsx";
import { QuotaMicroBars } from "./QuotaMicroBars.tsx";
import { RemoveProjectConfirm } from "./RemoveProjectConfirm.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";
import { ServerRuntimeSection } from "./ServerRuntimeSection.tsx";
import { TeamsSettingsTab } from "./TeamsSettingsTab.tsx";
import { VerifyGatesSection } from "./VerifyGatesSection.tsx";

export interface SettingsModalProps {
  readonly open: boolean;
  readonly tab: SettingsModalTab;
  readonly onTabChange: (tab: SettingsModalTab) => void;
  readonly onClose: () => void;
}

const AGY_CLI_IMPORT_METHOD_ID = "agy-cli-import";
const ANTIGRAVITY_GOOGLE_METHOD_ID = "oauth-personal";
const DEFAULT_GLM_INSTANCE_ID = "glm-acp";
const DEFAULT_GLM_COMMAND_PATH = "glm-acp-agent";
const DEFAULT_PROVIDER_BINARY: Readonly<Record<CanonicalProviderKey, string>> = {
  codex: "codex",
  claude: "claude",
  gemini: "agy",
  glm: DEFAULT_GLM_COMMAND_PATH,
  grok: "grok",
  deepseek: "dsh",
};
const DEFAULT_DEEPSEEK_INSTANCE_ID = "deepseek";
const DEEPSEEK_API_KEY_ENV = "DEEPSEEK_API_KEY";
const DEEPSEEK_INSTALL_COMMAND = "npm i -g @deepseek-ai/dsh";
const DEEPSEEK_DEFAULT_MAX_SESSIONS = 32;
const DEEPSEEK_REDACTION_MARKER = /^\u2022+$/u;
const GLM_API_KEY_HINT =
  "Requires Z_AI_API_KEY (or ZAI_API_KEY) in the Hobotnica systemd user environment.";

const CLAUDEVILLE_LOOPBACK_URL = "Loopback default (127.0.0.1:4000)";
const CLAUDEVILLE_PROTOCOL = "hobotnica-telemetry.v1";
const CLAUDEVILLE_HYPRLAND_WMCLASS = "hobotnica-desktop | chrome-127.0.0.1__-Hobotnica";
const CLAUDEVILLE_TOKEN_PATH_HINT = "$HOBOTNICA_HOME/userdata/secrets/claudeville-bridge-token";

interface CanonicalProviderCardSpec {
  readonly key: CanonicalProviderKey;
  readonly defaultLabel: string;
  readonly loginCommand: string;
}

const CANONICAL_SETTINGS_PROVIDERS: ReadonlyArray<CanonicalProviderCardSpec> = [
  { key: "codex", defaultLabel: "Codex", loginCommand: CANONICAL_PROVIDER_META.codex.loginCommand },
  {
    key: "claude",
    defaultLabel: "Claude",
    loginCommand: CANONICAL_PROVIDER_META.claude.loginCommand,
  },
  { key: "gemini", defaultLabel: "Antigravity", loginCommand: "" },
  { key: "glm", defaultLabel: "GLM (Z.AI)", loginCommand: "" },
  { key: "grok", defaultLabel: "Grok", loginCommand: CANONICAL_PROVIDER_META.grok.loginCommand },
  { key: "deepseek", defaultLabel: "DeepSeek", loginCommand: "" },
];

interface NavTabItem {
  readonly id: SettingsModalTab;
  readonly label: string;
  readonly icon: ReactNode;
}

const NAV_TABS: ReadonlyArray<NavTabItem> = [
  { id: "providers", label: "Providers & Auth", icon: <Server className="h-3.5 w-3.5 shrink-0" /> },
  {
    id: "general",
    label: "General",
    icon: <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />,
  },
  { id: "teams", label: "Teams & Rosters", icon: <Users className="h-3.5 w-3.5 shrink-0" /> },
  { id: "keybindings", label: "Keybindings", icon: <Keyboard className="h-3.5 w-3.5 shrink-0" /> },
];

interface KeybindingReferenceRow {
  readonly shortcut: string;
  readonly description: string;
}

const KEYBINDING_REFERENCE_ROWS: ReadonlyArray<KeybindingReferenceRow> = [
  { shortcut: "Ctrl+K", description: "Open Command Palette" },
  { shortcut: "Ctrl+,", description: "Open Settings" },
  { shortcut: "Ctrl+B", description: "Toggle sidebar" },
  { shortcut: "Alt+M", description: "Open Model Picker" },
  { shortcut: "Ctrl+1-9", description: "Select numbered visible model in Model Picker" },
  { shortcut: "Alt+1", description: "Focus or toggle Navigation Rail" },
  { shortcut: "Alt+2", description: "Focus Composer" },
  { shortcut: "Alt+3", description: "Toggle Fleet Rail" },
  { shortcut: "Alt+4", description: "Focus or toggle Live Child Inspector" },
  { shortcut: "Alt+T", description: "Toggle task list / run bar" },
  { shortcut: "Alt+]", description: "Toggle Half-tile Split" },
  { shortcut: "Alt+C", description: "Toggle Council Compare" },
  { shortcut: "Alt+P", description: "Pin active subagent to Compare" },
  { shortcut: "Alt+U", description: "Jump to oldest Needs You item" },
  { shortcut: "Alt+I", description: "Open Attention Inbox" },
  { shortcut: "Alt+R", description: "Return to Interrupted Work" },
  { shortcut: "Enter", description: "Send message (or Queue while active)" },
  { shortcut: "Ctrl+Enter", description: "Steer active run immediately (or Send)" },
  { shortcut: "Esc", description: "Close active modal, popover, or panel" },
];

const GENERAL_RUNTIME_MODES: ReadonlyArray<WireRuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const STREAM_WIDTH_OPTIONS: ReadonlyArray<{
  readonly id: CockpitStreamWidth;
  readonly label: string;
  readonly hint: string;
}> = [
  { id: "comfortable", label: "Comfortable", hint: "744px" },
  { id: "wide", label: "Wide", hint: "1152px" },
  { id: "full", label: "Full", hint: "100%" },
];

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

interface SettingsSwitchRowProps {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onToggle: (nextChecked: boolean) => void;
}

function SettingsSwitchRow({
  id,
  title,
  description,
  checked,
  disabled,
  onToggle,
}: SettingsSwitchRowProps) {
  const labelId = `${id}-label`;
  const descId = `${id}-desc`;
  return (
    <div className="flex items-center justify-between gap-3 border-t border-[var(--hairline-subtle)] pt-3">
      <div
        className={disabled ? "opacity-60" : "cursor-pointer"}
        onClick={() => {
          if (!disabled) onToggle(!checked);
        }}
      >
        <div id={labelId} className="font-medium text-[var(--ink-primary)]">
          {title}
        </div>
        <div id={descId} className="text-2xs text-[var(--ink-muted)]">
          {description}
        </div>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descId}
        disabled={disabled}
        onClick={() => onToggle(!checked)}
        className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          checked
            ? "border-[var(--accent-primary)] bg-[var(--accent-primary)]"
            : "border-[var(--hairline-strong)] bg-[var(--surface-elevated)]"
        }`}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none block h-3.5 w-3.5 rounded-full transition-transform ${
            checked
              ? "translate-x-[18px] bg-[var(--accent-primary-foreground)]"
              : "translate-x-0.5 bg-[var(--ink-secondary)]"
          }`}
        />
      </button>
    </div>
  );
}

function isSafeHttpsAuthUrl(raw: string): boolean {
  try {
    return new URL(raw.trim()).protocol === "https:";
  } catch {
    return false;
  }
}

export function formatCommandArgsInput(args: ReadonlyArray<string>): string {
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (/[\s"'\\]/u.test(arg)) {
        return `"${arg.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
      }
      return arg;
    })
    .join(" ");
}

export function parseCommandArgsInput(raw: string): string[] {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      current += raw[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    args.push(current);
  }
  return args;
}

function isLoopbackHost(): boolean {
  const hostname = globalThis.window?.location?.hostname?.toLowerCase() ?? "";
  return (
    hostname === "" ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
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

function readProviderConfig(config: unknown): Readonly<Record<string, unknown>> {
  return typeof config === "object" && config !== null && !Array.isArray(config)
    ? (config as Readonly<Record<string, unknown>>)
    : {};
}

function extractLocalAcpConfig(instance: WireProviderInstanceConfig | undefined): {
  readonly rawConfig: Readonly<Record<string, unknown>>;
  readonly commandPath: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly hasCommandArgs: boolean;
  readonly commandArgsText: string;
} {
  const rawConfig = readProviderConfig(instance?.config);
  const commandPath =
    typeof rawConfig.commandPath === "string" && rawConfig.commandPath.trim().length > 0
      ? rawConfig.commandPath
      : DEFAULT_GLM_COMMAND_PATH;
  const hasCommandArgs = Array.isArray(rawConfig.commandArgs);
  const commandArgs = hasCommandArgs
    ? (rawConfig.commandArgs as ReadonlyArray<unknown>).filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const commandArgsText = formatCommandArgsInput(commandArgs);
  return { rawConfig, commandPath, commandArgs, hasCommandArgs, commandArgsText };
}

function shouldShowGlmApiKeyHint(provider: WireProviderStatus | null): boolean {
  if (provider === null) return true;
  if (provider.auth.status === "unauthenticated") return true;
  const diagnostic = `${provider.unavailableReason ?? ""} ${provider.message ?? ""}`;
  return /(?:api[_ -]?key|z_?ai)/i.test(diagnostic);
}

function encodeModelSelectionKey(selection: WireModelSelection | null | undefined): string {
  if (!selection) return "";
  return `${selection.instanceId}\u0000${selection.model}`;
}

function decodeModelSelectionKey(encoded: string): WireModelSelection | null {
  if (encoded.length === 0) return null;
  const separator = encoded.indexOf("\u0000");
  if (separator <= 0) return null;
  const instanceId = encoded.slice(0, separator);
  const model = encoded.slice(separator + 1);
  if (model.length === 0) return null;
  return { instanceId, model };
}

function countEligibleBridgeSubagents(
  telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>,
): { readonly eligible: number; readonly total: number } {
  const entries = Object.values(telemetryByKey);
  const eligible = entries.filter((entry) => entry.origin !== "provider_native").length;
  return { eligible, total: entries.length };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

interface AntigravityAuthControlsProps {
  readonly instanceId: string;
  readonly provider: WireProviderStatus;
  readonly authState: WireProviderAuthState | null;
}

function AntigravityAuthControls({
  instanceId,
  provider,
  authState,
}: AntigravityAuthControlsProps) {
  const startProviderAuth = useCockpitStore((state) => state.startProviderAuth);
  const respondProviderAuth = useCockpitStore((state) => state.respondProviderAuth);
  const cancelProviderAuth = useCockpitStore((state) => state.cancelProviderAuth);
  const logoutProviderAuth = useCockpitStore((state) => state.logoutProviderAuth);
  const openExternal = useCockpitStore((state) => state.openExternal);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const settings = useCockpitStore((state) => state.settings);

  const [codeInput, setCodeInput] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const phase = authState?.phase ?? "idle";
  const isInFlight = phase === "starting" || phase === "waiting" || phase === "verifying";
  const isAuthenticated = provider.auth.status === "authenticated" || phase === "succeeded";
  const agyCliImportMethod =
    authState?.methods?.find((method) => method.id === AGY_CLI_IMPORT_METHOD_ID) ?? null;

  const interactionUrl =
    authState?.authorizationUrl ??
    (authState?.interaction?.type === "browser" ? authState.interaction.url : null);
  const credentialField =
    authState?.interaction?.type === "credentials"
      ? (authState.interaction.fields[0] ?? null)
      : null;
  const credentialFieldName = credentialField?.name ?? "code";
  const interactionId = authState?.interaction?.id ?? authState?.flowId ?? null;

  const handleStartAuth = async (methodId: string) => {
    if (busyAction !== null) return;
    setBusyAction(methodId);
    setLocalError(null);
    try {
      if (!provider.enabled) {
        const existingInstance = settings?.providerInstances[instanceId];
        await updateSettings({
          patch: {},
          providerInstanceMutation: {
            operation: existingInstance ? "upsert" : "create",
            instanceId,
            instance: {
              ...(existingInstance ?? {
                driver: provider.driver,
                displayName: provider.displayName || "Antigravity",
                config: {},
              }),
              enabled: true,
            },
          },
        });
      }
      await startProviderAuth({ instanceId, methodId });
    } catch (error) {
      setLocalError(errorMessageOf(error));
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenGoogleSignIn = async () => {
    if (!interactionUrl) return;
    const trimmedUrl = interactionUrl.trim();
    if (!isSafeHttpsAuthUrl(trimmedUrl)) {
      setLocalError("Sign-in link rejected: only https:// URLs are allowed.");
      return;
    }
    setLocalError(null);
    if (!isLoopbackHost()) {
      globalThis.window?.open(trimmedUrl, "_blank", "noopener,noreferrer");
      return;
    }
    try {
      await openExternal(trimmedUrl);
    } catch {
      globalThis.window?.open(trimmedUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleSubmitCode = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = codeInput.trim();
    if (!trimmed || !authState?.flowId || !interactionId || busyAction !== null) return;
    setBusyAction("submit-code");
    setLocalError(null);
    try {
      await respondProviderAuth({
        instanceId,
        flowId: authState.flowId,
        interactionId,
        response: {
          type: "credentials",
          values: { [credentialFieldName]: trimmed },
        },
      });
      setCodeInput("");
    } catch (error) {
      setLocalError(errorMessageOf(error));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancel = async () => {
    if (!authState?.flowId || busyAction !== null) return;
    setBusyAction("cancel");
    setLocalError(null);
    try {
      await cancelProviderAuth({ instanceId, flowId: authState.flowId });
      setCodeInput("");
    } catch (error) {
      setLocalError(errorMessageOf(error));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSignOut = async () => {
    if (busyAction !== null) return;
    setBusyAction("logout");
    setLocalError(null);
    try {
      await logoutProviderAuth(instanceId);
    } catch (error) {
      setLocalError(errorMessageOf(error));
    } finally {
      setBusyAction(null);
    }
  };

  const errorBannerText =
    localError ??
    (phase === "failed" ? (authState?.message ?? "Antigravity sign-in failed.") : null);

  const agyCliEmail = agyCliImportMethod?.accountEmail?.trim().toLowerCase() ?? null;
  const providerEmail = provider.auth.email?.trim().toLowerCase() ?? null;
  const showAgyCliImport =
    agyCliImportMethod !== null && (!isAuthenticated || agyCliEmail !== providerEmail);

  return (
    <div className="mt-2.5 space-y-2 border-t border-[var(--hairline-subtle)] pt-2.5">
      {phase === "starting" || phase === "verifying" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-2xs">
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-[var(--ink-primary)]">
              {phase === "starting"
                ? "Connecting to Antigravity..."
                : "Verifying sign-in & loading models..."}
            </div>
            {authState?.message ? (
              <div className="text-2xs text-[var(--ink-secondary)]">{authState.message}</div>
            ) : null}
          </div>
          {authState?.flowId ? (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleCancel()}
              className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)] disabled:opacity-50"
            >
              Cancel
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "waiting" ? (
        <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--provider-gemini)]/40 bg-[var(--surface-subtle)] p-3 text-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[var(--ink-secondary)]">
              {authState?.message ??
                "Open Google sign-in, then paste the authorization code below."}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {interactionUrl ? (
                <button
                  type="button"
                  onClick={() => void handleOpenGoogleSignIn()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--provider-gemini)]/55 bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--provider-gemini)]"
                >
                  <ExternalLink className="h-3 w-3" />
                  Open Google sign-in
                </button>
              ) : null}
              {authState?.flowId ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleCancel()}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                >
                  Cancel
                </button>
              ) : null}
            </div>
          </div>

          <form
            onSubmit={(event) => void handleSubmitCode(event)}
            className="flex items-center gap-2"
          >
            <input
              type={credentialField?.secret ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              value={codeInput}
              onChange={(event) => setCodeInput(event.target.value)}
              placeholder={credentialField?.label ?? "Paste authorization code or redirect URL"}
              aria-label="Antigravity authorization code"
              className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={busyAction !== null || codeInput.trim().length === 0 || !authState?.flowId}
              className="shrink-0 cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1.5 text-2xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === "submit-code" ? "Submitting..." : "Submit code"}
            </button>
          </form>
        </div>
      ) : null}

      {!isInFlight ? (
        <div className="flex flex-wrap items-center gap-2">
          {showAgyCliImport && agyCliImportMethod !== null ? (
            <button
              type="button"
              disabled={busyAction !== null || !provider.enabled}
              onClick={() => void handleStartAuth(AGY_CLI_IMPORT_METHOD_ID)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--provider-gemini)]/50 bg-[var(--provider-gemini)]/10 px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--provider-gemini)] hover:bg-[var(--provider-gemini)]/18 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <KeyRound className="h-3 w-3 text-[var(--provider-gemini)]" />
              <span>{isAuthenticated ? "Switch to agy CLI sign-in" : "Use agy CLI sign-in"}</span>
              {agyCliImportMethod.accountEmail ? (
                <span className="font-mono text-2xs font-normal text-[var(--ink-secondary)]">
                  ({agyCliImportMethod.accountEmail})
                </span>
              ) : null}
            </button>
          ) : null}

          <button
            type="button"
            disabled={busyAction !== null || !provider.enabled}
            onClick={() => void handleStartAuth(ANTIGRAVITY_GOOGLE_METHOD_ID)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ExternalLink className="h-3 w-3 text-[var(--ink-secondary)]" />
            Sign in with Google
          </button>

          {isAuthenticated ? (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleSignOut()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2.5 py-1 text-2xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <LogOut className="h-3 w-3" />
              {busyAction === "logout" ? "Signing out..." : "Sign out"}
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "succeeded" && authState?.message && !localError ? (
        <p className="flex items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--status-success)]/35 bg-[var(--status-success-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-success)]">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{authState.message}</span>
        </p>
      ) : null}

      {errorBannerText ? (
        <p
          role="alert"
          className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
        >
          {errorBannerText}
        </p>
      ) : null}
    </div>
  );
}

interface GlmConfigControlsProps {
  readonly glmId: string;
  readonly provider: WireProviderStatus | null;
  readonly existingInstance: WireProviderInstanceConfig | undefined;
}

function GlmConfigControls({ glmId, provider, existingInstance }: GlmConfigControlsProps) {
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);

  const saved = extractLocalAcpConfig(existingInstance);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const [argsDraft, setArgsDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly kind: "ok" | "error";
    readonly text: string;
  } | null>(null);

  const commandPathValue = pathDraft ?? saved.commandPath;
  const commandArgsValue = argsDraft ?? saved.commandArgsText;

  const handleSaveAndTest = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const trimmedPath = commandPathValue.trim();
    if (trimmedPath.length === 0) {
      setFeedback({ kind: "error", text: "Executable path is required." });
      return;
    }
    const argsTouched = argsDraft !== null;
    const parsedArgs = argsTouched
      ? parseCommandArgsInput(commandArgsValue)
      : [...saved.commandArgs];
    const exists = existingInstance !== undefined || provider !== null;
    const nextConfig: Record<string, unknown> = {
      ...saved.rawConfig,
      source: "local",
      commandPath: trimmedPath,
      ...(argsTouched
        ? parsedArgs.length > 0
          ? { commandArgs: parsedArgs }
          : "commandArgs" in saved.rawConfig
            ? { commandArgs: [] }
            : {}
        : saved.hasCommandArgs
          ? { commandArgs: [...saved.commandArgs] }
          : {}),
    };

    setSaving(true);
    setFeedback(null);
    try {
      await updateSettings({
        patch: {},
        providerInstanceMutation: {
          operation: exists ? "upsert" : "create",
          instanceId: glmId,
          instance: {
            ...existingInstance,
            driver: existingInstance?.driver ?? "acpRegistry",
            displayName: existingInstance?.displayName ?? provider?.displayName ?? "GLM",
            enabled: true,
            config: nextConfig,
          },
        },
      });
      await refreshProviders({ instanceId: glmId, fresh: true, refreshModels: true });
      setPathDraft(null);
      setArgsDraft(null);
      setFeedback({ kind: "ok", text: "Configuration saved and provider refreshed." });
    } catch (error) {
      setFeedback({ kind: "error", text: errorMessageOf(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-2.5 space-y-2 border-t border-[var(--hairline-subtle)] pt-2.5">
      <form
        onSubmit={(event) => void handleSaveAndTest(event)}
        className="grid grid-cols-[minmax(0,1fr)_minmax(0,180px)_auto] items-end gap-2 max-sm:grid-cols-1"
      >
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Executable path
          </span>
          <input
            type="text"
            value={commandPathValue}
            onChange={(event) => {
              setPathDraft(event.target.value);
              if (feedback?.kind === "error") setFeedback(null);
            }}
            placeholder={DEFAULT_GLM_COMMAND_PATH}
            aria-label="GLM executable path"
            aria-invalid={feedback?.kind === "error" || undefined}
            className="min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
          />
        </label>

        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Extra args (optional)
          </span>
          <input
            type="text"
            value={commandArgsValue}
            onChange={(event) => setArgsDraft(event.target.value)}
            placeholder="--stdio"
            aria-label="GLM extra args"
            className="min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
          />
        </label>

        <button
          type="submit"
          disabled={saving}
          className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? "Testing..." : "Save & Test"}
        </button>
      </form>

      {shouldShowGlmApiKeyHint(provider) ? (
        <p className="rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-2xs text-[var(--ink-secondary)]">
          {GLM_API_KEY_HINT}
        </p>
      ) : null}

      {feedback ? (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`rounded-[var(--radius-control)] border px-2.5 py-1.5 text-2xs ${
            feedback.kind === "error"
              ? "border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
              : "border-[var(--status-success)]/35 bg-[var(--status-success-surface)] text-[var(--status-success)]"
          }`}
        >
          {feedback.text}
        </p>
      ) : null}
    </div>
  );
}

interface DeepSeekConfigControlsProps {
  readonly deepseekId: string;
  readonly provider: WireProviderStatus | null;
  readonly existingInstance: WireProviderInstanceConfig | undefined;
  readonly settingsLoaded: boolean;
  readonly conflictDriver: string | null;
  readonly pending: boolean;
  readonly onPendingChange: (pending: boolean) => void;
}

const SETTINGS_INPUT_CLASS =
  "min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none";
const SETTINGS_FIELD_LABEL_CLASS =
  "text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]";
const SETTINGS_BUTTON_CLASS =
  "cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50";

function isDeepSeekApiKeyVariable(variable: { readonly name: string }): boolean {
  return variable.name.toUpperCase() === DEEPSEEK_API_KEY_ENV;
}

function deepseekInstanceConflictDriver(
  instance: WireProviderInstanceConfig | undefined,
): string | null {
  if (instance === undefined || instance.driver.toLowerCase() === "deepseek") return null;
  return instance.driver;
}

function DeepSeekConfigControls({
  deepseekId,
  provider,
  existingInstance,
  settingsLoaded,
  conflictDriver,
  pending,
  onPendingChange,
}: DeepSeekConfigControlsProps) {
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);

  const rawConfig = readProviderConfig(existingInstance?.config);
  const savedString = (key: string) => {
    const value = rawConfig[key];
    return typeof value === "string" ? value : "";
  };
  const savedBinaryPath = savedString("binaryPath");
  const savedHomePath = savedString("dshHomePath");
  const savedMaxSessions =
    typeof rawConfig.maxSessionsPerProcess === "number"
      ? String(rawConfig.maxSessionsPerProcess)
      : "";
  const savedUsagePatch = rawConfig.enableUsagePatchPlugin === true;
  const environment = existingInstance?.environment ?? [];
  const savedKey = environment.find(isDeepSeekApiKeyVariable);
  const hasSavedKey =
    savedKey !== undefined &&
    (savedKey.valueRedacted === true ||
      savedKey.secret !== undefined ||
      (savedKey.value ?? "").length > 0);

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [binaryPathDraft, setBinaryPathDraft] = useState<string | null>(null);
  const [homePathDraft, setHomePathDraft] = useState<string | null>(null);
  const [maxSessionsDraft, setMaxSessionsDraft] = useState<string | null>(null);
  const [usagePatchDraft, setUsagePatchDraft] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly kind: "ok" | "error";
    readonly text: string;
    readonly field?: "apiKey" | "sessions";
  } | null>(null);

  const binaryPathValue = binaryPathDraft ?? savedBinaryPath;
  const homePathValue = homePathDraft ?? savedHomePath;
  const maxSessionsValue = maxSessionsDraft ?? savedMaxSessions;
  const usagePatchValue = usagePatchDraft ?? savedUsagePatch;
  const showInstallHint = conflictDriver === null && (provider === null || !provider.installed);
  const blocked = saving || pending || !settingsLoaded || conflictDriver !== null;

  const persist = async (
    config: Readonly<Record<string, unknown>>,
    nextEnvironment: NonNullable<WireProviderInstanceConfig["environment"]>,
    okText: string,
    resetDrafts: "all" | "apiKey",
  ) => {
    setSaving(true);
    onPendingChange(true);
    setFeedback(null);
    try {
      await updateSettings({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: deepseekId,
          instance: {
            ...existingInstance,
            driver: existingInstance?.driver ?? provider?.driver ?? "deepseek",
            displayName: existingInstance?.displayName ?? provider?.displayName ?? "DeepSeek",
            enabled: existingInstance?.enabled ?? provider?.enabled ?? false,
            config,
            environment: nextEnvironment,
          },
        },
      });
      await refreshProviders({ instanceId: deepseekId, fresh: true, refreshModels: true });
      setApiKeyDraft("");
      if (resetDrafts === "all") {
        setBinaryPathDraft(null);
        setHomePathDraft(null);
        setMaxSessionsDraft(null);
        setUsagePatchDraft(null);
      }
      setFeedback({ kind: "ok", text: okText });
    } catch (error) {
      setFeedback({ kind: "error", text: errorMessageOf(error) });
    } finally {
      setSaving(false);
      onPendingChange(false);
    }
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    const maxSessionsText = maxSessionsValue.trim();
    const maxSessions = maxSessionsText.length === 0 ? null : Number(maxSessionsText);
    if (
      maxSessions !== null &&
      (!/^\d+$/.test(maxSessionsText) || maxSessions < 1 || maxSessions > 128)
    ) {
      setFeedback({
        kind: "error",
        field: "sessions",
        text: "Sessions per process must be a whole number 1-128.",
      });
      return;
    }
    const apiKey = apiKeyDraft.trim();
    if (DEEPSEEK_REDACTION_MARKER.test(apiKey)) {
      setFeedback({
        kind: "error",
        field: "apiKey",
        text: "Paste the actual API key, not the saved key placeholder.",
      });
      return;
    }
    const config: Record<string, unknown> = { ...rawConfig };
    const setOrOmit = (key: string, value: string | number | boolean | null) => {
      if (value === null || value === "" || value === false) delete config[key];
      else config[key] = value;
    };
    setOrOmit("binaryPath", binaryPathValue.trim());
    setOrOmit("dshHomePath", homePathValue.trim());
    setOrOmit("maxSessionsPerProcess", maxSessions);
    setOrOmit("enableUsagePatchPlugin", usagePatchValue);
    const nextEnvironment =
      apiKey.length > 0
        ? [
            ...environment.filter((variable) => !isDeepSeekApiKeyVariable(variable)),
            { name: DEEPSEEK_API_KEY_ENV, value: apiKey, sensitive: true },
          ]
        : environment;
    await persist(
      config,
      nextEnvironment,
      "DeepSeek settings saved and provider refreshed.",
      "all",
    );
  };

  const handleRemoveKey = () => {
    if (blocked) return;
    void persist(
      rawConfig,
      environment.filter((variable) => !isDeepSeekApiKeyVariable(variable)),
      "DeepSeek API key removed.",
      "apiKey",
    );
  };

  return (
    <div className="mt-2.5 space-y-2 border-t border-[var(--hairline-subtle)] pt-2.5">
      <form noValidate onSubmit={(event) => void handleSave(event)} className="space-y-2">
        <div className="flex items-end gap-2">
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            <span className={SETTINGS_FIELD_LABEL_CLASS}>{DEEPSEEK_API_KEY_ENV}</span>
            <input
              type="password"
              disabled={blocked}
              autoComplete="off"
              spellCheck={false}
              value={apiKeyDraft}
              onChange={(event) => {
                setApiKeyDraft(event.target.value);
                if (feedback?.field === "apiKey") setFeedback(null);
              }}
              placeholder={hasSavedKey ? "Saved; enter a new key to replace" : "sk-..."}
              aria-label="DeepSeek API key"
              aria-invalid={feedback?.field === "apiKey" || undefined}
              className={SETTINGS_INPUT_CLASS}
            />
          </label>
          {hasSavedKey ? (
            <button
              type="button"
              disabled={blocked}
              onClick={handleRemoveKey}
              className={SETTINGS_BUTTON_CLASS}
            >
              Remove key
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            <span className={SETTINGS_FIELD_LABEL_CLASS}>Binary path</span>
            <input
              type="text"
              disabled={blocked}
              value={binaryPathValue}
              onChange={(event) => setBinaryPathDraft(event.target.value)}
              placeholder={DEFAULT_PROVIDER_BINARY.deepseek}
              aria-label="DeepSeek binary path"
              className={SETTINGS_INPUT_CLASS}
            />
          </label>
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            <span className={SETTINGS_FIELD_LABEL_CLASS}>DeepSeek home (optional)</span>
            <input
              type="text"
              disabled={blocked}
              value={homePathValue}
              onChange={(event) => setHomePathDraft(event.target.value)}
              placeholder="Private per-instance default"
              aria-label="DeepSeek home directory"
              className={SETTINGS_INPUT_CLASS}
            />
          </label>
          <label className="flex w-24 flex-col gap-1">
            <span className={SETTINGS_FIELD_LABEL_CLASS}>Sessions/proc</span>
            <input
              type="text"
              disabled={blocked}
              inputMode="numeric"
              value={maxSessionsValue}
              onChange={(event) => {
                setMaxSessionsDraft(event.target.value);
                if (feedback?.field === "sessions") setFeedback(null);
              }}
              placeholder={String(DEEPSEEK_DEFAULT_MAX_SESSIONS)}
              aria-label="DeepSeek sessions per process"
              aria-invalid={feedback?.field === "sessions" || undefined}
              className={SETTINGS_INPUT_CLASS}
            />
          </label>
        </div>
        <div className="flex items-center justify-between gap-2">
          <label className="flex min-w-0 cursor-pointer items-center gap-2 text-2xs text-[var(--ink-secondary)]">
            <input
              type="checkbox"
              disabled={blocked}
              checked={usagePatchValue}
              onChange={(event) => setUsagePatchDraft(event.target.checked)}
              aria-label="Enable DeepSeek usage patch plugin"
              className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent-primary)]"
            />
            <span>Usage patch plugin (opt-in exact token accounting)</span>
          </label>
          <button type="submit" disabled={blocked} className={SETTINGS_BUTTON_CLASS}>
            {saving ? "Saving..." : "Save"}
          </button>
        </div>
      </form>

      {conflictDriver !== null ? (
        <p
          role="alert"
          data-deepseek-conflict="true"
          className="rounded-[var(--radius-control)] bg-[var(--status-needs-you-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-needs-you)]"
        >
          Instance ID <code className="font-mono">{deepseekId}</code> already belongs to the{" "}
          <code className="font-mono">{conflictDriver}</code> driver. Rename or remove that instance
          to configure DeepSeek here.
        </p>
      ) : null}

      {showInstallHint ? (
        <p className="rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-2xs text-[var(--ink-secondary)]">
          Install the DeepSeek CLI:{" "}
          <code className="font-mono text-[var(--ink-primary)]">{DEEPSEEK_INSTALL_COMMAND}</code>
        </p>
      ) : null}

      {feedback ? (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`rounded-[var(--radius-control)] border px-2.5 py-1.5 text-2xs ${
            feedback.kind === "error"
              ? "border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
              : "border-[var(--status-success)]/35 bg-[var(--status-success-surface)] text-[var(--status-success)]"
          }`}
        >
          {feedback.text}
        </p>
      ) : null}
    </div>
  );
}

interface ProvidersTabProps {
  readonly open: boolean;
  readonly active: boolean;
  readonly refreshingAll: boolean;
  readonly onActionError: (message: string | null) => void;
}

const MAX_FAILOVER_CHAIN_LAYERS = 3;

function QuotasAndFailover({
  settings,
  providers,
  onActionError,
}: {
  readonly settings: WireServerSettings;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly onActionError: ProvidersTabProps["onActionError"];
}) {
  const getQuotaPools = useCockpitStore((state) => state.getQuotaPools);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [pools, setPools] = useState<
    WireWsUnaryRpcMap["orchestration.getQuotaPools"]["response"] | null
  >(null);
  const [poolError, setPoolError] = useState(false);
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- refreshes server aggregates when provider quota snapshots change
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve()
      .then(getQuotaPools)
      .then(
        (next) => {
          if (cancelled) return;
          setPools(next);
          setPoolError(false);
        },
        () => {
          if (!cancelled) setPoolError(true);
        },
      );
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- provider status changes invalidate the server aggregates
  }, [getQuotaPools, providers]);

  const save = async (patch: Parameters<typeof updateSettings>[0]["patch"]) => {
    setSaving(true);
    onActionError(null);
    try {
      await updateSettings({ patch });
      return true;
    } catch (error) {
      onActionError(errorMessageOf(error));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const chain = settings.quotaFailoverChain ?? [];

  const updateChainSlot = (index: number, nextEntry: WireModelSelection | null) => {
    const nextChain = [...chain];
    if (nextEntry === null) {
      nextChain.splice(index, 1);
    } else if (index < nextChain.length) {
      nextChain[index] = nextEntry;
    } else {
      nextChain.push(nextEntry);
    }
    void save({ quotaFailoverChain: nextChain });
  };

  const inputClass =
    "w-full min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50";
  const labelTextClass = "text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]";

  return (
    <section className="space-y-2.5 text-xs" data-quotas-failover-section="true">
      <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
        Quotas &amp; Failover
      </h3>
      <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor="quota-failover-mode" className="font-medium text-[var(--ink-primary)]">
            Automatic failover
          </label>
          <select
            id="quota-failover-mode"
            aria-label="Automatic failover"
            className="w-64 max-w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            value={settings.quotaFailoverMode}
            disabled={saving}
            onChange={(event) =>
              void save({
                quotaFailoverMode: event.currentTarget
                  .value as WireServerSettings["quotaFailoverMode"],
              })
            }
          >
            <option value="manual">Manual only</option>
            <option value="same-driver">Same provider driver</option>
            <option value="cross-provider">Across eligible providers</option>
          </select>
        </div>
        <SettingsSwitchRow
          id="quota-auto-resume"
          title="Resume limited threads after reset"
          description="Continue automatically when the provider reports a reset time."
          checked={settings.autoResumeLimitedThreads}
          disabled={saving}
          onToggle={(checked) => void save({ autoResumeLimitedThreads: checked })}
        />
        <SettingsSwitchRow
          id="quota-snooze"
          title="Snooze limited threads until reset"
          description="Hide limited threads from active work until their next reset."
          checked={settings.snoozeLimitedThreads}
          disabled={saving}
          onToggle={(checked) => void save({ snoozeLimitedThreads: checked })}
        />
        <div className="space-y-2.5 border-t border-[var(--hairline-subtle)] pt-3">
          <div className="space-y-0.5">
            <h4 className="font-medium text-[var(--ink-primary)]">Failover chain</h4>
            <p className="text-2xs text-[var(--ink-muted)]">
              When the current model hits a quota limit, try these models in order (up to{" "}
              {MAX_FAILOVER_CHAIN_LAYERS} layers).
            </p>
          </div>
          <div className="space-y-2">
            {Array.from({ length: MAX_FAILOVER_CHAIN_LAYERS }, (_, index) => {
              const entry = chain[index] ?? null;
              const slotDisabled = saving || index > chain.length;
              const provider = entry
                ? (providers.find((candidate) => candidate.instanceId === entry.instanceId) ?? null)
                : null;
              const providerMissing = entry !== null && provider === null;
              const modelMissing =
                entry !== null &&
                provider !== null &&
                !provider.models.some((candidate) => candidate.slug === entry.model);
              const descriptor =
                entry !== null ? reasoningDescriptorFor(provider, entry.model) : null;
              const effort =
                descriptor && entry
                  ? entry.options?.find((option) => option.id === descriptor.id)?.value
                  : undefined;
              const effortLabel = descriptor?.label ?? "Effort";

              return (
                <div
                  key={index}
                  data-failover-layer={index + 1}
                  className="space-y-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] p-2.5"
                >
                  <div className="text-2xs font-medium text-[var(--ink-secondary)]">
                    Fallback {index + 1}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className={labelTextClass}>Provider</span>
                      <select
                        aria-label={`Fallback ${index + 1} provider`}
                        className={inputClass}
                        value={entry?.instanceId ?? ""}
                        disabled={slotDisabled}
                        onChange={(event) => {
                          const nextInstanceId = event.currentTarget.value;
                          if (nextInstanceId === "") {
                            updateChainSlot(index, null);
                            return;
                          }
                          const nextProvider = providers.find(
                            (candidate) => candidate.instanceId === nextInstanceId,
                          );
                          const defaultModel = nextProvider?.models[0]?.slug;
                          if (defaultModel === undefined) return;
                          updateChainSlot(index, {
                            instanceId: nextInstanceId,
                            model: defaultModel,
                          });
                        }}
                      >
                        <option value="">None</option>
                        {providerMissing && entry !== null ? (
                          <option value={entry.instanceId}>{entry.instanceId} (unavailable)</option>
                        ) : null}
                        {providers.map((candidate) => (
                          <option
                            key={candidate.instanceId}
                            value={candidate.instanceId}
                            disabled={candidate.models.length === 0}
                          >
                            {candidate.displayName ?? candidate.instanceId}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className={labelTextClass}>Model</span>
                      <select
                        aria-label={`Fallback ${index + 1} model`}
                        className={inputClass}
                        value={entry?.model ?? ""}
                        disabled={saving || entry === null}
                        onChange={(event) => {
                          if (entry === null) return;
                          const nextModel = event.currentTarget.value;
                          if (nextModel === "") return;
                          updateChainSlot(index, {
                            instanceId: entry.instanceId,
                            model: nextModel,
                          });
                        }}
                      >
                        {entry === null ? <option value="">Select provider</option> : null}
                        {entry !== null && (providerMissing || modelMissing) ? (
                          <option value={entry.model}>{entry.model} (unavailable)</option>
                        ) : null}
                        {(provider?.models ?? []).map((candidate) => (
                          <option key={candidate.slug} value={candidate.slug}>
                            {candidate.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex min-w-0 flex-col gap-1">
                      <span className={labelTextClass}>{effortLabel}</span>
                      <select
                        aria-label={`Fallback ${index + 1} ${effortLabel}`}
                        className={inputClass}
                        value={typeof effort === "string" ? effort : ""}
                        disabled={saving || entry === null || descriptor === null}
                        onChange={(event) => {
                          if (entry === null || descriptor === null) return;
                          const others = (entry.options ?? []).filter(
                            (option) => option.id !== descriptor.id,
                          );
                          const nextOptions =
                            event.currentTarget.value === ""
                              ? others
                              : [
                                  ...others,
                                  { id: descriptor.id, value: event.currentTarget.value },
                                ];
                          updateChainSlot(
                            index,
                            nextOptions.length > 0
                              ? {
                                  instanceId: entry.instanceId,
                                  model: entry.model,
                                  options: nextOptions,
                                }
                              : {
                                  instanceId: entry.instanceId,
                                  model: entry.model,
                                },
                          );
                        }}
                      >
                        <option value="">Default</option>
                        {(descriptor?.options ?? []).map((choice) => (
                          <option key={choice.id} value={choice.id}>
                            {choice.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="space-y-2 border-t border-[var(--hairline-subtle)] pt-3">
          <h4 className="font-medium text-[var(--ink-primary)]">Reporting accounts</h4>
          {poolError ? (
            <p role="status" className="text-2xs text-[var(--ink-muted)]">
              Could not load quota reports.
            </p>
          ) : null}
          {pools?.length === 0 ? (
            <p className="text-2xs text-[var(--ink-muted)]">No accounts are reporting quota.</p>
          ) : null}
          {pools?.map(({ driver, reportingAccounts, windows }) => (
            <div key={driver} className="space-y-1">
              <p className="break-words text-2xs text-[var(--ink-secondary)]">
                {driver} · {reportingAccounts.join(", ")}
              </p>
              <QuotaMicroBars
                layout="stacked"
                windows={windows.map((window) => ({
                  ...window,
                  shortLabel: window.label,
                  paceTickRatio: null,
                  isWarning: window.remainingPercent < 20,
                  resetCountdown: formatResetCountdown(
                    window.nextResetAt === null
                      ? undefined
                      : new Date(window.nextResetAt).toISOString(),
                    Date.now(),
                  ),
                }))}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function ProvidersTab({ open, active, refreshingAll, onActionError }: ProvidersTabProps) {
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
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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
    if (!open || !active) return;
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
  }, [active, antigravityInstanceIdsKey, open, subscribeProviderAuth, unsubscribeProviderAuth]);

  const handleCopyLogin = (key: string, command: string) => {
    if (!command) return;
    void globalThis.navigator?.clipboard?.writeText(command).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1600);
    });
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
    setBusyProviderId(toggleKey);
    onActionError(null);
    try {
      if (provider === null) {
        if (canonicalKey === "glm") {
          await updateSettings({
            patch: {},
            providerInstanceMutation: {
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
    const isGlm = canonicalKey === "glm";
    const isGrok = canonicalKey === "grok" || provider?.driver.toLowerCase() === "grok";
    const glmId = provider?.instanceId ?? DEFAULT_GLM_INSTANCE_ID;
    const isDeepSeek = canonicalKey === "deepseek" || provider?.driver.toLowerCase() === "deepseek";
    const grokId = provider?.instanceId ?? "grok";
    const deepseekId = provider?.instanceId ?? DEFAULT_DEEPSEEK_INSTANCE_ID;
    const instanceId =
      provider?.instanceId ?? (isGlm ? glmId : isGrok ? grokId : isDeepSeek ? deepseekId : null);
    const existingInstance =
      instanceId === null ? undefined : settings?.providerInstances[instanceId];
    const deepseekConflictDriver = isDeepSeek
      ? deepseekInstanceConflictDriver(existingInstance)
      : null;
    const toggleBlocked = isDeepSeek && (settings === null || deepseekConflictDriver !== null);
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
    const binaryKey = isGrok ? "grok" : isDeepSeek ? "deepseek" : canonicalKey;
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
              provider={provider?.driver ?? canonicalKey ?? cardKey}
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
            glmId={glmId}
            provider={provider}
            existingInstance={existingInstance}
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
      {open && active && settings ? (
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

interface GeneralTabProps {
  readonly onActionError: (message: string | null) => void;
  readonly focusIntegrations: boolean;
}

function GeneralTab({ onActionError, focusIntegrations }: GeneralTabProps) {
  const providers = useCockpitStore((state) => state.providers);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const settings = useCockpitStore((state) => state.settings);
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const serverTheme = useCockpitStore((state) => state.serverTheme);
  const uiPrefs = useCockpitStore((state) => state.uiPrefs);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const setShowRawDelegationTools = useCockpitStore((state) => state.setShowRawDelegationTools);
  const setStreamWidth = useCockpitStore((state) => state.setStreamWidth);
  const openInEditor = useCockpitStore((state) => state.openInEditor);

  const [baseDirDraft, setBaseDirDraft] = useState<string | null>(null);
  const [autoSettleDaysDraft, setAutoSettleDaysDraft] = useState<string | null>(null);
  const [savingField, setSavingField] = useState<string | null>(null);
  const [savedField, setSavedField] = useState<string | null>(null);
  const [baseDirError, setBaseDirError] = useState<string | null>(null);
  const [autoSettleError, setAutoSettleError] = useState<string | null>(null);
  const projectRemoval = useCockpitStore((state) => state.settingsProjectRemoval);
  const setProjectRemoval = useCockpitStore((state) => state.setSettingsProjectRemoval);
  const [removeTrigger, setRemoveTrigger] = useState<HTMLElement | null>(null);
  const removingProjectId = projectRemoval?.projectId ?? null;
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clears inline Saved feedback timer on unmount
  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const markFieldSaved = (fieldKey: string) => {
    setSavedField(fieldKey);
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = setTimeout(() => {
      setSavedField((current) => (current === fieldKey ? null : current));
    }, 2000);
  };

  const registeredProjects = useMemo(
    () =>
      Object.values(projectsById)
        .filter((project) => project.archivedAt == null)
        .toSorted((left, right) => left.title.localeCompare(right.title)),
    [projectsById],
  );
  const settleProjectRemoval = (projectId: string) => {
    if (useCockpitStore.getState().settingsProjectRemoval?.projectId === projectId) {
      setProjectRemoval(null);
    }
  };
  const removingProject =
    removingProjectId === null
      ? null
      : (registeredProjects.find((project) => project.id === removingProjectId) ?? null);

  const enabledProvidersWithModels = useMemo(
    () => providers.filter((provider) => provider.enabled && provider.models.length > 0),
    [providers],
  );

  const currentModelValue = encodeModelSelectionKey(settings?.defaultModelSelection);
  const hasCurrentModelOption =
    currentModelValue.length === 0 ||
    enabledProvidersWithModels.some((provider) =>
      provider.models.some(
        (model) =>
          encodeModelSelectionKey({ instanceId: provider.instanceId, model: model.slug }) ===
          currentModelValue,
      ),
    );

  const currentRuntimeMode: WireRuntimeMode = settings?.defaultRuntimeMode ?? "auto";
  const currentRuntimeMeta = RUNTIME_MODE_OPTIONS.find((opt) => opt.id === currentRuntimeMode);
  const currentEnvMode: WireThreadEnvMode = settings?.defaultThreadEnvMode ?? "local";
  const currentInteractionMode = settings?.defaultInteractionMode ?? "default";
  const currentStreamWidth: CockpitStreamWidth = uiPrefs.streamWidth ?? "comfortable";
  const currentThemePreference = settings?.themePreference ?? "obsidian";
  const newWorktreesStartFromOrigin = settings?.newWorktreesStartFromOrigin ?? true;
  const sidebarAutoSettleOnMerge = settings?.sidebarAutoSettleOnMerge ?? false;
  const savedBaseDir = settings?.addProjectBaseDirectory ?? "";
  const savedAutoSettleDays =
    settings?.sidebarAutoSettleAfterDays != null ? String(settings.sidebarAutoSettleAfterDays) : "";

  const baseDirValue = baseDirDraft ?? savedBaseDir;
  const autoSettleDaysValue = autoSettleDaysDraft ?? savedAutoSettleDays;
  const baseDirDirty = baseDirValue.trim() !== savedBaseDir.trim();
  const autoSettleDirty = autoSettleDaysValue.trim() !== savedAutoSettleDays.trim();
  const settingsPath = deriveSettingsPath(serverConfig?.keybindingsConfigPath);

  const runSettingsPatch = async (
    fieldKey: string,
    patch: Parameters<typeof updateSettings>[0]["patch"],
    options?: {
      readonly onSuccess?: () => void;
      readonly onError?: (message: string) => void;
    },
  ) => {
    setSavingField(fieldKey);
    onActionError(null);
    try {
      await updateSettings({ patch });
      options?.onSuccess?.();
    } catch (error) {
      const message = errorMessageOf(error);
      if (options?.onError) {
        options.onError(message);
      } else {
        onActionError(message);
      }
    } finally {
      setSavingField(null);
    }
  };

  const handleSaveBaseDir = (event: FormEvent) => {
    event.preventDefault();
    if (!baseDirDirty) return;
    setBaseDirError(null);
    void runSettingsPatch(
      "addProjectBaseDirectory",
      {
        addProjectBaseDirectory: baseDirValue.trim(),
      },
      {
        onSuccess: () => {
          setBaseDirDraft(null);
          markFieldSaved("addProjectBaseDirectory");
        },
        onError: (message) => setBaseDirError(message),
      },
    );
  };

  const handleSaveAutoSettleDays = (event: FormEvent) => {
    event.preventDefault();
    if (!autoSettleDirty) return;
    const trimmed = autoSettleDaysValue.trim();
    if (trimmed.length === 0) {
      setAutoSettleError(null);
      void runSettingsPatch(
        "sidebarAutoSettleAfterDays",
        { sidebarAutoSettleAfterDays: null },
        {
          onSuccess: () => {
            setAutoSettleDaysDraft(null);
            markFieldSaved("sidebarAutoSettleAfterDays");
          },
          onError: (message) => setAutoSettleError(message),
        },
      );
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!/^\d+$/u.test(trimmed) || !Number.isFinite(parsed) || parsed <= 0) {
      setAutoSettleError("Auto-settle days must be a positive whole number or blank to disable.");
      return;
    }
    setAutoSettleError(null);
    void runSettingsPatch(
      "sidebarAutoSettleAfterDays",
      { sidebarAutoSettleAfterDays: parsed },
      {
        onSuccess: () => {
          setAutoSettleDaysDraft(null);
          markFieldSaved("sidebarAutoSettleAfterDays");
        },
        onError: (message) => setAutoSettleError(message),
      },
    );
  };

  const handleOpenSettingsJson = () => {
    if (!settingsPath) return;
    onActionError(null);
    const editor = resolvePreferredEditor(serverConfig?.availableEditors);
    void openInEditor({ editor, cwd: settingsPath }).catch((error: unknown) => {
      onActionError(errorMessageOf(error));
    });
  };

  return (
    <div className="space-y-5 text-xs">
      <section className="space-y-2.5">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Defaults
        </h3>

        <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="settings-default-model"
              className="font-medium text-[var(--ink-primary)]"
            >
              Default model
            </label>
            <select
              id="settings-default-model"
              aria-label="Default model"
              value={currentModelValue}
              disabled={savingField === "defaultModelSelection"}
              onChange={(event) => {
                const selection = decodeModelSelectionKey(event.target.value);
                void runSettingsPatch("defaultModelSelection", {
                  defaultModelSelection: selection,
                });
              }}
              className="w-64 max-w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:opacity-50"
            >
              <option value="">Automatic (first ready provider)</option>
              {!hasCurrentModelOption && settings?.defaultModelSelection ? (
                <option value={currentModelValue}>
                  {settings.defaultModelSelection.instanceId} /{" "}
                  {settings.defaultModelSelection.model}
                </option>
              ) : null}
              {enabledProvidersWithModels.map((provider) => (
                <optgroup
                  key={provider.instanceId}
                  label={provider.displayName || provider.instanceId}
                >
                  {provider.models.map((model) => (
                    <option
                      key={`${provider.instanceId}:${model.slug}`}
                      value={encodeModelSelectionKey({
                        instanceId: provider.instanceId,
                        model: model.slug,
                      })}
                    >
                      {model.name || model.slug}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="border-t border-[var(--hairline-subtle)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="settings-default-permissions"
                className="font-medium text-[var(--ink-primary)]"
              >
                Default permissions
              </label>
              <select
                id="settings-default-permissions"
                aria-label="Default permissions"
                value={currentRuntimeMode}
                disabled={savingField === "defaultRuntimeMode"}
                onChange={(event) => {
                  const nextMode = event.target.value as WireRuntimeMode;
                  void runSettingsPatch("defaultRuntimeMode", { defaultRuntimeMode: nextMode });
                }}
                className="w-64 max-w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:opacity-50"
              >
                {GENERAL_RUNTIME_MODES.map((modeId) => {
                  const meta = RUNTIME_MODE_OPTIONS.find((item) => item.id === modeId);
                  return (
                    <option key={modeId} value={modeId}>
                      {meta?.label ?? modeId}
                    </option>
                  );
                })}
              </select>
            </div>
            {currentRuntimeMeta ? (
              <p className="mt-1 text-2xs text-[var(--ink-muted)]">
                {currentRuntimeMeta.description}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Default workspace mode</div>
              <div className="text-2xs text-[var(--ink-muted)]">
                Start new threads in the repository root or an isolated git worktree.
              </div>
            </div>
            <div className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5">
              {(
                [
                  { id: "local", label: "Local root" },
                  { id: "worktree", label: "New worktree" },
                ] as const
              ).map((option) => {
                const selected = currentEnvMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    disabled={savingField === "defaultThreadEnvMode"}
                    onClick={() => {
                      if (!selected) {
                        void runSettingsPatch("defaultThreadEnvMode", {
                          defaultThreadEnvMode: option.id,
                        });
                      }
                    }}
                    className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Default interaction mode</div>
              <div className="text-2xs text-[var(--ink-muted)]">
                Start new threads in Plan mode or work directly. Project defaults still apply.
              </div>
            </div>
            <div className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5">
              {(
                [
                  { id: "default", label: "Default" },
                  { id: "plan", label: "Plan" },
                ] as const
              ).map((option) => {
                const selected = currentInteractionMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    disabled={savingField === "defaultInteractionMode"}
                    onClick={() => {
                      if (!selected) {
                        void runSettingsPatch("defaultInteractionMode", {
                          defaultInteractionMode: option.id,
                        });
                      }
                    }}
                    className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <SettingsSwitchRow
            id="settings-worktrees-origin"
            title="New worktrees fetch latest remote ref"
            description="Fetch and branch from origin when creating isolated worktrees."
            checked={newWorktreesStartFromOrigin}
            disabled={savingField === "newWorktreesStartFromOrigin"}
            onToggle={(nextChecked) => {
              void runSettingsPatch("newWorktreesStartFromOrigin", {
                newWorktreesStartFromOrigin: nextChecked,
              });
            }}
          />
        </div>
      </section>

      <section className="space-y-2.5">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Projects & Storage
        </h3>

        <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
          <form onSubmit={handleSaveBaseDir} className="space-y-1.5">
            <label
              htmlFor="settings-project-base-dir"
              className="block font-medium text-[var(--ink-primary)]"
            >
              Clone / Add Project base directory
            </label>
            <div className="flex items-center gap-2">
              <input
                id="settings-project-base-dir"
                type="text"
                value={baseDirValue}
                aria-invalid={baseDirError !== null || undefined}
                onChange={(event) => {
                  setBaseDirDraft(event.target.value);
                  setBaseDirError(null);
                  if (savedField === "addProjectBaseDirectory") setSavedField(null);
                }}
                placeholder="~/Documents/git"
                className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
              />
              {savedField === "addProjectBaseDirectory" && !baseDirDirty ? (
                <span
                  role="status"
                  className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-[var(--status-success)]"
                >
                  <Check className="h-3 w-3" />
                  Saved
                </span>
              ) : null}
              <button
                type="submit"
                disabled={!baseDirDirty || savingField === "addProjectBaseDirectory"}
                className="shrink-0 cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {savingField === "addProjectBaseDirectory" ? "Saving..." : "Save"}
              </button>
            </div>
            {baseDirError ? (
              <p role="alert" className="text-2xs text-[var(--status-failed)]">
                {baseDirError}
              </p>
            ) : null}
          </form>

          <dl className="grid grid-cols-1 gap-2 border-t border-[var(--hairline-subtle)] pt-3 text-2xs">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <dt className="text-[var(--ink-secondary)]">New projects root</dt>
              <dd className="break-all font-mono text-[var(--ink-muted)]">
                {serverConfig?.newProjectsRoot || "Not configured"}
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <dt className="text-[var(--ink-secondary)]">Worktrees directory</dt>
              <dd className="break-all font-mono text-[var(--ink-muted)]">
                {settings?.worktreesDirectory || "Default"}
              </dd>
            </div>
          </dl>

          {registeredProjects.length > 0 ? (
            <div className="space-y-1.5 border-t border-[var(--hairline-subtle)] pt-3">
              <div className="text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]">
                Projects ({registeredProjects.length})
              </div>
              <ul className="max-h-36 space-y-1 overflow-x-hidden overflow-y-auto">
                {registeredProjects.map((project) => {
                  const block = projectRemovalBlock(project, serverConfig);
                  const removeLabel =
                    block === "built-in"
                      ? "Built-in scratch workspace cannot be removed"
                      : block === "loading"
                        ? "Projects can be removed once server settings load"
                        : `Remove project ${project.title}`;
                  return (
                    <li
                      key={project.id}
                      className={`flex items-center justify-between gap-2 rounded-[var(--radius-control)] bg-[var(--surface-subtle)] py-1.5 pr-1 pl-2.5 ${
                        removingProjectId === project.id
                          ? "ring-1 ring-[var(--status-failed)]/40"
                          : ""
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ProjectFavicon project={project} size="sm" />
                        <span className="truncate font-medium text-[var(--ink-primary)]">
                          {project.title}
                        </span>
                      </span>
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
                          {shortenHomePath(project.workspaceRoot)}
                        </span>
                        <button
                          type="button"
                          disabled={block !== null || projectRemoval?.pending === true}
                          onClick={(event) => {
                            setRemoveTrigger(event.currentTarget);
                            setProjectRemoval({ projectId: project.id, pending: false });
                          }}
                          aria-label={removeLabel}
                          title={
                            block === null ? "Remove project (files on disk are kept)" : removeLabel
                          }
                          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-[var(--ink-muted)]"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
              {removingProject !== null ? (
                <RemoveProjectConfirm
                  key={removingProject.id}
                  project={removingProject}
                  returnFocusTo={removeTrigger}
                  onCancel={settleProjectRemoval}
                  onRemoved={settleProjectRemoval}
                  onPendingChange={(projectId, pending) => {
                    if (
                      useCockpitStore.getState().settingsProjectRemoval?.projectId === projectId
                    ) {
                      setProjectRemoval({ projectId, pending });
                    }
                  }}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="space-y-2.5">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Timeline & Cockpit
        </h3>

        <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-[var(--ink-primary)]">Theme</div>
                <div className="text-2xs text-[var(--ink-muted)]">
                  Use the default Obsidian palette or live-sync dark Material 3 tokens from
                  Caelestia.
                </div>
              </div>
              <div
                role="group"
                aria-label="Theme"
                className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5"
              >
                {(
                  [
                    { id: "obsidian", label: "Obsidian (default)" },
                    { id: "caelestia", label: "Caelestia M3 (live)" },
                  ] as const
                ).map((option) => {
                  const selected = currentThemePreference === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={savingField === "themePreference"}
                      onClick={() => {
                        if (!selected) {
                          void runSettingsPatch("themePreference", {
                            themePreference: option.id,
                          });
                        }
                      }}
                      className={`cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors disabled:opacity-50 ${
                        selected
                          ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {serverTheme?.active === "caelestia" ? (
              <p
                role="status"
                data-theme-status="caelestia"
                className="text-2xs text-[var(--status-success)]"
              >
                {serverTheme.schemeName
                  ? `Active scheme: ${serverTheme.schemeName}`
                  : "Active scheme: Caelestia M3"}
              </p>
            ) : serverTheme?.active === "obsidian" && serverTheme.fallbackReason ? (
              <p
                role="status"
                data-theme-status="fallback"
                className="text-2xs text-[var(--status-needs-you)]"
              >
                Fallback to Obsidian: {serverTheme.fallbackReason}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Stream width</div>
              <div className="text-2xs text-[var(--ink-muted)]">
                Maximum reading measure for the thread stream and composer.
              </div>
            </div>
            <div
              role="group"
              aria-label="Stream width"
              className="inline-flex rounded-[var(--radius-control)] bg-[var(--surface-subtle)] p-0.5"
            >
              {STREAM_WIDTH_OPTIONS.map((option) => {
                const selected = currentStreamWidth === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setStreamWidth(option.id)}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <span>{option.label}</span>
                    <span className="font-mono text-2xs font-normal text-[var(--ink-muted)]">
                      {option.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <form
            onSubmit={handleSaveAutoSettleDays}
            className="space-y-1.5 border-t border-[var(--hairline-subtle)] pt-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <label
                  htmlFor="settings-auto-settle-days"
                  className="font-medium text-[var(--ink-primary)]"
                >
                  Auto-settle inactive threads after (days)
                </label>
                <div className="text-2xs text-[var(--ink-muted)]">
                  Leave blank to keep threads active until settled manually.
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {savedField === "sidebarAutoSettleAfterDays" && !autoSettleDirty ? (
                  <span
                    role="status"
                    className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-[var(--status-success)]"
                  >
                    <Check className="h-3 w-3" />
                    Saved
                  </span>
                ) : null}
                <input
                  id="settings-auto-settle-days"
                  type="number"
                  min={1}
                  step={1}
                  value={autoSettleDaysValue}
                  aria-invalid={autoSettleError !== null || undefined}
                  onChange={(event) => {
                    setAutoSettleDaysDraft(event.target.value);
                    setAutoSettleError(null);
                    if (savedField === "sidebarAutoSettleAfterDays") setSavedField(null);
                  }}
                  placeholder="Off"
                  className="tabular-nums w-20 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!autoSettleDirty || savingField === "sidebarAutoSettleAfterDays"}
                  className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {savingField === "sidebarAutoSettleAfterDays" ? "Saving..." : "Save"}
                </button>
              </div>
            </div>
            {autoSettleError ? (
              <p role="alert" className="text-2xs text-[var(--status-failed)]">
                {autoSettleError}
              </p>
            ) : null}
          </form>

          <SettingsSwitchRow
            id="settings-auto-settle-merge"
            title="Auto-settle thread on PR merge"
            description="Move threads to Settled automatically once their linked PR merges."
            checked={sidebarAutoSettleOnMerge}
            disabled={savingField === "sidebarAutoSettleOnMerge"}
            onToggle={(nextChecked) => {
              void runSettingsPatch("sidebarAutoSettleOnMerge", {
                sidebarAutoSettleOnMerge: nextChecked,
              });
            }}
          />

          <SettingsSwitchRow
            id="settings-raw-delegation-tools"
            title="Show raw delegation tool calls in timeline"
            description="Display low-level subagent dispatch and status tool rows alongside wave cards."
            checked={uiPrefs.showRawDelegationTools}
            onToggle={(nextChecked) => setShowRawDelegationTools(nextChecked)}
          />
        </div>
      </section>

      <VerifyGatesSection onActionError={onActionError} />

      <ServerRuntimeSection onActionError={onActionError} />

      <IntegrationsSection focus={focusIntegrations} onActionError={onActionError} />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
        <button
          type="button"
          disabled={settingsPath === null}
          onClick={handleOpenSettingsJson}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCode2 className="h-3.5 w-3.5" />
          Open settings.json in editor
        </button>
        {settingsPath ? (
          <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
            {settingsPath}
          </span>
        ) : null}
      </div>
    </div>
  );
}

interface KeybindingsTabProps {
  readonly onActionError: (message: string | null) => void;
}

function KeybindingsTab({ onActionError }: KeybindingsTabProps) {
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const serverConfigIssues = useCockpitStore((state) => state.serverConfig.issues);
  const openInEditor = useCockpitStore((state) => state.openInEditor);

  const keybindingsPath = serverConfig?.keybindingsConfigPath?.trim() || null;
  const issues = serverConfigIssues.length > 0 ? serverConfigIssues : (serverConfig?.issues ?? []);

  const handleOpenKeybindings = () => {
    if (!keybindingsPath) return;
    onActionError(null);
    const editor = resolvePreferredEditor(serverConfig?.availableEditors);
    void openInEditor({ editor, cwd: keybindingsPath }).catch((error: unknown) => {
      onActionError(errorMessageOf(error));
    });
  };

  return (
    <div className="space-y-4 text-xs">
      <p className="text-2xs text-[var(--ink-secondary)]">
        Letter shortcuts follow your keyboard layout (AZERTY-safe). Number shortcuts use the number
        row keys on any layout.
      </p>

      <div className="overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] shadow-[var(--edge-light)]">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] text-2xs uppercase tracking-wide text-[var(--ink-muted)]">
              <th className="px-3 py-2 font-semibold">Shortcut</th>
              <th className="px-3 py-2 font-semibold">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--hairline-subtle)]">
            {KEYBINDING_REFERENCE_ROWS.map((row) => (
              <tr key={row.shortcut}>
                <td className="w-[132px] px-3 py-2 align-middle">
                  <kbd className="cockpit-kbd">{row.shortcut}</kbd>
                </td>
                <td className="px-3 py-2 text-[var(--ink-secondary)]">{row.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {issues.length > 0 ? (
        <section className="space-y-1.5 rounded-[var(--radius-card)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] p-3.5">
          <div className="flex items-center gap-1.5 font-medium text-[var(--status-needs-you)]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>Keybindings configuration issues ({issues.length})</span>
          </div>
          <ul className="space-y-1 text-2xs text-[var(--ink-secondary)]">
            {issues.map((issue) => (
              <li
                key={`${issue.kind}:${issue.kind === "keybindings.invalid-entry" ? issue.index : "root"}:${issue.message}`}
                className="font-mono text-2xs"
              >
                [{issue.kind}
                {issue.kind === "keybindings.invalid-entry" ? ` #${issue.index}` : ""}]{" "}
                {issue.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
        <button
          type="button"
          disabled={keybindingsPath === null}
          onClick={handleOpenKeybindings}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCode2 className="h-3.5 w-3.5" />
          Open keybindings.json
        </button>
        {keybindingsPath ? (
          <span className="truncate font-mono text-2xs text-[var(--ink-muted)]">
            {keybindingsPath}
          </span>
        ) : null}
      </div>
    </div>
  );
}

type BridgeProbeState =
  | { readonly kind: "idle" }
  | { readonly kind: "result"; readonly result: WireClaudeVilleFocusResult }
  | { readonly kind: "error"; readonly message: string };

function IntegrationsSection({
  focus,
  onActionError,
}: {
  readonly focus: boolean;
  readonly onActionError: (message: string | null) => void;
}) {
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const settings = useCockpitStore((state) => state.settings);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const showClaudeVillePortraits = useCockpitStore(
    (state) => state.uiPrefs.showClaudeVillePortraits !== false,
  );
  const setShowClaudeVillePortraits = useCockpitStore((state) => state.setShowClaudeVillePortraits);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);
  const portraitStatus = useClaudeVillePortraitStatus(true);

  const [testing, setTesting] = useState(false);
  const [savingSwitch, setSavingSwitch] = useState<string | null>(null);
  const [probeState, setProbeState] = useState<BridgeProbeState>({ kind: "idle" });
  const scrollIntoViewOnMount = useCallback((node: HTMLElement | null) => {
    node?.scrollIntoView?.({ block: "start" });
  }, []);

  const waylandPresence = settings?.waylandPresence === true;

  const updateIntegrationSetting = async (
    fieldKey: string,
    patch: Parameters<typeof updateSettings>[0]["patch"],
  ) => {
    setSavingSwitch(fieldKey);
    onActionError(null);
    try {
      await updateSettings({ patch });
    } catch (error) {
      onActionError(errorMessageOf(error));
    } finally {
      setSavingSwitch(null);
    }
  };

  const telemetryCounts = useMemo(
    () => countEligibleBridgeSubagents(subagentTelemetryByKey),
    [subagentTelemetryByKey],
  );

  const handleTestConnection = async () => {
    if (testing) return;
    setTesting(true);
    void refreshClaudeVillePortraitStatus({ force: true });
    try {
      const result = await focusInClaudeVille({});
      setProbeState({ kind: "result", result });
    } catch (error) {
      setProbeState({ kind: "error", message: errorMessageOf(error) });
    } finally {
      setTesting(false);
    }
  };

  const bridgeFacts: ReadonlyArray<{ readonly label: string; readonly value: ReactNode }> = [
    { label: "Loopback URL", value: CLAUDEVILLE_LOOPBACK_URL },
    { label: "Protocol", value: CLAUDEVILLE_PROTOCOL },
    { label: "Hyprland WMClass", value: CLAUDEVILLE_HYPRLAND_WMCLASS },
    { label: "Token path", value: CLAUDEVILLE_TOKEN_PATH_HINT },
    {
      label: "Eligible subagents",
      value: (
        <>
          <span className="tabular-nums font-semibold text-[var(--ink-primary)]">
            {telemetryCounts.eligible}
          </span>
          <span className="text-[var(--ink-muted)]">
            {" "}
            (excludes provider-native, {telemetryCounts.total} total tracked)
          </span>
        </>
      ),
    },
  ];

  return (
    <section
      id="settings-integrations"
      ref={focus ? scrollIntoViewOnMount : undefined}
      className="space-y-2.5"
    >
      <h3 className="text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
        Integrations
      </h3>

      <div className="space-y-3 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 shadow-[var(--edge-light)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium text-[var(--ink-primary)]">ClaudeVille bridge</div>
            <div className="text-2xs text-[var(--ink-muted)]">
              Streams app-owned subagent telemetry to ClaudeVille over loopback only.
            </div>
          </div>
          <span
            role="status"
            data-claudeville-status={portraitStatus.available ? "available" : "unavailable"}
            title={
              portraitStatus.available && portraitStatus.assetVersion
                ? `Portrait asset version: ${portraitStatus.assetVersion}`
                : undefined
            }
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-2xs font-medium ${
              portraitStatus.available
                ? "bg-[var(--status-success-surface)] text-[var(--status-success)]"
                : "bg-[var(--surface-chip)] text-[var(--ink-muted)]"
            }`}
          >
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                backgroundColor: portraitStatus.available
                  ? "var(--status-success)"
                  : "var(--ink-muted)",
              }}
            />
            <span>
              {portraitStatus.available
                ? portraitStatus.assetVersion
                  ? `Portraits: Available · ${portraitStatus.assetVersion}`
                  : "Portraits: Available"
                : "Portraits: Unavailable"}
            </span>
          </span>
        </div>

        <SettingsSwitchRow
          id="settings-claudeville-portraits"
          title="Show ClaudeVille agent portraits"
          description="Display pixel-art ClaudeVille villager portraits in the navigation rail, fleet, waves, and inspector when ClaudeVille is running on loopback."
          checked={showClaudeVillePortraits}
          onToggle={(nextChecked) => setShowClaudeVillePortraits(nextChecked)}
        />

        <SettingsSwitchRow
          id="settings-wayland-presence"
          title="Wayland / Hyprland presence"
          description="Publish local workspace status for Wayland and Hyprland desktop integrations."
          checked={waylandPresence}
          disabled={savingSwitch === "waylandPresence"}
          onToggle={(nextChecked) => {
            void updateIntegrationSetting("waylandPresence", { waylandPresence: nextChecked });
          }}
        />

        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-t border-[var(--hairline-subtle)] pt-3 text-2xs">
          {bridgeFacts.map((fact) => (
            <div key={fact.label} className="contents">
              <dt className="text-[var(--ink-muted)]">{fact.label}</dt>
              <dd className="min-w-0 font-mono break-all text-[var(--ink-secondary)]">
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
          <div className="text-2xs text-[var(--ink-muted)]">
            Ping ClaudeVille on loopback and raise its window if running.
          </div>
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestConnection()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Radio className="h-3.5 w-3.5" />
            {testing ? "Testing..." : "Test Connection / Focus ClaudeVille"}
          </button>
        </div>

        {probeState.kind === "result" ? (
          probeState.result.ok && probeState.result.status === "focused" ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--status-success)]/35 bg-[var(--status-success-surface)] px-3 py-2 text-2xs text-[var(--status-success)]"
            >
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                <div className="font-medium">Connected / Focused</div>
                {probeState.result.detail ? (
                  <div className="text-2xs text-[var(--ink-secondary)]">
                    {probeState.result.detail}
                  </div>
                ) : null}
              </div>
            </div>
          ) : probeState.result.status === "unreachable" ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] px-3 py-2 text-2xs text-[var(--status-needs-you)]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                <div className="font-medium">
                  Offline / Unreachable: start ClaudeVille on 127.0.0.1:4000
                </div>
                {probeState.result.detail ? (
                  <div className="text-2xs text-[var(--ink-secondary)]">
                    {probeState.result.detail}
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div
              role="alert"
              className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-2xs text-[var(--status-failed)]"
            >
              Bridge rejected request
              {probeState.result.detail ? `: ${probeState.result.detail}` : "."}
            </div>
          )
        ) : null}

        {probeState.kind === "error" ? (
          <div
            role="alert"
            className="rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-2xs text-[var(--status-failed)]"
          >
            {probeState.message}
          </div>
        ) : null}
      </div>
    </section>
  );
}

const NARROW_SETTINGS_BREAKPOINT_PX = 640;

export function SettingsModal({ open, tab, onTabChange, onClose }: SettingsModalProps) {
  const providers = useCockpitStore((state) => state.providers);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const settingsDirty = useCockpitStore((state) => state.settingsDirty);
  const discardPrompt = useCockpitStore((state) => state.settingsDiscardPrompt);
  const setSettingsDirty = useCockpitStore((state) => state.setSettingsDirty);
  const setSettingsDiscardPrompt = useCockpitStore((state) => state.setSettingsDiscardPrompt);

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(
    () => readViewportWidth() < NARROW_SETTINGS_BREAKPOINT_PX,
  );

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<SettingsModalTab, HTMLButtonElement | null>>>({});
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);
  const discardPromptOpen = discardPrompt !== null;

  useRestoreFocus(open, dialogRef);

  const requestClose = useCallback(() => {
    const state = useCockpitStore.getState();
    if (state.settingsDirty || state.settingsProjectRemoval !== null) state.closeSettingsModal();
    else onClose();
  }, [onClose]);

  const requestTab = (next: SettingsModalTab) => {
    setActionError(null);
    if (settingsDirty && next !== tab) {
      setSettingsDiscardPrompt(next);
      return false;
    }
    onTabChange(next);
    return true;
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- moves DOM focus to the safe choice when the discard prompt appears
  useEffect(() => {
    if (discardPromptOpen) keepEditingRef.current?.focus();
  }, [discardPromptOpen]);

  const handleDiscard = () => {
    const target = discardPrompt;
    setSettingsDirty(false);
    if (target === "close" || target === null) onClose();
    else onTabChange(target);
  };

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- syncs tablist aria-orientation with responsive horizontal/vertical layout on viewport resize
  useEffect(() => {
    if (!open) return;
    const handleResize = () => {
      setIsNarrow(readViewportWidth() < NARROW_SETTINGS_BREAKPOINT_PX);
    };
    handleResize();
    globalThis.window?.addEventListener("resize", handleResize);
    return () => {
      globalThis.window?.removeEventListener("resize", handleResize);
    };
  }, [open]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- traps Tab focus and intercepts Escape in capture phase while modal is open
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
        return;
      }
      handleModalFocusTrap(event, dialogRef.current);
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, requestClose]);

  const providerCounts = useMemo(() => {
    const canonicalProviders = CANONICAL_SETTINGS_PROVIDERS.map((spec) =>
      findProviderForCanonicalKey(providers, spec.key),
    );
    const matchedIds = new Set(
      canonicalProviders
        .map((provider) => provider?.instanceId)
        .filter((id): id is string => typeof id === "string"),
    );
    const extraProviders = providers.filter((provider) => !matchedIds.has(provider.instanceId));
    const total = CANONICAL_SETTINGS_PROVIDERS.length + extraProviders.length;
    const ready = [...canonicalProviders, ...extraProviders].filter(
      (provider) => provider !== null && provider.enabled && provider.status === "ready",
    ).length;
    return { ready, total };
  }, [providers]);

  const handleRefreshAll = async () => {
    if (refreshingAll) return;
    setRefreshingAll(true);
    setActionError(null);
    try {
      await refreshProviders({ fresh: true, refreshModels: true });
    } catch (error) {
      setActionError(errorMessageOf(error));
    } finally {
      setRefreshingAll(false);
    }
  };

  if (!open) return null;

  const activeTab = tab === "bridge" ? "general" : tab;
  const activeNav = NAV_TABS.find((item) => item.id === activeTab) ?? NAV_TABS[0]!;

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % NAV_TABS.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + NAV_TABS.length) % NAV_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = NAV_TABS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = NAV_TABS[nextIndex]!;
    if (requestTab(nextTab.id)) tabButtonRefs.current[nextTab.id]?.focus();
  };

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        tabIndex={-1}
        className="flex h-[min(640px,calc(100vh-48px))] w-[780px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)] focus:outline-none max-sm:flex-col"
      >
        <nav
          aria-label="Settings sections"
          className="flex w-[188px] shrink-0 flex-col gap-1 border-r border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-2.5 max-sm:w-full max-sm:flex-row max-sm:overflow-x-auto max-sm:overflow-y-hidden max-sm:border-r-0 max-sm:border-b"
        >
          <div className="px-2.5 py-1.5 text-2xs font-semibold uppercase tracking-wide text-[var(--ink-muted)] max-sm:hidden">
            Settings
          </div>
          <div
            role="tablist"
            aria-label="Settings tabs"
            aria-orientation={isNarrow ? "horizontal" : "vertical"}
            className="flex flex-col gap-0.5 max-sm:flex-row"
          >
            {NAV_TABS.map((item, index) => {
              const selected = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    tabButtonRefs.current[item.id] = el;
                  }}
                  id={`settings-tab-${item.id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={`settings-tabpanel-${item.id}`}
                  tabIndex={selected ? 0 : -1}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  onClick={() => requestTab(item.id)}
                  className={`flex cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-xs font-medium whitespace-nowrap transition-colors ${
                    selected
                      ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                      : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-canvas)]">
          <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-popover)] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              {activeTab === "providers" ? (
                <h2 className="tabular-nums truncate text-sm font-semibold text-[var(--ink-primary)]">
                  Providers · {providerCounts.ready}/{providerCounts.total} ready
                </h2>
              ) : (
                <h2 className="truncate text-sm font-semibold text-[var(--ink-primary)]">
                  {activeNav.label}
                </h2>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {activeTab === "providers" ? (
                <button
                  type="button"
                  disabled={refreshingAll}
                  onClick={() => void handleRefreshAll()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-transparent px-2.5 py-1 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCw className="h-3 w-3" />
                  {refreshingAll ? "Refreshing..." : "Refresh All"}
                </button>
              ) : null}

              <button
                type="button"
                onClick={requestClose}
                aria-label="Close settings"
                className="cursor-pointer rounded-[var(--radius-control)] border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>

          {discardPrompt !== null ? (
            <div
              role="alertdialog"
              aria-label="Discard unsaved roster edits"
              className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] px-3 py-1.5 text-2xs text-[var(--ink-primary)]"
            >
              <span>Discard unsaved roster edits?</span>
              <span className="flex items-center gap-1.5">
                <button
                  ref={keepEditingRef}
                  type="button"
                  onClick={() => setSettingsDiscardPrompt(null)}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  Keep editing
                </button>
                <button
                  type="button"
                  onClick={handleDiscard}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--status-failed)] hover:bg-[var(--surface-hover)]"
                >
                  Discard
                </button>
              </span>
            </div>
          ) : null}

          {actionError ? (
            <div
              role="alert"
              className="mx-4 mt-3 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-1.5 text-2xs text-[var(--status-failed)]"
            >
              {actionError}
            </div>
          ) : null}

          <div
            id={`settings-tabpanel-${activeNav.id}`}
            role="tabpanel"
            aria-labelledby={`settings-tab-${activeNav.id}`}
            className="scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4"
          >
            {activeTab === "providers" ? (
              <ProvidersTab
                open={open}
                active
                refreshingAll={refreshingAll}
                onActionError={setActionError}
              />
            ) : null}
            {activeTab === "general" ? (
              <GeneralTab onActionError={setActionError} focusIntegrations={tab === "bridge"} />
            ) : null}
            {activeTab === "teams" ? <TeamsSettingsTab onActionError={setActionError} /> : null}
            {activeTab === "keybindings" ? <KeybindingsTab onActionError={setActionError} /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

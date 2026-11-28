import type {
  WireClaudeVilleFocusResult,
  WireModelSelection,
  WireProviderAuthState,
  WireProviderInstanceConfig,
  WireProviderStatus,
  WireRuntimeMode,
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
  X,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

import {
  deriveSettingsPath,
  findProviderForCanonicalKey,
  resolvePreferredEditor,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore, type SettingsModalTab } from "../state/cockpitStore.ts";
import type { CockpitStreamWidth } from "../state/localPersistence.ts";
import {
  CANONICAL_PROVIDER_META,
  RUNTIME_MODE_OPTIONS,
  type CanonicalProviderKey,
} from "../state/providerOptions.ts";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { shortenHomePath } from "./ProjectSwitcher.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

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
const GLM_API_KEY_HINT =
  "Requires Z_AI_API_KEY (or ZAI_API_KEY) in the Hobotnica systemd user environment.";

const CLAUDEVILLE_LOOPBACK_URL = "Loopback default (127.0.0.1:4000)";
const CLAUDEVILLE_PROTOCOL = "hobotnica-telemetry.v1";
const CLAUDEVILLE_HYPRLAND_WMCLASS = "chrome-127.0.0.1__-Hobotnica";
const CLAUDEVILLE_TOKEN_PATH_HINT = "$HOBOTNICA_HOME/userdata/claudeville-bridge-token";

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
  { id: "keybindings", label: "Keybindings", icon: <Keyboard className="h-3.5 w-3.5 shrink-0" /> },
  {
    id: "bridge",
    label: "ClaudeVille Bridge",
    icon: <Radio className="h-3.5 w-3.5 shrink-0" />,
  },
];

interface KeybindingReferenceRow {
  readonly shortcut: string;
  readonly codeHint: string;
  readonly description: string;
}

const KEYBINDING_REFERENCE_ROWS: ReadonlyArray<KeybindingReferenceRow> = [
  { shortcut: "Ctrl+K", codeHint: "KeyK", description: "Open Command Palette" },
  { shortcut: "Ctrl+,", codeHint: "Comma", description: "Open Settings" },
  { shortcut: "Alt+M", codeHint: "KeyM", description: "Open Model Picker" },
  {
    shortcut: "Ctrl+1..9",
    codeHint: "Digit1-9",
    description: "Select numbered visible model in Model Picker",
  },
  { shortcut: "Alt+1", codeHint: "Digit1", description: "Focus or toggle Navigation Rail" },
  { shortcut: "Alt+2", codeHint: "Digit2", description: "Focus Composer" },
  { shortcut: "Alt+3", codeHint: "Digit3", description: "Toggle Fleet Rail" },
  { shortcut: "Alt+4", codeHint: "Digit4", description: "Focus or toggle Live Child Inspector" },
  { shortcut: "Alt+]", codeHint: "BracketRight", description: "Toggle Half-tile Split" },
  { shortcut: "Alt+C", codeHint: "KeyC", description: "Toggle Council Compare" },
  { shortcut: "Alt+P", codeHint: "KeyP", description: "Pin active subagent to Compare" },
  { shortcut: "Alt+U", codeHint: "KeyU", description: "Jump to next Needs You item" },
  { shortcut: "Enter", codeHint: "Enter", description: "Send message (or Queue while active)" },
  {
    shortcut: "Ctrl+Enter",
    codeHint: "Enter",
    description: "Steer active run immediately (or Send)",
  },
  { shortcut: "Escape", codeHint: "Escape", description: "Close active modal, popover, or panel" },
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

function statusColorFor(provider: WireProviderStatus | null): string {
  if (provider === null || !provider.enabled || provider.status === "disabled") {
    return "var(--ink-muted)";
  }
  if (provider.status === "ready") return "var(--provider-codex)";
  if (provider.status === "warning") return "var(--status-needs-you)";
  if (provider.status === "error") return "var(--status-failed)";
  return "var(--ink-muted)";
}

function statusLabelFor(provider: WireProviderStatus | null): string {
  if (provider === null) return "Not configured";
  if (!provider.enabled || provider.status === "disabled") return "Disabled";
  if (provider.status === "ready") return "Ready";
  if (provider.status === "warning") return "Warning";
  return "Error";
}

const FOCUSABLE_SELECTOR = [
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") return false;
    if (el.closest("[hidden], [inert]")) return false;
    return true;
  });
}

function handleModalFocusTrap(container: HTMLElement | null, event: KeyboardEvent): void {
  if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey || !container) {
    return;
  }
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = globalThis.document?.activeElement;
  const activeInside = active instanceof HTMLElement && container.contains(active);

  if (event.shiftKey) {
    if (!activeInside || active === first || active === container) {
      event.preventDefault();
      last.focus();
    }
  } else if (!activeInside || active === last || active === container) {
    event.preventDefault();
    first.focus();
  }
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

function extractLocalAcpConfig(instance: WireProviderInstanceConfig | undefined): {
  readonly rawConfig: Readonly<Record<string, unknown>>;
  readonly commandPath: string;
  readonly commandArgs: ReadonlyArray<string>;
  readonly hasCommandArgs: boolean;
  readonly commandArgsText: string;
} {
  const rawConfig =
    instance &&
    typeof instance.config === "object" &&
    instance.config !== null &&
    !Array.isArray(instance.config)
      ? (instance.config as Readonly<Record<string, unknown>>)
      : {};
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
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
}

function ProviderThreePartStatus({
  provider,
  configuredCommandPath,
  refreshing,
  onRefresh,
}: ProviderThreePartStatusProps) {
  const isDisabled = provider !== null && !provider.enabled;
  const binaryText =
    provider === null
      ? "Not configured"
      : isDisabled
        ? "Disabled"
        : provider.installed
          ? "Installed"
          : "Missing";
  const binaryColor =
    provider === null || isDisabled
      ? "var(--ink-muted)"
      : provider.installed
        ? "var(--provider-codex)"
        : "var(--status-failed)";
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
      ? "var(--provider-codex)"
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
    <div className="mt-2.5 grid grid-cols-3 gap-2 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] p-2.5 text-[11px] max-sm:grid-cols-1">
      <div className="min-w-0">
        <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
          Binary
        </div>
        <div className="mt-0.5 flex items-center gap-1.5">
          <span className="font-medium" style={{ color: binaryColor }}>
            {binaryText}
          </span>
          {binaryDetail ? (
            <span className="truncate font-mono text-[10px] text-[var(--ink-muted)]">
              {binaryDetail}
            </span>
          ) : null}
        </div>
      </div>

      <div className="min-w-0">
        <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
          Account
        </div>
        <div className="mt-0.5 flex min-w-0 flex-col">
          <span className="font-medium" style={{ color: accountColor }}>
            {accountLabel}
          </span>
          {accountDetail ? (
            <span className="truncate text-[10px] text-[var(--ink-secondary)]">
              {accountDetail}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Models
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            <span className="tabular-nums font-mono font-medium text-[var(--ink-primary)]">
              {modelCount} {modelCount === 1 ? "model" : "models"}
            </span>
            {zeroModelsWarning ? (
              <span className="rounded-full bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 text-[10px] text-[var(--status-needs-you)]">
                Catalog empty
              </span>
            ) : null}
          </div>
        </div>
        {provider !== null ? (
          <button
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
            aria-label={`Refresh ${provider.displayName || provider.instanceId}`}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-transparent px-2 py-1 text-[10px] font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className="h-2.5 w-2.5" />
            {refreshing ? "..." : "Refresh"}
          </button>
        ) : null}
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
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2 text-[11px]">
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-[var(--ink-primary)]">
              {phase === "starting"
                ? "Connecting to Antigravity..."
                : "Verifying sign-in & loading models..."}
            </div>
            {authState?.message ? (
              <div className="text-[10px] text-[var(--ink-secondary)]">{authState.message}</div>
            ) : null}
          </div>
          {authState?.flowId ? (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleCancel()}
              className="cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)] disabled:opacity-50"
            >
              Cancel
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "waiting" ? (
        <div className="space-y-2 rounded-lg border border-[var(--provider-gemini)]/40 bg-[var(--surface-canvas)] p-3 text-[11px]">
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
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--provider-gemini)]/55 bg-[var(--surface-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-primary)] hover:border-[var(--provider-gemini)]"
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
                  className="cursor-pointer rounded-lg px-2.5 py-1 text-[11px] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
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
              className="min-w-0 flex-1 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={busyAction !== null || codeInput.trim().length === 0 || !authState?.flowId}
              className="shrink-0 cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[11px] font-medium text-[var(--accent-primary-foreground)] hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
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
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--provider-gemini)]/50 bg-[var(--provider-gemini)]/10 px-2.5 py-1 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--provider-gemini)] hover:bg-[var(--provider-gemini)]/18 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <KeyRound className="h-3 w-3 text-[var(--provider-gemini)]" />
              <span>{isAuthenticated ? "Switch to agy CLI sign-in" : "Use agy CLI sign-in"}</span>
              {agyCliImportMethod.accountEmail ? (
                <span className="font-mono text-[10px] font-normal text-[var(--ink-secondary)]">
                  ({agyCliImportMethod.accountEmail})
                </span>
              ) : null}
            </button>
          ) : null}

          <button
            type="button"
            disabled={busyAction !== null || !provider.enabled}
            onClick={() => void handleStartAuth(ANTIGRAVITY_GOOGLE_METHOD_ID)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ExternalLink className="h-3 w-3 text-[var(--ink-secondary)]" />
            Sign in with Google
          </button>

          {isAuthenticated ? (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleSignOut()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <LogOut className="h-3 w-3" />
              {busyAction === "logout" ? "Signing out..." : "Sign out"}
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "succeeded" && authState?.message && !localError ? (
        <p className="flex items-center gap-1.5 rounded-lg border border-[var(--status-success)]/35 bg-[var(--status-success-surface)] px-2.5 py-1.5 text-[11px] text-[var(--status-success)]">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{authState.message}</span>
        </p>
      ) : null}

      {errorBannerText ? (
        <p
          role="alert"
          className="rounded-lg border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-[11px] text-[var(--status-failed)]"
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
          <span className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Executable path
          </span>
          <input
            type="text"
            value={commandPathValue}
            onChange={(event) => setPathDraft(event.target.value)}
            placeholder={DEFAULT_GLM_COMMAND_PATH}
            aria-label="GLM executable path"
            className="min-w-0 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
          />
        </label>

        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Extra args (optional)
          </span>
          <input
            type="text"
            value={commandArgsValue}
            onChange={(event) => setArgsDraft(event.target.value)}
            placeholder="--stdio"
            aria-label="GLM extra args"
            className="min-w-0 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
          />
        </label>

        <button
          type="submit"
          disabled={saving}
          className="cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? "Testing..." : "Save & Test"}
        </button>
      </form>

      {shouldShowGlmApiKeyHint(provider) ? (
        <p className="rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-[11px] text-[var(--ink-secondary)]">
          {GLM_API_KEY_HINT}
        </p>
      ) : null}

      {feedback ? (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
            feedback.kind === "error"
              ? "border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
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

function ProvidersTab({ open, active, refreshingAll, onActionError }: ProvidersTabProps) {
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings);
  const providerAuthByInstanceId = useCockpitStore((state) => state.providerAuthByInstanceId);
  const subscribeProviderAuth = useCockpitStore((state) => state.subscribeProviderAuth);
  const unsubscribeProviderAuth = useCockpitStore((state) => state.unsubscribeProviderAuth);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const updateSettings = useCockpitStore((state) => state.updateSettings);

  const [busyToggleId, setBusyToggleId] = useState<string | null>(null);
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Antigravity auth state stream only while the Providers tab is visible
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
    if (busyToggleId !== null) return;
    setBusyToggleId(toggleKey);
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
      setBusyToggleId(null);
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
    const isBusy = busyToggleId === cardKey;
    const isRefreshing =
      refreshingAll || (provider !== null && refreshingInstanceId === provider.instanceId);
    const displayName = provider?.displayName || defaultLabel;
    const isAntigravity = isAntigravityProvider(provider, canonicalKey);
    const isGlm = canonicalKey === "glm";
    const glmId = provider?.instanceId ?? DEFAULT_GLM_INSTANCE_ID;
    const existingInstance =
      provider !== null
        ? settings?.providerInstances?.[provider.instanceId]
        : isGlm
          ? settings?.providerInstances?.[DEFAULT_GLM_INSTANCE_ID]
          : undefined;
    const configuredCommandPath =
      existingInstance &&
      typeof existingInstance.config === "object" &&
      existingInstance.config !== null &&
      !Array.isArray(existingInstance.config) &&
      typeof (existingInstance.config as Readonly<Record<string, unknown>>).commandPath === "string"
        ? String((existingInstance.config as Readonly<Record<string, unknown>>).commandPath)
        : null;
    const diagnosticText = provider?.unavailableReason ?? provider?.message ?? null;
    const showCliLoginChip =
      loginCommand.length > 0 && (provider === null || provider.auth.status !== "authenticated");

    return (
      <li
        key={cardKey}
        data-provider-card={cardKey}
        className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 text-xs"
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
              <span className="tabular-nums rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] text-[var(--ink-muted)]">
                v{provider.version}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className="rounded-full bg-white/[0.05] px-2 py-0.5 text-[10px] font-medium"
              style={{ color: statusColorFor(provider) }}
            >
              {statusLabelFor(provider)}
            </span>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleToggleProvider(cardKey, provider, canonicalKey)}
              className="cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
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
          refreshing={isRefreshing}
          onRefresh={() => {
            if (provider !== null) void handleRefreshOne(provider.instanceId);
          }}
        />

        {showCliLoginChip ? (
          <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-2 text-[11px] text-[var(--ink-secondary)]">
            <span>Sign in via terminal CLI:</span>
            <button
              type="button"
              onClick={() => handleCopyLogin(cardKey, loginCommand)}
              aria-label={`Copy ${displayName} login command`}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1 font-mono text-[11px] text-[var(--ink-primary)] transition-colors hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-hover)]"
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

        {diagnosticText && provider?.status !== "ready" ? (
          <p
            className={`mt-2 break-words rounded-lg bg-[var(--surface-canvas)] px-2.5 py-1.5 text-[11px] ${
              provider?.status === "error"
                ? "text-[var(--status-failed)]"
                : "text-[var(--ink-secondary)]"
            }`}
          >
            {diagnosticText}
          </p>
        ) : null}
      </li>
    );
  };

  return (
    <div className="space-y-4">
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

      {customProviders.length > 0 ? (
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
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
}

function GeneralTab({ onActionError }: GeneralTabProps) {
  const providers = useCockpitStore((state) => state.providers);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const settings = useCockpitStore((state) => state.settings);
  const serverConfig = useCockpitStore((state) => state.serverConfig.config);
  const uiPrefs = useCockpitStore((state) => state.uiPrefs);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const setShowRawDelegationTools = useCockpitStore((state) => state.setShowRawDelegationTools);
  const setStreamWidth = useCockpitStore((state) => state.setStreamWidth);
  const openInEditor = useCockpitStore((state) => state.openInEditor);

  const [baseDirDraft, setBaseDirDraft] = useState<string | null>(null);
  const [autoSettleDaysDraft, setAutoSettleDaysDraft] = useState<string | null>(null);
  const [savingField, setSavingField] = useState<string | null>(null);

  const registeredProjects = useMemo(
    () =>
      Object.values(projectsById)
        .filter((project) => project.archivedAt == null)
        .toSorted((left, right) => left.title.localeCompare(right.title)),
    [projectsById],
  );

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
  const currentStreamWidth: CockpitStreamWidth = uiPrefs.streamWidth ?? "comfortable";
  const newWorktreesStartFromOrigin = settings?.newWorktreesStartFromOrigin ?? true;
  const sidebarAutoSettleOnMerge = settings?.sidebarAutoSettleOnMerge ?? false;
  const savedBaseDir = settings?.addProjectBaseDirectory ?? "";
  const savedAutoSettleDays =
    settings?.sidebarAutoSettleAfterDays != null ? String(settings.sidebarAutoSettleAfterDays) : "";

  const baseDirValue = baseDirDraft ?? savedBaseDir;
  const autoSettleDaysValue = autoSettleDaysDraft ?? savedAutoSettleDays;
  const settingsPath = deriveSettingsPath(serverConfig?.keybindingsConfigPath);

  const runSettingsPatch = async (
    fieldKey: string,
    patch: Parameters<typeof updateSettings>[0]["patch"],
    onSuccess?: () => void,
  ) => {
    setSavingField(fieldKey);
    onActionError(null);
    try {
      await updateSettings({ patch });
      onSuccess?.();
    } catch (error) {
      onActionError(errorMessageOf(error));
    } finally {
      setSavingField(null);
    }
  };

  const handleSaveBaseDir = (event: FormEvent) => {
    event.preventDefault();
    void runSettingsPatch(
      "addProjectBaseDirectory",
      {
        addProjectBaseDirectory: baseDirValue.trim(),
      },
      () => setBaseDirDraft(null),
    );
  };

  const handleSaveAutoSettleDays = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = autoSettleDaysValue.trim();
    if (trimmed.length === 0) {
      void runSettingsPatch(
        "sidebarAutoSettleAfterDays",
        { sidebarAutoSettleAfterDays: null },
        () => setAutoSettleDaysDraft(null),
      );
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      onActionError("Auto-settle days must be a positive whole number or blank to disable.");
      return;
    }
    void runSettingsPatch(
      "sidebarAutoSettleAfterDays",
      { sidebarAutoSettleAfterDays: parsed },
      () => setAutoSettleDaysDraft(null),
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
        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Defaults
        </h3>

        <div className="space-y-3 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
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
              className="w-64 max-w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:opacity-50"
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
                className="w-64 max-w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none disabled:opacity-50"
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
              <p className="mt-1 text-[11px] text-[var(--ink-muted)]">
                {currentRuntimeMeta.description}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Default workspace mode</div>
              <div className="text-[11px] text-[var(--ink-muted)]">
                Start new threads in the repository root or an isolated git worktree.
              </div>
            </div>
            <div className="inline-flex rounded-lg bg-white/[0.05] p-0.5">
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
                    className={`cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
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

          <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">
                New worktrees fetch latest remote ref
              </div>
              <div className="text-[11px] text-[var(--ink-muted)]">
                Fetch and branch from origin when creating isolated worktrees.
              </div>
            </div>
            <input
              type="checkbox"
              checked={newWorktreesStartFromOrigin}
              disabled={savingField === "newWorktreesStartFromOrigin"}
              onChange={(event) => {
                void runSettingsPatch("newWorktreesStartFromOrigin", {
                  newWorktreesStartFromOrigin: event.target.checked,
                });
              }}
              className="h-4 w-4 shrink-0 accent-[var(--accent-primary)]"
            />
          </label>
        </div>
      </section>

      <section className="space-y-2.5">
        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Projects & Storage
        </h3>

        <div className="space-y-3 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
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
                onChange={(event) => setBaseDirDraft(event.target.value)}
                placeholder="~/Documents/git"
                className="min-w-0 flex-1 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
              />
              <button
                type="submit"
                disabled={savingField === "addProjectBaseDirectory"}
                className="shrink-0 cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:opacity-50"
              >
                {savingField === "addProjectBaseDirectory" ? "Saving..." : "Save"}
              </button>
            </div>
          </form>

          <dl className="grid grid-cols-1 gap-2 border-t border-[var(--hairline-subtle)] pt-3 text-[11px]">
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
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
                Projects ({registeredProjects.length})
              </div>
              <ul className="max-h-36 space-y-1 overflow-y-auto">
                {registeredProjects.map((project) => (
                  <li
                    key={project.id}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-canvas)] px-2.5 py-1.5"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <ProjectFavicon project={project} size="sm" />
                      <span className="truncate font-medium text-[var(--ink-primary)]">
                        {project.title}
                      </span>
                    </span>
                    <span className="truncate font-mono text-[10px] text-[var(--ink-muted)]">
                      {shortenHomePath(project.workspaceRoot)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </section>

      <section className="space-y-2.5">
        <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-muted)]">
          Timeline & Cockpit
        </h3>

        <div className="space-y-3 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">Stream width</div>
              <div className="text-[11px] text-[var(--ink-muted)]">
                Maximum reading measure for the thread stream and composer.
              </div>
            </div>
            <div
              role="group"
              aria-label="Stream width"
              className="inline-flex rounded-lg bg-white/[0.05] p-0.5"
            >
              {STREAM_WIDTH_OPTIONS.map((option) => {
                const selected = currentStreamWidth === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setStreamWidth(option.id)}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      selected
                        ? "bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                        : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                    }`}
                  >
                    <span>{option.label}</span>
                    <span className="font-mono text-[10px] font-normal text-[var(--ink-muted)]">
                      {option.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <form
            onSubmit={handleSaveAutoSettleDays}
            className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3"
          >
            <div>
              <label
                htmlFor="settings-auto-settle-days"
                className="font-medium text-[var(--ink-primary)]"
              >
                Auto-settle inactive threads after (days)
              </label>
              <div className="text-[11px] text-[var(--ink-muted)]">
                Leave blank to keep threads active until settled manually.
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                id="settings-auto-settle-days"
                type="number"
                min={1}
                step={1}
                value={autoSettleDaysValue}
                onChange={(event) => setAutoSettleDaysDraft(event.target.value)}
                placeholder="Off"
                className="tabular-nums w-20 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
              />
              <button
                type="submit"
                disabled={savingField === "sidebarAutoSettleAfterDays"}
                className="cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:opacity-50"
              >
                Save
              </button>
            </div>
          </form>

          <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">
                Auto-settle thread on PR merge
              </div>
              <div className="text-[11px] text-[var(--ink-muted)]">
                Move threads to Settled automatically once their linked PR merges.
              </div>
            </div>
            <input
              type="checkbox"
              checked={sidebarAutoSettleOnMerge}
              disabled={savingField === "sidebarAutoSettleOnMerge"}
              onChange={(event) => {
                void runSettingsPatch("sidebarAutoSettleOnMerge", {
                  sidebarAutoSettleOnMerge: event.target.checked,
                });
              }}
              className="h-4 w-4 shrink-0 accent-[var(--accent-primary)]"
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-3 border-t border-[var(--hairline-subtle)] pt-3">
            <div>
              <div className="font-medium text-[var(--ink-primary)]">
                Show raw delegation tool calls in timeline
              </div>
              <div className="text-[11px] text-[var(--ink-muted)]">
                Display low-level subagent dispatch and status tool rows alongside wave cards.
              </div>
            </div>
            <input
              type="checkbox"
              checked={uiPrefs.showRawDelegationTools}
              onChange={(event) => setShowRawDelegationTools(event.target.checked)}
              className="h-4 w-4 shrink-0 accent-[var(--accent-primary)]"
            />
          </label>
        </div>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-3">
        <button
          type="button"
          disabled={settingsPath === null}
          onClick={handleOpenSettingsJson}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCode2 className="h-3.5 w-3.5" />
          Open settings.json in editor
        </button>
        {settingsPath ? (
          <span className="truncate font-mono text-[10px] text-[var(--ink-muted)]">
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
      <p className="text-[11px] text-[var(--ink-secondary)]">
        Cockpit shortcuts bind to physical key positions (
        <code className="font-mono">event.code</code>
        ), keeping digit and symbol chords consistent on AZERTY and QWERTY keyboards.
      </p>

      <div className="overflow-hidden rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] text-[10px] uppercase tracking-wide text-[var(--ink-muted)]">
              <th className="px-3 py-2 font-semibold">Shortcut</th>
              <th className="px-3 py-2 font-semibold">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--hairline-subtle)]">
            {KEYBINDING_REFERENCE_ROWS.map((row) => (
              <tr key={`${row.shortcut}:${row.description}`}>
                <td className="w-[180px] px-3 py-2 align-middle">
                  <div className="flex items-center gap-2">
                    <kbd className="rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-primary)]">
                      {row.shortcut}
                    </kbd>
                    <span className="font-mono text-[10px] text-[var(--ink-muted)]">
                      {row.codeHint}
                    </span>
                  </div>
                </td>
                <td className="px-3 py-2 text-[var(--ink-secondary)]">{row.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {issues.length > 0 ? (
        <section className="space-y-1.5 rounded-xl border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] p-3.5">
          <div className="flex items-center gap-1.5 font-medium text-[var(--status-needs-you)]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>Keybindings configuration issues ({issues.length})</span>
          </div>
          <ul className="space-y-1 text-[11px] text-[var(--ink-secondary)]">
            {issues.map((issue) => (
              <li
                key={`${issue.kind}:${issue.kind === "keybindings.invalid-entry" ? issue.index : "root"}:${issue.message}`}
                className="font-mono text-[10px]"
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
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <FileCode2 className="h-3.5 w-3.5" />
          Open keybindings.json
        </button>
        {keybindingsPath ? (
          <span className="truncate font-mono text-[10px] text-[var(--ink-muted)]">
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

function BridgeTab() {
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);

  const [testing, setTesting] = useState(false);
  const [probeState, setProbeState] = useState<BridgeProbeState>({ kind: "idle" });

  const telemetryCounts = useMemo(
    () => countEligibleBridgeSubagents(subagentTelemetryByKey),
    [subagentTelemetryByKey],
  );

  const handleTestConnection = async () => {
    if (testing) return;
    setTesting(true);
    try {
      const result = await focusInClaudeVille({});
      setProbeState({ kind: "result", result });
    } catch (error) {
      setProbeState({ kind: "error", message: errorMessageOf(error) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <p className="text-[11px] text-[var(--ink-secondary)]">
        Hobotnica bridges live app-owned subagent telemetry to ClaudeVille over loopback only.
      </p>

      <div className="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
        <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
          <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Target Loopback URL
          </div>
          <div className="mt-1 font-mono text-xs text-[var(--ink-primary)]">
            {CLAUDEVILLE_LOOPBACK_URL}
          </div>
          <div className="mt-1 text-[10px] text-[var(--ink-muted)]">
            Loopback-only invariant (127.0.0.1)
          </div>
        </div>

        <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
          <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Telemetry Protocol
          </div>
          <div className="mt-1 font-mono text-xs text-[var(--ink-primary)]">
            {CLAUDEVILLE_PROTOCOL}
          </div>
          <div className="mt-1 text-[10px] text-[var(--ink-muted)]">
            App-owned orchestration stream
          </div>
        </div>

        <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
          <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Expected Hyprland WMClass
          </div>
          <div className="mt-1 break-all font-mono text-xs text-[var(--ink-primary)]">
            {CLAUDEVILLE_HYPRLAND_WMCLASS}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
          <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
            Live Eligible Subagents
          </div>
          <div className="tabular-nums mt-1 font-mono text-sm font-semibold text-[var(--ink-primary)]">
            {telemetryCounts.eligible}
          </div>
          <div className="mt-0.5 text-[10px] text-[var(--ink-muted)]">
            Excludes provider-native children ({telemetryCounts.total} total tracked)
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
        <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--ink-muted)]">
          Bridge Token Path
        </div>
        <div className="mt-1 break-all font-mono text-[11px] text-[var(--ink-primary)]">
          {CLAUDEVILLE_TOKEN_PATH_HINT}
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium text-[var(--ink-primary)]">Bridge Connection Test</div>
            <div className="text-[11px] text-[var(--ink-muted)]">
              Ping ClaudeVille on loopback and raise its window if running.
            </div>
          </div>
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestConnection()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Radio className="h-3.5 w-3.5" />
            {testing ? "Testing..." : "Test Connection / Focus ClaudeVille"}
          </button>
        </div>

        {probeState.kind === "result" ? (
          probeState.result.ok && probeState.result.status === "focused" ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-lg border border-[var(--status-success)]/35 bg-[var(--status-success-surface)] px-3 py-2 text-[11px] text-[var(--status-success)]"
            >
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                <div className="font-medium">Connected / Focused</div>
                {probeState.result.detail ? (
                  <div className="text-[10px] text-[var(--ink-secondary)]">
                    {probeState.result.detail}
                  </div>
                ) : null}
              </div>
            </div>
          ) : probeState.result.status === "unreachable" ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-lg border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)] px-3 py-2 text-[11px] text-[var(--status-needs-you)]"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                <div className="font-medium">
                  Offline / Unreachable: start ClaudeVille on 127.0.0.1:4000
                </div>
                {probeState.result.detail ? (
                  <div className="text-[10px] text-[var(--ink-secondary)]">
                    {probeState.result.detail}
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div
              role="alert"
              className="rounded-lg border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-3 py-2 text-[11px] text-[var(--status-failed)]"
            >
              Bridge rejected request
              {probeState.result.detail ? `: ${probeState.result.detail}` : "."}
            </div>
          )
        ) : null}

        {probeState.kind === "error" ? (
          <div
            role="alert"
            className="rounded-lg border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-3 py-2 text-[11px] text-[var(--status-failed)]"
          >
            {probeState.message}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function SettingsModal({ open, tab, onTabChange, onClose }: SettingsModalProps) {
  const providers = useCockpitStore((state) => state.providers);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);

  const [refreshingAll, setRefreshingAll] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<SettingsModalTab, HTMLButtonElement | null>>>({});
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves active element on open and restores focus on close or unmount
  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const restoreTarget = previousFocusRef.current;
        previousFocusRef.current = null;
        if (restoreTarget && restoreTarget.isConnected) {
          restoreTarget.focus();
        }
      }
      return;
    }

    wasOpenRef.current = true;
    const active = globalThis.document?.activeElement;
    previousFocusRef.current = active instanceof HTMLElement ? active : null;
    dialogRef.current?.focus();

    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const restoreTarget = previousFocusRef.current;
        previousFocusRef.current = null;
        if (restoreTarget && restoreTarget.isConnected) {
          restoreTarget.focus();
        }
      }
    };
  }, [open]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- traps Tab focus and intercepts Escape in capture phase while modal is open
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
        onClose();
        return;
      }
      handleModalFocusTrap(dialogRef.current, event);
    };
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onClose, open]);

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

  const activeNav = NAV_TABS.find((item) => item.id === tab) ?? NAV_TABS[0]!;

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
    setActionError(null);
    onTabChange(nextTab.id);
    tabButtonRefs.current[nextTab.id]?.focus();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/72 p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        tabIndex={-1}
        className="flex h-[560px] max-h-[calc(100vh-48px)] w-[780px] max-w-[calc(100vw-32px)] overflow-hidden rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)] focus:outline-none max-sm:flex-col"
      >
        <nav
          aria-label="Settings sections"
          className="flex w-[188px] shrink-0 flex-col gap-1 border-r border-[var(--hairline-subtle)] bg-[var(--surface-rail)] p-2.5 max-sm:w-full max-sm:flex-row max-sm:overflow-x-auto max-sm:border-r-0 max-sm:border-b"
        >
          <div className="px-2.5 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--ink-muted)] max-sm:hidden">
            Settings
          </div>
          <div
            role="tablist"
            aria-label="Settings tabs"
            aria-orientation="vertical"
            className="flex flex-col gap-0.5 max-sm:flex-row"
          >
            {NAV_TABS.map((item, index) => {
              const selected = tab === item.id;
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
                  onClick={() => {
                    setActionError(null);
                    onTabChange(item.id);
                  }}
                  className={`flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium whitespace-nowrap transition-colors ${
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
              {tab === "providers" ? (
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
              {tab === "providers" ? (
                <button
                  type="button"
                  disabled={refreshingAll}
                  onClick={() => void handleRefreshAll()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-transparent px-2.5 py-1 text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCw className="h-3 w-3" />
                  {refreshingAll ? "Refreshing..." : "Refresh All"}
                </button>
              ) : null}

              <button
                type="button"
                onClick={onClose}
                aria-label="Close settings"
                className="cursor-pointer rounded-lg border border-transparent p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>

          {actionError ? (
            <div
              role="alert"
              className="mx-4 mt-3 rounded-lg border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] px-3 py-1.5 text-[11px] text-[var(--status-failed)]"
            >
              {actionError}
            </div>
          ) : null}

          <div
            id={`settings-tabpanel-${activeNav.id}`}
            role="tabpanel"
            aria-labelledby={`settings-tab-${activeNav.id}`}
            className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto p-4"
          >
            {tab === "providers" ? (
              <ProvidersTab
                open={open}
                active={tab === "providers"}
                refreshingAll={refreshingAll}
                onActionError={setActionError}
              />
            ) : null}
            {tab === "general" ? <GeneralTab onActionError={setActionError} /> : null}
            {tab === "keybindings" ? <KeybindingsTab onActionError={setActionError} /> : null}
            {tab === "bridge" ? <BridgeTab /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

import type {
  WireProviderAuthState,
  WireProviderInstanceConfig,
  WireProviderInstanceMutation,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import { CheckCircle2, ExternalLink, KeyRound, LogOut } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import type { CanonicalProviderKey } from "../state/providerOptions.ts";
import { errorMessageOf } from "../state/valueHelpers.ts";

interface ConfigFeedback {
  readonly kind: "ok" | "error";
  readonly text: string;
  /** The input the error belongs to, so editing that input clears it. */
  readonly field?: "apiKey" | "sessions";
}

/** Saves one provider instance and refreshes its models, reporting the outcome as feedback. */
function useProviderInstanceSave() {
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<ConfigFeedback | null>(null);

  const save = async (mutation: WireProviderInstanceMutation, okText: string): Promise<boolean> => {
    setSaving(true);
    setFeedback(null);
    try {
      await updateSettings({ patch: {}, providerInstanceMutation: mutation });
      await refreshProviders({ instanceId: mutation.instanceId, fresh: true, refreshModels: true });
      setFeedback({ kind: "ok", text: okText });
      return true;
    } catch (error) {
      setFeedback({ kind: "error", text: errorMessageOf(error) });
      return false;
    } finally {
      setSaving(false);
    }
  };

  return { saving, feedback, setFeedback, save };
}

/** The config block under a provider card, ending in its save or sign-in feedback. */
function ProviderInstanceConfigForm({
  feedback,
  children,
}: {
  readonly feedback: ConfigFeedback | null;
  readonly children: ReactNode;
}) {
  return (
    <div className="mt-2.5 space-y-2 border-t border-[var(--hairline-subtle)] pt-2.5">
      {children}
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

const AGY_CLI_IMPORT_METHOD_ID = "agy-cli-import";

const ANTIGRAVITY_GOOGLE_METHOD_ID = "oauth-personal";

export const DEFAULT_GLM_COMMAND_PATH = "glm-acp-agent";

export const DEFAULT_PROVIDER_BINARY: Readonly<Record<CanonicalProviderKey, string>> = {
  codex: "codex",
  claude: "claude",
  gemini: "agy",
  glm: DEFAULT_GLM_COMMAND_PATH,
  grok: "grok",
  deepseek: "dsh",
};

const DEEPSEEK_API_KEY_ENV = "DEEPSEEK_API_KEY";

const DEEPSEEK_INSTALL_COMMAND = "npm i -g @deepseek-ai/dsh";

const DEEPSEEK_DEFAULT_MAX_SESSIONS = 32;

const DEEPSEEK_REDACTION_MARKER = /^\u2022+$/u;

const GLM_API_KEY_HINT =
  "Requires Z_AI_API_KEY (or ZAI_API_KEY) in the Hobotnica systemd user environment.";

const SETTINGS_INPUT_CLASS =
  "min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none";

const SETTINGS_FIELD_LABEL_CLASS =
  "text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]";

const SETTINGS_BUTTON_CLASS =
  "cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50";

function isSafeHttpsAuthUrl(raw: string): boolean {
  try {
    return new URL(raw.trim()).protocol === "https:";
  } catch {
    return false;
  }
}

function formatCommandArgsInput(args: ReadonlyArray<string>): string {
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

function parseCommandArgsInput(raw: string): string[] {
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

export function readProviderConfig(config: unknown): Readonly<Record<string, unknown>> {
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

interface AntigravityAuthControlsProps {
  readonly instanceId: string;
  readonly provider: WireProviderStatus;
  readonly authState: WireProviderAuthState | null;
}

export function AntigravityAuthControls({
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
    <ProviderInstanceConfigForm
      feedback={errorBannerText === null ? null : { kind: "error", text: errorBannerText }}
    >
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
    </ProviderInstanceConfigForm>
  );
}

interface GlmConfigControlsProps {
  readonly glmId: string;
  readonly provider: WireProviderStatus | null;
  readonly existingInstance: WireProviderInstanceConfig | undefined;
}

export function GlmConfigControls({ glmId, provider, existingInstance }: GlmConfigControlsProps) {
  const { saving, feedback, setFeedback, save } = useProviderInstanceSave();
  const saved = extractLocalAcpConfig(existingInstance);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const [argsDraft, setArgsDraft] = useState<string | null>(null);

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

    const savedOk = await save(
      {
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
      "Configuration saved and provider refreshed.",
    );
    if (savedOk) {
      setPathDraft(null);
      setArgsDraft(null);
    }
  };

  return (
    <ProviderInstanceConfigForm feedback={feedback}>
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
    </ProviderInstanceConfigForm>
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

function isDeepSeekApiKeyVariable(variable: { readonly name: string }): boolean {
  return variable.name.toUpperCase() === DEEPSEEK_API_KEY_ENV;
}

export function DeepSeekConfigControls({
  deepseekId,
  provider,
  existingInstance,
  settingsLoaded,
  conflictDriver,
  pending,
  onPendingChange,
}: DeepSeekConfigControlsProps) {
  const { saving, feedback, setFeedback, save } = useProviderInstanceSave();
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
    onPendingChange(true);
    const savedOk = await save(
      {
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
      okText,
    );
    onPendingChange(false);
    if (!savedOk) return;
    setApiKeyDraft("");
    if (resetDrafts === "all") {
      setBinaryPathDraft(null);
      setHomePathDraft(null);
      setMaxSessionsDraft(null);
      setUsagePatchDraft(null);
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
    <ProviderInstanceConfigForm feedback={feedback}>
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
    </ProviderInstanceConfigForm>
  );
}

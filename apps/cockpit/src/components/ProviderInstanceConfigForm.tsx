import type {
  WireProviderAuthState,
  WireProviderInstanceConfig,
  WireProviderInstanceMutation,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  GLM_API_KEY_NAMES,
  GLM_REGISTRY_AGENT_ID,
  isGlmAcpConfig,
} from "@hobotnica/shared/glmConfig";
import { isLocalLoopbackHost } from "@hobotnica/shared/hostClassification";
import {
  AGY_CLI_IMPORT_METHOD_ID,
  MAX_CONCURRENT_DELEGATED_SESSIONS,
} from "@hobotnica/shared/wireConstants";
import { CheckCircle2, ExternalLink, KeyRound, LogOut } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { useT, type Translator } from "../i18n/index.ts";
import { renderWithSlot, renderWithTwoSlots } from "../i18n/renderSlots.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { useSettingsDraft } from "./settings/shared.tsx";
import type { CanonicalProviderKey } from "../state/providerOptions.ts";
import { errorMessageOf } from "../state/valueHelpers.ts";

export function providerInstanceWriteOperation(existing: WireProviderInstanceConfig | undefined) {
  return existing
    ? { operation: "upsert" as const, expectedDriver: existing.driver }
    : { operation: "create" as const };
}

type InstanceEnvironment = NonNullable<WireProviderInstanceConfig["environment"]>;

type FeedbackRenderer = (t: Translator) => string;

interface ConfigFeedback {
  readonly kind: "ok" | "warning" | "error";
  readonly render: FeedbackRenderer;
  /** The input the error belongs to, so editing that input clears it. */
  readonly field?: "apiKey" | "sessions" | "path" | "maxTokens" | "maxTurns" | "concurrency";
}

/** What an enabled provider's refreshed status says beyond a clean check, or null. */
function providerRefreshProblem(
  provider: WireProviderStatus,
  modelRefreshError: string | undefined,
): Pick<ConfigFeedback, "kind" | "render"> | null {
  const refreshError = (modelRefreshError ?? provider.modelRefreshError ?? "").trim();
  const detail = [provider.unavailableReason, provider.message]
    .map((text) => text?.trim() ?? "")
    .find((text) => text.length > 0);
  if (provider.status === "error") {
    const resolvedDetail = detail ?? refreshError;
    return {
      kind: "error",
      render: resolvedDetail
        ? (t) => t("Saved, but the provider check failed: {detail}", { detail: resolvedDetail })
        : (t) => t("Saved, but the provider check failed: the provider reported an error."),
    };
  }
  if (refreshError.length > 0) {
    return {
      kind: "error",
      render: (t) =>
        t("Saved, but the provider check failed: model refresh failed: {error}", {
          error: refreshError,
        }),
    };
  }
  if (provider.status === "warning" && detail !== undefined) {
    return {
      kind: "warning",
      render: (t) => t("Saved, with provider warning: {detail}", { detail }),
    };
  }
  return null;
}

/**
 * Saves one provider instance and refreshes it, reporting the outcome as feedback. Resolves true
 * once the settings are persisted, even when the refresh that follows fails.
 */
function useProviderInstanceSave() {
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const refreshProviders = useCockpitStore((state) => state.refreshProviders);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<ConfigFeedback | null>(null);

  const save = async (
    mutation: WireProviderInstanceMutation,
    okRender: FeedbackRenderer,
    options?: { readonly skipCheckOnWarningOrError?: boolean },
  ): Promise<boolean> => {
    setSaving(true);
    setFeedback(null);
    try {
      await updateSettings({ patch: {}, providerInstanceMutation: mutation });
    } catch (error) {
      const message = errorMessageOf(error);
      setFeedback({ kind: "error", render: () => message });
      setSaving(false);
      return false;
    }
    try {
      const refreshed = await refreshProviders({
        instanceId: mutation.instanceId,
        fresh: true,
        refreshModels: true,
      });
      if (mutation.operation !== "remove" && !mutation.instance.enabled) {
        setFeedback({
          kind: "ok",
          render: (t) => t("Settings saved (provider is disabled; live check skipped)."),
        });
        return true;
      }
      const provider = refreshed.find((entry) => entry.instanceId === mutation.instanceId);
      const problem =
        provider === undefined
          ? {
              kind: "warning" as const,
              render: (t: Translator) =>
                t("Settings saved, but the provider did not report a status yet."),
            }
          : options?.skipCheckOnWarningOrError === true
            ? null
            : providerRefreshProblem(
                provider,
                useCockpitStore.getState().modelRefreshErrors[mutation.instanceId],
              );
      setFeedback(problem ?? { kind: "ok", render: okRender });
    } catch (error) {
      const message = errorMessageOf(error);
      setFeedback({
        kind: "error",
        render: (t) =>
          t("Settings saved, but refreshing the provider failed: {error}", { error: message }),
      });
    } finally {
      setSaving(false);
    }
    return true;
  };

  return { saving, feedback, setFeedback, save };
}

/** Saves a provider card's config and environment, then drops the drafts the save covered. */
function useProviderConfigPersist({
  instanceId,
  existingInstance,
  defaults,
  onPendingChange,
  resetDrafts,
}: {
  readonly instanceId: string;
  readonly existingInstance: WireProviderInstanceConfig | undefined;
  /** Used for the fields no saved instance provides yet. */
  readonly defaults: Required<
    Pick<WireProviderInstanceConfig, "driver" | "displayName" | "enabled">
  >;
  readonly onPendingChange: (pending: boolean) => void;
  readonly resetDrafts: (scope: "all" | "apiKey") => void;
}) {
  const { saving, feedback, setFeedback, save } = useProviderInstanceSave();

  const persist = async (
    config: Readonly<Record<string, unknown>>,
    environment: InstanceEnvironment | undefined,
    okRender: FeedbackRenderer,
    scope: "all" | "apiKey",
  ) => {
    onPendingChange(true);
    const savedOk = await save(
      {
        ...providerInstanceWriteOperation(existingInstance),
        instanceId,
        instance: {
          ...existingInstance,
          driver: existingInstance?.driver ?? defaults.driver,
          displayName: existingInstance?.displayName ?? defaults.displayName,
          enabled: existingInstance?.enabled ?? defaults.enabled,
          config,
          ...(environment === undefined ? {} : { environment }),
        },
      },
      okRender,
      { skipCheckOnWarningOrError: scope === "apiKey" },
    );
    onPendingChange(false);
    if (savedOk) resetDrafts(scope);
  };

  const fail = (field: NonNullable<ConfigFeedback["field"]>, render: FeedbackRenderer) =>
    setFeedback({ kind: "error", field, render });
  /** Feedback wiring of one input: its invalid state, and clearing its error on edit. */
  const fieldProps = (field: NonNullable<ConfigFeedback["field"]>) => ({
    invalid: feedback?.field === field,
    onEdit: () => {
      if (feedback?.field === field) setFeedback(null);
    },
  });

  return { saving, feedback, persist, fail, fieldProps };
}

/** The config block under a provider card, ending in its save or sign-in feedback. */
function ProviderInstanceConfigForm({
  feedback,
  children,
}: {
  readonly feedback: ConfigFeedback | null;
  readonly children: ReactNode;
}) {
  const t = useT("projects");
  return (
    <div className="mt-2.5 space-y-2 border-t border-[var(--hairline-subtle)] pt-2.5">
      {children}
      {feedback ? (
        <p
          role={feedback.kind === "error" ? "alert" : "status"}
          data-feedback-kind={feedback.kind}
          className={`rounded-[var(--radius-control)] border px-2.5 py-1.5 text-2xs ${
            feedback.kind === "error"
              ? "border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] text-[var(--status-failed)]"
              : feedback.kind === "warning"
                ? "border-[var(--status-needs-you)]/35 bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]"
                : "border-[var(--status-success)]/35 bg-[var(--status-success-surface)] text-[var(--status-success)]"
          }`}
        >
          {feedback.render(t)}
        </p>
      ) : null}
    </div>
  );
}

const ANTIGRAVITY_GOOGLE_METHOD_ID = "oauth-personal";

export const DEFAULT_GLM_COMMAND_PATH = GLM_REGISTRY_AGENT_ID;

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

const REDACTED_SECRET_MARKER = /^\u2022+$/u;

const [GLM_API_KEY_ENV, GLM_API_KEY_ALIAS_ENV] = GLM_API_KEY_NAMES;
const GLM_MAX_TOKENS_ENV = "ACP_GLM_MAX_TOKENS";
const GLM_MAX_TURNS_ENV = "ACP_GLM_MAX_TURNS";

const SETTINGS_INPUT_CLASS =
  "min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none";

const SETTINGS_FIELD_LABEL_CLASS =
  "text-2xs font-medium uppercase tracking-wide text-[var(--ink-muted)]";

const SETTINGS_BUTTON_CLASS =
  "cursor-pointer rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-50";

function SettingsTextField({
  label,
  ariaLabel,
  value,
  onChange,
  onEdit,
  placeholder,
  disabled,
  invalid = false,
  inputMode,
  hint,
  className = "min-w-0",
}: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onEdit?: () => void;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly invalid?: boolean;
  readonly inputMode?: "numeric";
  readonly hint?: string;
  readonly className?: string;
}) {
  return (
    <label className={`flex flex-col gap-1 ${className}`}>
      <span className={SETTINGS_FIELD_LABEL_CLASS}>{label}</span>
      <input
        type="text"
        inputMode={inputMode}
        disabled={disabled}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          onEdit?.();
        }}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        className={SETTINGS_INPUT_CLASS}
      />
      {hint !== undefined ? <span className="text-2xs text-[var(--ink-muted)]">{hint}</span> : null}
    </label>
  );
}

/** A write-only API key: the saved value is never shown, only replaced or removed. */
function ApiKeyField({
  envName,
  ariaLabel,
  value,
  onChange,
  onEdit,
  placeholder,
  disabled,
  invalid,
  hasSavedKey,
  onRemove,
}: {
  readonly envName: string;
  readonly ariaLabel: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onEdit: () => void;
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly hasSavedKey: boolean;
  readonly onRemove: () => void;
}) {
  const t = useT("projects");
  return (
    <div className="flex items-end gap-2">
      <label className="flex min-w-0 flex-1 flex-col gap-1">
        <span className={SETTINGS_FIELD_LABEL_CLASS}>{envName}</span>
        <input
          type="password"
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            onEdit();
          }}
          placeholder={hasSavedKey ? t("Saved; enter a new key to replace") : placeholder}
          aria-label={ariaLabel}
          aria-invalid={invalid || undefined}
          className={SETTINGS_INPUT_CLASS}
        />
      </label>
      {hasSavedKey ? (
        <button
          type="button"
          disabled={disabled}
          onClick={onRemove}
          className={SETTINGS_BUTTON_CLASS}
        >
          {t("Remove key")}
        </button>
      ) : null}
    </div>
  );
}

/** `message` carries the \u0001 and \u0002 slots for the instance ID and its current driver. */
function DriverConflictAlert({
  provider,
  message,
  instanceId,
  driver,
}: {
  readonly provider: "glm" | "deepseek";
  readonly message: string;
  readonly instanceId: string;
  readonly driver: string;
}) {
  return (
    <p
      role="alert"
      {...{ [`data-${provider}-conflict`]: "true" }}
      className="rounded-[var(--radius-control)] bg-[var(--status-needs-you-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-needs-you)]"
    >
      {renderWithTwoSlots(
        message,
        <code className="font-mono">{instanceId}</code>,
        <code className="font-mono">{driver}</code>,
      )}
    </p>
  );
}

function SettingsHint({ children }: { readonly children: ReactNode }) {
  return (
    <p className="rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-2xs text-[var(--ink-secondary)]">
      {children}
    </p>
  );
}

function hasStoredValue(variable: InstanceEnvironment[number]): boolean {
  return (
    variable.valueRedacted === true ||
    variable.secret !== undefined ||
    (variable.value ?? "").length > 0
  );
}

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
  const hostname = globalThis.window?.location?.hostname ?? "";
  return hostname === "" || isLocalLoopbackHost(hostname);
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
  const t = useT("projects");
  const startProviderAuth = useCockpitStore((state) => state.startProviderAuth);
  const respondProviderAuth = useCockpitStore((state) => state.respondProviderAuth);
  const cancelProviderAuth = useCockpitStore((state) => state.cancelProviderAuth);
  const logoutProviderAuth = useCockpitStore((state) => state.logoutProviderAuth);
  const openExternal = useCockpitStore((state) => state.openExternal);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const settings = useCockpitStore((state) => state.settings);

  const [codeInput, setCodeInput] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<
    { readonly kind: "unsafe-url" } | { readonly kind: "external"; readonly message: string } | null
  >(null);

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

  useSettingsDraft(codeInput.trim().length > 0 && isInFlight);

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
            ...providerInstanceWriteOperation(existingInstance),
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
      setLocalError({ kind: "external", message: errorMessageOf(error) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenGoogleSignIn = async () => {
    if (!interactionUrl) return;
    const trimmedUrl = interactionUrl.trim();
    if (!isSafeHttpsAuthUrl(trimmedUrl)) {
      setLocalError({ kind: "unsafe-url" });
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
      setLocalError({ kind: "external", message: errorMessageOf(error) });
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
      setLocalError({ kind: "external", message: errorMessageOf(error) });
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
      setLocalError({ kind: "external", message: errorMessageOf(error) });
    } finally {
      setBusyAction(null);
    }
  };

  const errorBannerRender: FeedbackRenderer | null =
    localError !== null
      ? localError.kind === "unsafe-url"
        ? (translate) => translate("Sign-in link rejected: only https:// URLs are allowed.")
        : () => localError.message
      : phase === "failed"
        ? authState?.message
          ? () => authState.message!
          : (translate) => translate("Antigravity sign-in failed.")
        : null;

  const agyCliEmail = agyCliImportMethod?.accountEmail?.trim().toLowerCase() ?? null;
  const providerEmail = provider.auth.email?.trim().toLowerCase() ?? null;
  const showAgyCliImport =
    agyCliImportMethod !== null && (!isAuthenticated || agyCliEmail !== providerEmail);

  return (
    <ProviderInstanceConfigForm
      feedback={errorBannerRender === null ? null : { kind: "error", render: errorBannerRender }}
    >
      {phase === "starting" || phase === "verifying" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-2xs">
          <div className="min-w-0 space-y-0.5">
            <div className="font-medium text-[var(--ink-primary)]">
              {phase === "starting"
                ? t("Connecting to Antigravity...")
                : t("Verifying sign-in & loading models...")}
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
              {t("Cancel")}
            </button>
          ) : null}
        </div>
      ) : null}

      {phase === "waiting" ? (
        <div className="space-y-2 rounded-[var(--radius-control)] border border-[var(--provider-gemini)]/40 bg-[var(--surface-subtle)] p-3 text-2xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[var(--ink-secondary)]">
              {authState?.message ??
                t("Open Google sign-in, then paste the authorization code below.")}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {interactionUrl ? (
                <button
                  type="button"
                  onClick={() => void handleOpenGoogleSignIn()}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--provider-gemini)]/55 bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--provider-gemini)]"
                >
                  <ExternalLink className="h-3 w-3" />
                  {t("Open Google sign-in")}
                </button>
              ) : null}
              {authState?.flowId ? (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleCancel()}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                >
                  {t("Cancel")}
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
              placeholder={credentialField?.label ?? t("Paste authorization code or redirect URL")}
              aria-label={t("Antigravity authorization code")}
              className="min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={busyAction !== null || codeInput.trim().length === 0 || !authState?.flowId}
              className="shrink-0 cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1.5 text-2xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === "submit-code" ? t("Submitting...") : t("Submit code")}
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
              <span>
                {isAuthenticated ? t("Switch to agy CLI sign-in") : t("Use agy CLI sign-in")}
              </span>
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
            {t("Sign in with Google")}
          </button>

          {isAuthenticated ? (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleSignOut()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2.5 py-1 text-2xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <LogOut className="h-3 w-3" />
              {busyAction === "logout" ? t("Signing out...") : t("Sign out")}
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

interface ProviderConfigControlsProps {
  readonly provider: WireProviderStatus | null;
  readonly existingInstance: WireProviderInstanceConfig | undefined;
  readonly settingsLoaded: boolean;
  readonly conflictDriver: string | null;
  readonly pending: boolean;
  readonly onPendingChange: (pending: boolean) => void;
}

/** Matches either GLM API key name in any case, as the server's key bridge reads both. */
function isGlmApiKeyVariable(variable: { readonly name: string }): boolean {
  const name = variable.name.toUpperCase();
  return name === GLM_API_KEY_ENV || name === GLM_API_KEY_ALIAS_ENV;
}

function savedEnvironmentValue(environment: InstanceEnvironment, name: string): string {
  const variable = environment.findLast((entry) => entry.name === name);
  return typeof variable?.value === "string" ? variable.value.trim() : "";
}

/** Replaces `name` (exactly, as POSIX names are case-sensitive) with `value`, or removes it. */
function withEnvironmentValue(
  environment: InstanceEnvironment,
  name: string,
  value: string,
): InstanceEnvironment {
  const others = environment.filter((variable) => variable.name !== name);
  return value.length > 0 ? [...others, { name, value }] : others;
}

/** An empty field, or a whole number within the bounds; undefined when invalid. */
function parseBoundedInteger(
  text: string,
  minimum: number,
  maximum: number,
): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= minimum && value <= maximum ? value : undefined;
}

export function GlmConfigControls({
  glmId,
  provider,
  existingInstance,
  settingsLoaded,
  conflictDriver,
  pending,
  onPendingChange,
}: ProviderConfigControlsProps & { readonly glmId: string }) {
  const t = useT("projects");
  const saved = extractLocalAcpConfig(existingInstance);
  const environment = existingInstance?.environment ?? [];
  const hasSavedKey = environment.some(
    (variable) => isGlmApiKeyVariable(variable) && hasStoredValue(variable),
  );
  const savedCommandPath =
    typeof saved.rawConfig.commandPath === "string" ? saved.rawConfig.commandPath.trim() : "";
  // A registry-sourced instance with no executable runs the registry agent; keep it that way.
  const runsRegistryAgent =
    saved.rawConfig.source === "registry" &&
    savedCommandPath.length === 0 &&
    typeof saved.rawConfig.agentId === "string" &&
    saved.rawConfig.agentId.trim().length > 0;
  const savedConcurrency =
    typeof saved.rawConfig.maxConcurrentDelegatedSessions === "number"
      ? String(saved.rawConfig.maxConcurrentDelegatedSessions)
      : "";

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [maxTokensDraft, setMaxTokensDraft] = useState<string | null>(null);
  const [maxTurnsDraft, setMaxTurnsDraft] = useState<string | null>(null);
  const [concurrencyDraft, setConcurrencyDraft] = useState<string | null>(null);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const [argsDraft, setArgsDraft] = useState<string | null>(null);

  const maxTokensValue = maxTokensDraft ?? savedEnvironmentValue(environment, GLM_MAX_TOKENS_ENV);
  const maxTurnsValue = maxTurnsDraft ?? savedEnvironmentValue(environment, GLM_MAX_TURNS_ENV);
  const concurrencyValue = concurrencyDraft ?? savedConcurrency;
  const commandPathValue = pathDraft ?? (runsRegistryAgent ? "" : saved.commandPath);
  const commandArgsValue = argsDraft ?? saved.commandArgsText;
  const { saving, feedback, persist, fail, fieldProps } = useProviderConfigPersist({
    instanceId: glmId,
    existingInstance,
    defaults: {
      driver: "acpRegistry",
      displayName: provider?.displayName ?? "GLM",
      enabled: provider?.enabled ?? true,
    },
    onPendingChange,
    resetDrafts: (scope) => {
      setApiKeyDraft("");
      if (scope === "apiKey") return;
      setMaxTokensDraft(null);
      setMaxTurnsDraft(null);
      setConcurrencyDraft(null);
      setPathDraft(null);
      setArgsDraft(null);
    },
  });
  const blocked = saving || pending || !settingsLoaded || conflictDriver !== null;

  useSettingsDraft(
    apiKeyDraft.trim() !== "" ||
      maxTokensValue !== savedEnvironmentValue(environment, GLM_MAX_TOKENS_ENV) ||
      maxTurnsValue !== savedEnvironmentValue(environment, GLM_MAX_TURNS_ENV) ||
      concurrencyValue !== savedConcurrency ||
      commandPathValue !== (runsRegistryAgent ? "" : saved.commandPath) ||
      commandArgsValue !== saved.commandArgsText,
  );

  const handleSaveAndTest = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    const trimmedPath = commandPathValue.trim();
    if (trimmedPath.length === 0 && !runsRegistryAgent) {
      return fail("path", (translate) => translate("Executable path is required."));
    }
    const apiKey = apiKeyDraft.trim();
    if (REDACTED_SECRET_MARKER.test(apiKey)) {
      return fail("apiKey", (translate) =>
        translate("Paste the actual API key, not the saved key placeholder."),
      );
    }
    // Only edited fields are validated, so a hand-edited saved value never blocks other saves.
    const maxTokens = parseBoundedInteger(maxTokensValue, 1_024, 262_144);
    if (maxTokensDraft !== null && maxTokens === undefined) {
      return fail("maxTokens", (translate) =>
        translate("Max output tokens must be a whole number 1024-262144."),
      );
    }
    const maxTurns = parseBoundedInteger(maxTurnsValue, 1, 1_000);
    if (maxTurnsDraft !== null && maxTurns === undefined) {
      return fail("maxTurns", (translate) => translate("Max turns must be a whole number 1-1000."));
    }
    const concurrency = parseBoundedInteger(concurrencyValue, 1, MAX_CONCURRENT_DELEGATED_SESSIONS);
    if (concurrencyDraft !== null && concurrency === undefined) {
      return fail("concurrency", (translate) =>
        translate("Max concurrent subagents must be a whole number 1-64."),
      );
    }

    const argsTouched = argsDraft !== null;
    const parsedArgs = argsTouched
      ? parseCommandArgsInput(commandArgsValue)
      : [...saved.commandArgs];
    const config: Record<string, unknown> = {
      ...saved.rawConfig,
      source: typeof saved.rawConfig.source === "string" ? saved.rawConfig.source : "local",
      ...(trimmedPath.length > 0 || "commandPath" in saved.rawConfig
        ? { commandPath: trimmedPath }
        : {}),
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
    if (concurrencyDraft !== null) {
      if (typeof concurrency === "number") config.maxConcurrentDelegatedSessions = concurrency;
      else delete config.maxConcurrentDelegatedSessions;
    }

    if (!isGlmAcpConfig(config)) {
      return fail("path", (translate) =>
        apiKey || hasSavedKey
          ? translate("Use glm or glm-acp-agent as the executable when saving a GLM API key.")
          : `${translate("GLM executable path")}: glm / glm-acp-agent`,
      );
    }

    let nextEnvironment = environment;
    if (apiKey.length > 0) {
      nextEnvironment = [
        ...nextEnvironment.filter((variable) => !isGlmApiKeyVariable(variable)),
        { name: GLM_API_KEY_ENV, value: apiKey, sensitive: true },
      ];
    }
    if (maxTokensDraft !== null) {
      nextEnvironment = withEnvironmentValue(
        nextEnvironment,
        GLM_MAX_TOKENS_ENV,
        typeof maxTokens === "number" ? String(maxTokens) : "",
      );
    }
    if (maxTurnsDraft !== null) {
      nextEnvironment = withEnvironmentValue(
        nextEnvironment,
        GLM_MAX_TURNS_ENV,
        typeof maxTurns === "number" ? String(maxTurns) : "",
      );
    }
    await persist(
      config,
      existingInstance?.environment === undefined && nextEnvironment.length === 0
        ? undefined
        : nextEnvironment,
      (translate) => translate("Configuration saved and provider check started."),
      "all",
    );
  };

  const handleRemoveKey = () => {
    if (blocked) return;
    void persist(
      saved.rawConfig,
      environment.filter((variable) => !isGlmApiKeyVariable(variable)),
      (translate) => translate("GLM API key removed."),
      "apiKey",
    );
  };

  return (
    <ProviderInstanceConfigForm feedback={feedback}>
      <form noValidate onSubmit={(event) => void handleSaveAndTest(event)} className="space-y-2">
        <ApiKeyField
          envName={GLM_API_KEY_ENV}
          ariaLabel={t("GLM API key")}
          value={apiKeyDraft}
          onChange={setApiKeyDraft}
          placeholder={t("Z.AI API key")}
          disabled={blocked}
          hasSavedKey={hasSavedKey}
          onRemove={handleRemoveKey}
          {...fieldProps("apiKey")}
        />

        <div className="grid grid-cols-3 gap-2">
          <SettingsTextField
            label={t("Max output tokens")}
            ariaLabel={t("GLM max output tokens")}
            inputMode="numeric"
            disabled={blocked}
            value={maxTokensValue}
            onChange={setMaxTokensDraft}
            placeholder="32768"
            hint={t(
              "65536-98304 recommended for GLM-5.3/5.4; keep 32768 for glm-5-turbo (128K context).",
            )}
            {...fieldProps("maxTokens")}
          />
          <SettingsTextField
            label={t("Max turns per prompt")}
            ariaLabel={t("GLM max turns per prompt")}
            inputMode="numeric"
            disabled={blocked}
            value={maxTurnsValue}
            onChange={setMaxTurnsDraft}
            placeholder="100"
            hint={t("250 recommended for deep tasks.")}
            {...fieldProps("maxTurns")}
          />
          <SettingsTextField
            label={t("Max concurrent subagents")}
            ariaLabel={t("GLM max concurrent subagents")}
            inputMode="numeric"
            disabled={blocked}
            value={concurrencyValue}
            onChange={setConcurrencyDraft}
            placeholder="3"
            hint={t(
              "Default 3; adjust to match your GLM Coding Plan concurrency (for example 3-6).",
            )}
            {...fieldProps("concurrency")}
          />
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,180px)_auto] items-end gap-2">
          <SettingsTextField
            label={t("Executable path")}
            ariaLabel={t("GLM executable path")}
            disabled={blocked}
            value={commandPathValue}
            onChange={setPathDraft}
            placeholder={runsRegistryAgent ? t("ACP Registry agent") : DEFAULT_GLM_COMMAND_PATH}
            {...fieldProps("path")}
          />
          <SettingsTextField
            label={t("Extra args (optional)")}
            ariaLabel={t("GLM extra args")}
            disabled={blocked}
            value={commandArgsValue}
            onChange={setArgsDraft}
            placeholder="--max-turns 250"
          />
          <button type="submit" disabled={blocked} className={SETTINGS_BUTTON_CLASS}>
            {saving ? t("Testing...") : t("Save & Test")}
          </button>
        </div>
      </form>

      {conflictDriver !== null ? (
        <DriverConflictAlert
          provider="glm"
          message={t(
            "Instance ID {id} already belongs to the {driver} driver. Rename or remove that instance to configure GLM here.",
            { id: "\u0001", driver: "\u0002" },
          )}
          instanceId={glmId}
          driver={conflictDriver}
        />
      ) : null}

      {!hasSavedKey && conflictDriver === null && shouldShowGlmApiKeyHint(provider) ? (
        <SettingsHint>
          {t(
            "Paste Z_AI_API_KEY above, or set Z_AI_API_KEY (or ZAI_API_KEY) in the Hobotnica systemd user environment.",
          )}
        </SettingsHint>
      ) : null}
    </ProviderInstanceConfigForm>
  );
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
}: ProviderConfigControlsProps & { readonly deepseekId: string }) {
  const t = useT("projects");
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
  const hasSavedKey = environment.some(
    (variable) => isDeepSeekApiKeyVariable(variable) && hasStoredValue(variable),
  );

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [binaryPathDraft, setBinaryPathDraft] = useState<string | null>(null);
  const [homePathDraft, setHomePathDraft] = useState<string | null>(null);
  const [maxSessionsDraft, setMaxSessionsDraft] = useState<string | null>(null);
  const [usagePatchDraft, setUsagePatchDraft] = useState<boolean | null>(null);

  const binaryPathValue = binaryPathDraft ?? savedBinaryPath;
  const homePathValue = homePathDraft ?? savedHomePath;
  const maxSessionsValue = maxSessionsDraft ?? savedMaxSessions;
  const usagePatchValue = usagePatchDraft ?? savedUsagePatch;
  useSettingsDraft(
    apiKeyDraft.trim() !== "" ||
      binaryPathValue !== savedBinaryPath ||
      homePathValue !== savedHomePath ||
      maxSessionsValue !== savedMaxSessions ||
      usagePatchValue !== savedUsagePatch,
  );
  const showInstallHint = conflictDriver === null && (provider === null || !provider.installed);
  const { saving, feedback, persist, fail, fieldProps } = useProviderConfigPersist({
    instanceId: deepseekId,
    existingInstance,
    defaults: {
      driver: provider?.driver ?? "deepseek",
      displayName: provider?.displayName ?? "DeepSeek",
      enabled: false,
    },
    onPendingChange,
    resetDrafts: (scope) => {
      setApiKeyDraft("");
      if (scope === "apiKey") return;
      setBinaryPathDraft(null);
      setHomePathDraft(null);
      setMaxSessionsDraft(null);
      setUsagePatchDraft(null);
    },
  });
  const blocked = saving || pending || !settingsLoaded || conflictDriver !== null;

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    const maxSessions = parseBoundedInteger(maxSessionsValue, 1, 128);
    if (maxSessions === undefined) {
      return fail("sessions", (translate) =>
        translate("Sessions per process must be a whole number 1-128."),
      );
    }
    const apiKey = apiKeyDraft.trim();
    if (REDACTED_SECRET_MARKER.test(apiKey)) {
      return fail("apiKey", (translate) =>
        translate("Paste the actual API key, not the saved key placeholder."),
      );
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
      (translate) => translate("DeepSeek settings saved and provider refreshed."),
      "all",
    );
  };

  const handleRemoveKey = () => {
    if (blocked) return;
    void persist(
      rawConfig,
      environment.filter((variable) => !isDeepSeekApiKeyVariable(variable)),
      (translate) => translate("DeepSeek API key removed."),
      "apiKey",
    );
  };

  return (
    <ProviderInstanceConfigForm feedback={feedback}>
      <form noValidate onSubmit={(event) => void handleSave(event)} className="space-y-2">
        <ApiKeyField
          envName={DEEPSEEK_API_KEY_ENV}
          ariaLabel={t("DeepSeek API key")}
          value={apiKeyDraft}
          onChange={setApiKeyDraft}
          placeholder="sk-..."
          disabled={blocked}
          hasSavedKey={hasSavedKey}
          onRemove={handleRemoveKey}
          {...fieldProps("apiKey")}
        />
        <div className="flex flex-wrap items-end gap-2">
          <SettingsTextField
            className="min-w-0 flex-1"
            label={t("Binary path")}
            ariaLabel={t("DeepSeek binary path")}
            disabled={blocked}
            value={binaryPathValue}
            onChange={setBinaryPathDraft}
            placeholder={DEFAULT_PROVIDER_BINARY.deepseek}
          />
          <SettingsTextField
            className="min-w-0 flex-1"
            label={t("DeepSeek home (optional)")}
            ariaLabel={t("DeepSeek home directory")}
            disabled={blocked}
            value={homePathValue}
            onChange={setHomePathDraft}
            placeholder={t("Private per-instance default")}
          />
          <SettingsTextField
            className="w-24"
            label={t("Sessions/proc")}
            ariaLabel={t("DeepSeek sessions per process")}
            inputMode="numeric"
            disabled={blocked}
            value={maxSessionsValue}
            onChange={setMaxSessionsDraft}
            placeholder={String(DEEPSEEK_DEFAULT_MAX_SESSIONS)}
            {...fieldProps("sessions")}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <label className="flex min-w-0 cursor-pointer items-center gap-2 text-2xs text-[var(--ink-secondary)]">
            <input
              type="checkbox"
              disabled={blocked}
              checked={usagePatchValue}
              onChange={(event) => setUsagePatchDraft(event.target.checked)}
              aria-label={t("Enable DeepSeek usage patch plugin")}
              className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent-primary)]"
            />
            <span>{t("Usage patch plugin (opt-in exact token accounting)")}</span>
          </label>
          <button type="submit" disabled={blocked} className={SETTINGS_BUTTON_CLASS}>
            {saving ? t("Saving...") : t("Save")}
          </button>
        </div>
      </form>

      {conflictDriver !== null ? (
        <DriverConflictAlert
          provider="deepseek"
          message={t(
            "Instance ID {id} already belongs to the {driver} driver. Rename or remove that instance to configure DeepSeek here.",
            { id: "\u0001", driver: "\u0002" },
          )}
          instanceId={deepseekId}
          driver={conflictDriver}
        />
      ) : null}

      {showInstallHint ? (
        <SettingsHint>
          {renderWithSlot(
            t("Install the DeepSeek CLI: {command}", { command: "\0" }),
            <code className="font-mono text-[var(--ink-primary)]">{DEEPSEEK_INSTALL_COMMAND}</code>,
          )}
        </SettingsHint>
      ) : null}
    </ProviderInstanceConfigForm>
  );
}

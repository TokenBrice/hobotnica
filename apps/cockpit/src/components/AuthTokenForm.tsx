import { Check, Copy, Eye, EyeOff, KeyRound, RefreshCw, ShieldCheck, Terminal } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useCopyFeedback } from "./useTimedFeedback.ts";

import { useT } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import "../styles/auth-airlock.css";
import { SynapticOctopusMark } from "./synaptic/SynapticOctopusMark.tsx";

export function AuthTokenForm() {
  const t = useT("projects");
  const lastError = useCockpitStore((state) => state.lastError);
  const initialize = useCockpitStore((state) => state.initialize);
  const signInWithToken = useCockpitStore((state) => state.signInWithToken);

  const [tokenInput, setTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const { copied: copiedCmd, copy } = useCopyFeedback(1_800);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = tokenInput.trim();
    if (trimmed.length === 0 || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await signInWithToken(trimmed);
      setTokenInput("");
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryConnection = async () => {
    if (retrying) return;
    setRetrying(true);
    setSubmitError(null);
    try {
      await initialize();
    } catch {
      // Store records lastError when server connection fails.
    } finally {
      setRetrying(false);
    }
  };

  const hasError = Boolean(submitError || lastError);
  const loopbackHostname =
    typeof window !== "undefined" && window.location?.hostname
      ? window.location.hostname
      : "localhost";
  const loopbackEndpoint =
    typeof window !== "undefined" && window.location?.host
      ? window.location.host
      : loopbackHostname;

  return (
    <div className="airlock-backdrop h-full w-full overflow-x-hidden overflow-y-auto px-6 text-[var(--ink-primary)]">
      <div className="flex min-h-full w-full items-center justify-center py-6">
        <div
          data-auth-airlock="vault"
          className="airlock-vault w-full max-w-md rounded-[var(--radius-shell)] p-6"
        >
          <div className="airlock-eyebrow">
            <span className="airlock-eyebrow-label">{t("LOOPBACK AIRLOCK")}</span>
            <span className="airlock-endpoint">{loopbackEndpoint}</span>
          </div>

          <div className="flex items-center gap-3.5">
            <span className="airlock-crest">
              <SynapticOctopusMark
                className="h-10 w-10"
                posture={hasError ? "collision" : "nominal"}
              />
            </span>
            <div className="min-w-0">
              <h1 className="cockpit-brand-wordmark airlock-wordmark">Хоботница</h1>
              <p className="mt-0.5 text-xs text-[var(--ink-secondary)]">
                {t("Authenticate with your local server session")}
              </p>
            </div>
          </div>

          <div className="airlock-seal" data-airlock-seal="true">
            <span className="airlock-seal-copy">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{t("ZERO PHONE-HOME · LOCAL LOOPBACK ONLY")}</span>
            </span>
            <span className="airlock-seal-host">{loopbackHostname}</span>
          </div>

          <form onSubmit={(event) => void handleSubmit(event)} className="mt-5 space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="cockpit-owner-token"
                className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]"
              >
                <KeyRound className="h-3.5 w-3.5" />
                {t("Local owner token")}
              </label>
              <div className="flex items-center rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] transition-colors focus-within:border-[var(--ring-focus)]">
                <input
                  id="cockpit-owner-token"
                  type={showToken ? "text" : "password"}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  value={tokenInput}
                  onChange={(event) => setTokenInput(event.target.value)}
                  placeholder={t("Paste local owner token")}
                  aria-describedby="cockpit-owner-token-hint"
                  className="min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowToken((prev) => !prev)}
                  aria-label={showToken ? t("Hide token") : t("Show token")}
                  aria-pressed={showToken}
                  className="mr-1.5 inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              <p id="cockpit-owner-token-hint" className="text-xs text-[var(--ink-secondary)]">
                {t(
                  "Use the base64url-encoded contents of secrets/owner-token.bin in your Hobotnica data directory.",
                )}
              </p>
            </div>

            {submitError || lastError ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-3 py-2 text-xs text-[var(--status-failed)]"
              >
                <span className="min-w-0 break-words">{submitError ?? lastError}</span>
                {lastError ? (
                  <button
                    type="button"
                    disabled={retrying}
                    onClick={() => void handleRetryConnection()}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-1 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:opacity-50"
                  >
                    <RefreshCw className="h-3 w-3" />
                    {retrying ? t("Retrying...") : t("Retry connection")}
                  </button>
                ) : null}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={submitting || tokenInput.trim().length === 0}
              className="w-full cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-2 text-xs font-semibold text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {submitting ? t("Signing in...") : t("Sign in")}
            </button>
          </form>

          <div className="airlock-terminal">
            <p className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
              <Terminal className="h-3.5 w-3.5" />
              {t("Close and reopen Hobotnica Desktop or sign in from your terminal.")}
            </p>
            <div className="mt-2 flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5">
              <code className="font-mono text-xs text-[var(--ink-primary)]">hobotnica open</code>
              <button
                type="button"
                onClick={() => copy("hobotnica open")}
                aria-label={t("Copy hobotnica open command")}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2 py-0.5 text-2xs text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
              >
                {copiedCmd ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                {copiedCmd ? t("Copied") : t("Copy")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

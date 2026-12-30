import type {
  WireOrchestrationV2SecretRequestTurnItem,
  WireSecretRequestAnswer,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ExternalLink, Eye, EyeOff, KeyRound, Lock } from "lucide-react";
import { useState, type FormEvent } from "react";

import { useT } from "../../i18n/index.ts";
import { isRequestSynchronized, trayCardKey } from "../../state/approvalResolution.ts";
import { submitApprovalOnce } from "../../state/approvalSubmissions.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { buildSecretRequestAnswerPayload } from "../../state/questionDrafts.ts";
import type { CockpitStoreState } from "../../state/store/types.ts";
import {
  StrikeHeader,
  StrikeRail,
  StrikeTrail,
  strikeCardProps,
  SubagentProvenanceHeader,
  TrayResponseFooter,
  useSubmission,
  type TrayStrikeTrail,
} from "./ApprovalCard.tsx";
import type { ChildSubagentProvenance, ItemLoadState } from "./useChildRequestHydration.ts";

export interface SecretDraft {
  readonly single: string;
  readonly fields: Readonly<Record<string, string>>;
}
export const EMPTY_SECRET_DRAFT: SecretDraft = { single: "", fields: {} };

export function SecretRequestCard({
  rootThreadId,
  threadId,
  turnItemId,
  draft,
  onDraftChange,
  item,
  provenance,
  trail,
  fallbackSummary,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly rootThreadId: string;
  readonly threadId: string;
  readonly turnItemId: string;
  readonly draft: SecretDraft;
  readonly onDraftChange: (update: (draft: SecretDraft) => SecretDraft) => void;
  readonly item: WireOrchestrationV2SecretRequestTurnItem | null;
  readonly provenance?: ChildSubagentProvenance | null | undefined;
  readonly trail?: TrayStrikeTrail | null | undefined;
  readonly fallbackSummary?: string | null | undefined;
  readonly itemLoadState?: ItemLoadState;
  readonly itemLoadError?: string | null | undefined;
  readonly onRetryLoad?: (() => void) | undefined;
}) {
  const t = useT("approvals");
  const answerSecretRequest = useCockpitStore((state) => state.answerSecretRequest);
  const openExternal = useCockpitStore((state) => state.openExternal);
  const isSynchronized = (state: CockpitStoreState) =>
    isRequestSynchronized(state, rootThreadId, threadId);
  const synchronized = useCockpitStore(isSynchronized);

  const { single: singleValue, fields: fieldValues } = draft;
  const [showSingle, setShowSingle] = useState(false);
  const [revealedFields, setRevealedFields] = useState<Readonly<Record<string, boolean>>>({});
  const [incomplete, setIncomplete] = useState(false);
  const submissionKey = trayCardKey({ kind: "secret", threadId, requestId: turnItemId });
  const { busy, error } = useSubmission(submissionKey);
  const errorText = incomplete ? t("Please complete all required fields.") : error;

  const answer =
    item === null ? null : buildSecretRequestAnswerPayload(item, singleValue, fieldValues);

  const submitAnswer = async (payload: WireSecretRequestAnswer) => {
    if (!isSynchronized(useCockpitStore.getState())) return;
    setIncomplete(false);
    await submitApprovalOnce(submissionKey, async () => {
      await answerSecretRequest({
        threadId,
        turnItemId: item?.id ?? turnItemId,
        answer: payload,
      });
      onDraftChange(() => EMPTY_SECRET_DRAFT);
      setShowSingle(false);
      setRevealedFields({});
    });
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (item === null) return;
    if (answer === null) {
      setIncomplete(true);
      return;
    }
    await submitAnswer(answer);
  };

  const handleDecline = () => submitAnswer({ type: "decline" });

  if (item === null) {
    const isUnavailable = itemLoadState === "unavailable";
    return (
      <div {...strikeCardProps("secret")}>
        <StrikeRail />
        <StrikeHeader label={t("▲ SECRET // VAULT")} />
        {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
        <StrikeTrail trail={trail} />
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]">
          <KeyRound
            className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
            aria-hidden="true"
          />
          <span className="truncate">{fallbackSummary || t("Secret required")}</span>
        </div>
        <p className="text-xs text-[var(--ink-secondary)]">
          {isUnavailable
            ? itemLoadError
              ? t("Request details unavailable: {error}", { error: itemLoadError })
              : t("Request details unavailable.")
            : t("Loading secret request details...")}
        </p>
        <TrayResponseFooter
          error={errorText}
          busy={busy}
          synchronized={synchronized}
          onRetry={isUnavailable ? onRetryLoad : undefined}
          onDismiss={() => void handleDecline()}
          dismissLabel="Decline"
        />
      </div>
    );
  }

  return (
    <form onSubmit={(event) => void handleSave(event)} {...strikeCardProps("secret")}>
      <StrikeRail />
      <StrikeHeader label={t("▲ SECRET // VAULT")} />
      {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
      <StrikeTrail trail={trail} />

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]">
          <KeyRound
            className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
            aria-hidden="true"
          />
          <span className="truncate">{item.label}</span>
        </div>
        {item.url
          ? (() => {
              let setupHost: string | null = null;
              try {
                setupHost = new URL(item.url).host || null;
              } catch {
                setupHost = null;
              }
              return (
                <button
                  type="button"
                  title={item.url}
                  onClick={() => void openExternal(item.url!).catch(() => undefined)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                >
                  {t("Open setup")}
                  {setupHost ? (
                    <span className="max-w-[160px] truncate font-mono text-[10px] text-[var(--ink-muted)]">
                      {setupHost}
                    </span>
                  ) : null}
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </button>
              );
            })()
          : null}
      </div>

      <p className="text-xs text-[var(--ink-secondary)]">{item.reason}</p>

      {item.fields && item.fields.length > 0 ? (
        <div className="space-y-2">
          {item.fields.map((field) => {
            const isMasked = field.secret !== false;
            const revealed = revealedFields[field.name] === true;
            return (
              <div key={field.name} className="space-y-1">
                <label
                  htmlFor={`secret-${item.id}-${field.name}`}
                  className="block text-2xs font-medium text-[var(--ink-secondary)]"
                >
                  {field.label}
                </label>
                <div className="relative flex items-center">
                  <input
                    id={`secret-${item.id}-${field.name}`}
                    type={isMasked && !revealed ? "password" : "text"}
                    autoComplete={isMasked ? "new-password" : "off"}
                    spellCheck={false}
                    value={fieldValues[field.name] ?? ""}
                    onChange={(event) => {
                      const value = event.target.value;
                      onDraftChange((prev) => ({
                        ...prev,
                        fields: { ...prev.fields, [field.name]: value },
                      }));
                    }}
                    placeholder={field.placeholder ?? ""}
                    className={`w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] py-1.5 pl-3 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none ${
                      isMasked ? "pr-9" : "pr-3"
                    }`}
                  />
                  {isMasked ? (
                    <button
                      type="button"
                      onClick={() =>
                        setRevealedFields((prev) => ({ ...prev, [field.name]: !revealed }))
                      }
                      aria-pressed={revealed}
                      aria-label={t("Show secret")}
                      className="absolute right-1.5 inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                    >
                      {revealed ? (
                        <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="relative flex items-center">
          <input
            type={showSingle ? "text" : "password"}
            autoComplete="new-password"
            spellCheck={false}
            value={singleValue}
            onChange={(event) => {
              const single = event.target.value;
              onDraftChange((prev) => ({ ...prev, single }));
            }}
            placeholder={item.placeholder ?? t("Enter secret value")}
            aria-label={item.label}
            className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] py-1.5 pl-3 pr-9 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setShowSingle((prev) => !prev)}
            aria-pressed={showSingle}
            aria-label={t("Show secret")}
            className="absolute right-1.5 inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {showSingle ? (
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      )}

      <p className="flex items-center gap-1.5 text-2xs text-[var(--ink-muted)]">
        <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{t("Kept in memory only · never saved to browser storage")}</span>
      </p>

      <TrayResponseFooter
        error={errorText}
        busy={busy}
        synchronized={synchronized}
        onDismiss={() => void handleDecline()}
        dismissLabel="Decline"
      >
        <button
          type="submit"
          disabled={!synchronized || busy || answer === null}
          data-variant="submit"
          className="hud-strike-btn"
        >
          {busy ? t("Saving...") : t("Submit")}
        </button>
      </TrayResponseFooter>
    </form>
  );
}

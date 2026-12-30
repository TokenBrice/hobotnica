import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2RuntimeRequest,
  WireProviderApprovalDecision,
  WireProviderApprovalOption,
  WireProviderRequestKind,
} from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, ChevronDown, ChevronUp, RefreshCw, ShieldAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";

import { useT } from "../../i18n/index.ts";
import {
  APPROVAL_KIND_LABEL,
  approvalItemKey,
  getWarnedApprovalOptions,
  isRequestSynchronized,
  toStrikeApprovalKind,
  trayCardKey,
} from "../../state/approvalResolution.ts";
import {
  approvalSubmissions,
  submitApprovalOnce,
  type ApprovalSubmission,
} from "../../state/approvalSubmissions.ts";
import { newClientId } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import type { CockpitStoreState } from "../../state/store/types.ts";
import { deriveTrayProvenance } from "../../state/triageBlastRadius.ts";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
import { ProviderIcon } from "../ProviderIcons.tsx";
import type { ChildSubagentProvenance, ItemLoadState } from "./useChildRequestHydration.ts";

const STRIKE_CARD_CLASS = "hud-strike-card hud-chamfer";

type StrikeKind = WireProviderRequestKind | "secret" | "question" | "paused";

/** Where a strike card's request came from and when it started waiting. */
export interface TrayStrikeTrail {
  readonly threadId: string;
  readonly kind: "approval" | "question" | "secret";
  readonly requestId: string;
  readonly createdAt: string | null;
}

export function StrikeRail() {
  return <span aria-hidden="true" className="hud-hazard-rail hud-strike-rail" />;
}

export function StrikeHeader({
  label,
  meta,
}: {
  readonly label: string;
  readonly meta?: ReactNode;
}) {
  return (
    <div className="hud-strike-head" data-strike-head="">
      <span className="hud-strike-label">{label}</span>
      {meta ? <span className="hud-strike-meta">{meta}</span> : null}
    </div>
  );
}

export function StrikeTrail({ trail }: { readonly trail: TrayStrikeTrail | null | undefined }) {
  const t = useT("approvals");
  const provenance = useCockpitStore(
    useShallow((state) =>
      trail
        ? deriveTrayProvenance(
            state.shell,
            trail.threadId,
            trail.kind,
            trail.requestId,
            trail.createdAt ?? "",
            t,
          )
        : null,
    ),
  );
  if (!provenance) return null;
  const waitingSinceMs = trail?.createdAt ? Date.parse(trail.createdAt) : Number.NaN;
  return (
    <p className="hud-strike-prov" data-strike-provenance="">
      <span>{provenance.project}</span>
      <span>{provenance.seat}</span>
      <span className="hud-strike-prov-checkout">{provenance.checkout}</span>
      {!Number.isFinite(waitingSinceMs) ? null : (
        <span>
          {"⧗ "}
          <ElapsedTimer startedAtMs={waitingSinceMs} completedAtMs={null} format="compact" />
        </span>
      )}
    </p>
  );
}

type StrikeStamp = "full-access" | "push-hook" | "warning";

const STRIKE_STAMP_LABEL: Readonly<Record<StrikeStamp, string>> = {
  "full-access": "FULL ACCESS",
  "push-hook": "PUSH HOOK",
  warning: "ESCALATION WARNING",
};

function StrikeCriticalBand({ stamps }: { readonly stamps: ReadonlyArray<StrikeStamp> }) {
  const t = useT("approvals");
  return (
    <div
      className="hud-hazard hud-hazard-critical hud-strike-band"
      data-strike-critical=""
      role="note"
      aria-label={t("Escalated request")}
    >
      {stamps.map((stamp) => (
        <span key={stamp} className="hud-strike-band-stamp" data-stamp={stamp}>
          ▲ {t(STRIKE_STAMP_LABEL[stamp])}
        </span>
      ))}
    </div>
  );
}

export function strikeCardProps(kind: StrikeKind, critical = false) {
  return {
    className: STRIKE_CARD_CLASS,
    "data-strike-kind": kind,
    ...(critical ? { "data-critical": "true" } : {}),
  };
}

export function SubagentProvenanceHeader({
  provenance,
}: {
  readonly provenance: ChildSubagentProvenance;
}) {
  const t = useT("approvals");
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);

  return (
    <div className="hud-strike-seat">
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <ProviderIcon provider={provenance.provider} size={13} colored />
        <span className="truncate">
          <span className="text-2xs text-[var(--ink-muted)]">{t("Subagent")} · </span>
          <span className="font-medium text-[var(--ink-primary)]">{provenance.title}</span>
        </span>
        {provenance.modelLabel ? (
          <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
            {provenance.modelLabel}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        onClick={() => inspectSubagent(provenance.inspectTarget)}
        className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
      >
        {t("Inspect ↗")}
      </button>
    </div>
  );
}

const IDLE_SUBMISSION: ApprovalSubmission = { busy: false, error: null };

export const useSubmission = (key: string) =>
  approvalSubmissions((state) => state[key] ?? IDLE_SUBMISSION);

export function TrayResponseFooter({
  error,
  busy,
  synchronized,
  onRetry,
  onDismiss,
  dismissLabel = "Dismiss",
  children,
}: {
  readonly error: string | null;
  readonly busy: boolean;
  /** Answers stay locked until the request is known to be current; Retry only reads. */
  readonly synchronized: boolean;
  readonly onRetry?: (() => void) | undefined;
  readonly onDismiss: () => void;
  readonly dismissLabel?: "Dismiss" | "Decline";
  readonly children?: ReactNode;
}) {
  const t = useT("approvals");
  return (
    <>
      {error ? (
        <p role="alert" className="text-2xs text-[var(--status-failed)]">
          {error}
        </p>
      ) : null}
      <div
        className={`flex items-center border-t border-[var(--hairline-subtle)] pt-2 ${children ? "justify-between gap-2" : "gap-1.5"}`}
      >
        {onRetry ? (
          <button
            type="button"
            disabled={busy}
            onClick={onRetry}
            data-size="sm"
            className="hud-strike-btn"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            {t("Retry")}
          </button>
        ) : null}
        <button
          type="button"
          disabled={!synchronized || busy}
          onClick={onDismiss}
          data-variant={dismissLabel === "Decline" ? "deny" : "ghost"}
          className="hud-strike-btn"
        >
          {t(dismissLabel)}
        </button>
        {children}
      </div>
    </>
  );
}

// Typed decline reasons outlive their card, which unmounts when a person steps to another one.
const APPROVAL_FEEDBACK_DRAFT_LIMIT = 256;
export const approvalFeedbackDrafts = new Map<string, string>();
function saveApprovalFeedback(key: string, value: string): void {
  approvalFeedbackDrafts.delete(key);
  if (value.length === 0) return;
  approvalFeedbackDrafts.set(key, value);
  const oldest = approvalFeedbackDrafts.keys().next();
  if (approvalFeedbackDrafts.size > APPROVAL_FEEDBACK_DRAFT_LIMIT && oldest.done !== true) {
    approvalFeedbackDrafts.delete(oldest.value);
  }
}

const DENY_SLOT_STYLE = { flex: "0 0 30%", marginInlineStart: "auto" } as const;
const isDenyDecision = (decision: WireProviderApprovalDecision) =>
  decision === "decline" || decision === "cancel";
const denyRank = (decision: WireProviderApprovalDecision) =>
  decision === "decline" ? 2 : decision === "cancel" ? 1 : 0;

/** Roughly the lines the compact request box shows before it scrolls. */
const COMPACT_REQUEST_LINES = 5;
const COMPACT_REQUEST_COLUMNS = 60;

function RequestText({ text }: { readonly text: string }) {
  const t = useT("approvals");
  const [expanded, setExpanded] = useState(false);
  const lines = text
    .split("\n")
    .reduce(
      (total, line) => total + Math.max(1, Math.ceil(line.length / COMPACT_REQUEST_COLUMNS)),
      0,
    );
  return (
    <div className="space-y-1">
      <pre
        // Focusable so the compact box scrolls from the keyboard too.
        tabIndex={0}
        aria-label={t("Request")}
        className={`${expanded ? "" : "max-h-28 "}overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-control)] bg-[var(--surface-canvas)] px-3 py-2 font-mono text-xs text-[var(--ink-primary)]`}
      >
        {text}
      </pre>
      {lines > COMPACT_REQUEST_LINES ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {expanded ? (
            <ChevronUp className="h-3 w-3" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3 w-3" aria-hidden="true" />
          )}
          {expanded ? t("Show less") : t("Show full request")}
        </button>
      ) : null}
    </div>
  );
}

export function ApprovalCard({
  rootThreadId,
  isCurrent,
  threadId,
  request,
  item,
  provenance,
  trail,
  fallbackSummary,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly rootThreadId: string;
  readonly isCurrent?: (() => boolean) | undefined;
  readonly threadId: string;
  readonly request: WireOrchestrationV2RuntimeRequest;
  readonly item: WireOrchestrationV2ApprovalRequestTurnItem | null;
  readonly provenance?: ChildSubagentProvenance | null | undefined;
  readonly trail?: TrayStrikeTrail | null | undefined;
  readonly fallbackSummary?: string | null | undefined;
  readonly itemLoadState?: ItemLoadState;
  readonly itemLoadError?: string | null | undefined;
  readonly onRetryLoad?: (() => void) | undefined;
}) {
  const t = useT("approvals");
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const isSynchronized = (state: CockpitStoreState) =>
    isRequestSynchronized(state, rootThreadId, threadId);
  const synchronized = useCockpitStore(isSynchronized);
  const feedbackKey = approvalItemKey(threadId, request.id);
  const [feedback, setFeedback] = useState(() => approvalFeedbackDrafts.get(feedbackKey) ?? "");
  const submissionKey = trayCardKey({ kind: "approval", threadId, requestId: request.id });
  const { busy, error } = useSubmission(submissionKey);
  const [refused, setRefused] = useState(false);
  const errorText = refused
    ? t("That request is no longer pending or changed. Review the queue before deciding.")
    : error;

  const respond = async (decision: WireProviderApprovalDecision) => {
    if (!isSynchronized(useCockpitStore.getState())) return;
    if (isCurrent && !isCurrent()) {
      setRefused(true);
      return;
    }
    setRefused(false);
    await submitApprovalOnce(submissionKey, async () => {
      const trimmedFeedback = feedback.trim();
      await dispatchCommand({
        type: "runtime-request.respond",
        commandId: newClientId("cmd"),
        threadId,
        requestId: request.id,
        decision,
        ...(decision === "decline" && trimmedFeedback.length > 0
          ? { feedback: trimmedFeedback }
          : {}),
      });
      saveApprovalFeedback(feedbackKey, "");
    });
  };

  const options: ReadonlyArray<WireProviderApprovalOption> =
    item === null
      ? [
          { decision: "accept", label: t("Approve") },
          { decision: "decline", label: t("Deny") },
        ]
      : (item.options ?? [
          { decision: "accept", label: t("Approve") },
          { decision: "acceptForSession", label: t("Approve Session") },
          { decision: "decline", label: t("Deny") },
        ]);
  const warnedOptions = getWarnedApprovalOptions(options);
  // The last slot always belongs to Deny, so options that load under a resting pointer can never
  // put an approval where Deny was.
  const slottedOptions = options.toSorted(
    (left, right) => denyRank(left.decision) - denyRank(right.decision),
  );
  const lastOption = slottedOptions.at(-1);
  const denySlot =
    lastOption !== undefined && isDenyDecision(lastOption.decision) ? lastOption.decision : null;
  const fullAccessBadgeLabel =
    item?.fullAccessOverride === "ask_rule"
      ? t("Ask rule triggered")
      : item?.fullAccessOverride === "provider_check"
        ? t("Safety check required")
        : null;
  const strikeKind = toStrikeApprovalKind(item?.requestKind ?? request.kind);
  const stamps: StrikeStamp[] = [];
  if (item?.fullAccessOverride !== undefined) stamps.push("full-access");
  if (item?.pushHooks !== undefined) stamps.push("push-hook");
  if (stamps.length === 0 && warnedOptions.length > 0) stamps.push("warning");

  return (
    <div {...strikeCardProps(strikeKind, stamps.length > 0)}>
      <StrikeRail />
      {stamps.length > 0 ? <StrikeCriticalBand stamps={stamps} /> : null}
      <StrikeHeader
        label={t("▲ APPROVAL // {kind}", { kind: t(APPROVAL_KIND_LABEL[strikeKind]) })}
        meta={
          item?.requestKind && item.requestKind !== strikeKind ? (
            <span data-request-kind="">{item.requestKind}</span>
          ) : undefined
        }
      />
      {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
      <StrikeTrail trail={trail} />

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]">
          <ShieldAlert
            className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
            aria-hidden="true"
          />
          <span className="min-w-0 break-words">
            {item?.title ||
              fallbackSummary ||
              t("Approval required ({kind})", { kind: request.kind })}
          </span>
          {fullAccessBadgeLabel ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-chip)] border border-[var(--status-needs-you)]/45 bg-[var(--status-needs-you-surface)] px-2 py-0.5 text-2xs font-medium text-[var(--status-needs-you)]">
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              {fullAccessBadgeLabel}
            </span>
          ) : null}
          {item?.appName ? (
            <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)]">
              {item.appName}
            </span>
          ) : null}
        </div>
      </div>

      {item === null && itemLoadState === "loading" ? (
        <p className="border-t border-[var(--hairline-subtle)] pt-2 font-mono text-2xs text-[var(--ink-muted)]">
          {t("Loading approval details...")}
        </p>
      ) : null}

      {item === null && itemLoadState === "unavailable" ? (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-2 text-2xs text-[var(--ink-secondary)]">
          <span className="min-w-0 break-words">
            {itemLoadError
              ? t("Request details unavailable: {error}", { error: itemLoadError })
              : t("Request details unavailable.")}
          </span>
          {onRetryLoad ? (
            <button
              type="button"
              onClick={onRetryLoad}
              data-size="sm"
              className="hud-strike-btn shrink-0"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              {t("Retry")}
            </button>
          ) : null}
        </div>
      ) : null}

      {item?.prompt ? <RequestText text={item.prompt} /> : null}

      {item?.reason ? <p className="text-xs text-[var(--ink-secondary)]">{item.reason}</p> : null}

      {item?.pushHooks ? (
        <div className="space-y-1.5 border-t border-[var(--hairline-subtle)] pt-2">
          <div className="flex flex-wrap items-center gap-1.5 text-2xs text-[var(--ink-secondary)]">
            <span className="font-medium text-[var(--ink-primary)]">{t("Push hooks")}</span>
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-primary)]">
              {item.pushHooks.branch}
            </span>
            {item.pushHooks.files.length > 0 ? (
              <span className="text-[var(--ink-muted)]">
                {t(item.pushHooks.files.length === 1 ? "{count} file" : "{count} files", {
                  count: item.pushHooks.files.length,
                })}
              </span>
            ) : null}
          </div>
          {item.pushHooks.commands.length > 0 ? (
            <ul className="space-y-1">
              {item.pushHooks.commands.map((hook) => (
                <li
                  key={`${hook.name}\0${hook.command}`}
                  className="flex flex-wrap items-baseline gap-1.5 rounded-[var(--radius-control)] bg-[var(--surface-subtle)] px-2.5 py-1"
                >
                  {hook.name ? (
                    <span className="text-2xs font-medium text-[var(--ink-secondary)]">
                      {hook.name}
                    </span>
                  ) : null}
                  <code className="min-w-0 break-all font-mono text-xs text-[var(--ink-primary)]">
                    {hook.command}
                  </code>
                </li>
              ))}
            </ul>
          ) : null}
          {item.pushHooks.files.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {item.pushHooks.files.map((filePath) => (
                <span
                  key={filePath}
                  className="rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]"
                >
                  {filePath}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {request.responseCapability.type === "live" && request.responseCapability.supportsFeedback ? (
        <input
          type="text"
          value={feedback}
          onChange={(event) => {
            setFeedback(event.target.value);
            saveApprovalFeedback(feedbackKey, event.target.value);
          }}
          placeholder={t("Optional decline reason...")}
          aria-label={t("Approval feedback")}
          className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
        />
      ) : null}

      {errorText ? (
        <p role="alert" className="text-2xs text-[var(--status-failed)]">
          {errorText}
        </p>
      ) : null}

      <div className="space-y-1.5 border-t border-[var(--hairline-subtle)] pt-2">
        {warnedOptions.length > 0 ? (
          <div className="space-y-1">
            {warnedOptions.map((option) => (
              <p
                key={option.decision}
                id={`approval-warning-${request.id}-${option.decision}`}
                className="flex items-start gap-1.5 text-2xs text-[var(--status-needs-you)]"
              >
                <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                <span>
                  <span className="font-medium">{option.label}:</span> {option.warning}
                </span>
              </p>
            ))}
          </div>
        ) : null}

        <div className="hud-strike-actions">
          {slottedOptions.map((option) => {
            const isDecline = isDenyDecision(option.decision);
            const isPrimary = option.decision === "accept";
            const isEscalating =
              option.decision === "acceptForSession" || option.decision === "acceptAlways";
            const hasWarning =
              typeof option.warning === "string" && option.warning.trim().length > 0;
            const warningId = hasWarning
              ? `approval-warning-${request.id}-${option.decision}`
              : undefined;
            const variant = isPrimary
              ? "approve"
              : isDecline
                ? "deny"
                : isEscalating
                  ? "session"
                  : "neutral";

            return (
              <button
                key={option.decision}
                type="button"
                disabled={!synchronized || busy || (item === null && !isDecline)}
                style={option.decision === denySlot ? DENY_SLOT_STYLE : undefined}
                aria-describedby={warningId}
                onClick={() => void respond(option.decision)}
                data-variant={variant}
                data-warned={hasWarning ? "true" : undefined}
                className="hud-strike-btn"
              >
                {option.label}
              </button>
            );
          })}
          {denySlot === null ? <span aria-hidden="true" style={DENY_SLOT_STYLE} /> : null}
        </div>
      </div>
    </div>
  );
}

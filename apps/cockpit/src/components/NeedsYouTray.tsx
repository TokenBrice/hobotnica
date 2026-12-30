import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireChatAttachment,
  WireSendableChatAttachment,
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2UserInputRequestTurnItem,
  WireProviderApprovalDecision,
  WireProviderApprovalOption,
  WireProviderRequestKind,
  WireSecretRequestAnswer,
  WireUserInputAttachments,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Paperclip,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { shallow } from "zustand/vanilla/shallow";
import type { CockpitStoreState } from "../state/store/types.ts";
import { useFleetChildShells } from "../state/useFleetChildShells.ts";

import "../styles/cyber-hud.css";
import "../styles/hud-rail.css";
import { useT, type Translator } from "../i18n/index.ts";
import {
  APPROVAL_KIND_LABEL,
  approvalItemKey,
  deriveRuntimeRequestTurnItemId,
  formatTrayCardKindLabel,
  getWarnedApprovalOptions,
  isRequestSynchronized,
  resolveChildActionItemId,
  toChildCardRuntimeRequest,
  toStrikeApprovalKind,
  type TrayCardKind,
} from "../state/approvalResolution.ts";
import { clipboardFiles, isImeKeyEvent, newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore, type InspectedChildTarget } from "../state/cockpitStore.ts";
import { selectThreadFleet, type FleetAgentEntry } from "../state/fleetReducer.ts";
import { triggerHudImpulse } from "../state/hudImpulse.ts";
import { resolveProviderIdentityKey } from "../state/providerOptions.ts";
import {
  buildSecretRequestAnswerPayload,
  buildUserInputAnswersPayload,
  clearQuestionDraft,
  createInitialQuestionDrafts,
  deleteQuestionUpload,
  updateQuestionDraft,
  updateQuestionUploads,
  useQuestionDraft,
  validateQuestionDrafts,
  type QuestionDraftAnswer,
  type QuestionUpload,
} from "../state/questionDrafts.ts";
import {
  findChildAttentionOwner,
  isLiveShellThread,
  selectChildPendingOperatorActionsForRoot,
  type ChildPendingOperatorAction,
} from "../state/shellReducer.ts";
import { formatCompactModelEffort } from "../state/subagentDetails.ts";
import { formatPausedReason } from "../state/subagentFormat.ts";
import {
  selectPendingOperatorActions,
  type ThreadPendingOperatorAction,
} from "../state/threadSync.ts";
import { deriveTrayProvenance, trayCardKey } from "../state/triageBlastRadius.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { PausedTaskContinue } from "./PausedTaskContinue.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

export interface NeedsYouTrayProps {
  readonly threadId: string;
  /**
   * Controlled card, as a `trayCardKey`. While it names a card in the tray, the tray shows
   * exactly that card, so a host's keyboard strikes act on what the operator sees.
   */
  readonly activeRequestKey?: string | null | undefined;
  readonly isApprovalCurrent?: ((cardKey: string) => boolean) | undefined;
  /** Called with the next card's key when the operator steps the tray to another card. */
  readonly onActiveRequestChange?: ((key: string) => void) | undefined;
}

type ItemLoadState = "ready" | "loading" | "unavailable";

interface ItemFetchRecord {
  readonly status: "loading" | "done" | "missing" | "error";
  readonly error?: string;
}

interface ChildSubagentProvenance {
  readonly childThreadId: string;
  readonly title: string;
  readonly provider: string | null;
  readonly modelLabel: string | null;
  readonly inspectTarget: InspectedChildTarget;
}

interface TrayCardDescriptor {
  readonly cardId: string;
  /** `trayCardKey` identity shared with the triage queue. */
  readonly refKey: string;
  readonly renderKey: string;
  readonly kind: TrayCardKind;
  readonly requestId: string;
  readonly sourceLabel: string;
  readonly chipLabel: string;
  readonly childThreadId: string | null;
  readonly childKeys: ReadonlySet<string>;
  readonly ownAction: ThreadPendingOperatorAction | null;
  readonly childAction: ChildPendingOperatorAction | null;
  readonly provenance: ChildSubagentProvenance | null;
  readonly pausedAgent?: FleetAgentEntry & {
    readonly pause: NonNullable<FleetAgentEntry["pause"]>;
  };
}

const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];

const STRIKE_CARD_CLASS = "hud-strike-card hud-chamfer";

type StrikeKind = WireProviderRequestKind | "secret" | "question" | "paused";

/** Where a strike card's request came from and when it started waiting. */
interface TrayStrikeTrail {
  readonly threadId: string;
  readonly kind: "approval" | "question" | "secret";
  readonly requestId: string;
  readonly createdAt: string | null;
}

function StrikeRail() {
  return <span aria-hidden="true" className="hud-hazard-rail hud-strike-rail" />;
}

function StrikeHeader({ label, meta }: { readonly label: string; readonly meta?: ReactNode }) {
  return (
    <div className="hud-strike-head" data-strike-head="">
      <span className="hud-strike-label">{label}</span>
      {meta ? <span className="hud-strike-meta">{meta}</span> : null}
    </div>
  );
}

function StrikeTrail({ trail }: { readonly trail: TrayStrikeTrail | null | undefined }) {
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

function strikeCardProps(kind: StrikeKind, critical = false) {
  return {
    className: STRIKE_CARD_CLASS,
    "data-strike-kind": kind,
    ...(critical ? { "data-critical": "true" } : {}),
  };
}

const NEEDS_YOU_SHOW_ALL_PAGE = 10;
// Typed decline reasons outlive their card, which unmounts when a person steps to another one.
const APPROVAL_FEEDBACK_DRAFT_LIMIT = 256;
const approvalFeedbackDrafts = new Map<string, string>();
function saveApprovalFeedback(key: string, value: string): void {
  approvalFeedbackDrafts.delete(key);
  if (value.length === 0) return;
  approvalFeedbackDrafts.set(key, value);
  const oldest = approvalFeedbackDrafts.keys().next();
  if (approvalFeedbackDrafts.size > APPROVAL_FEEDBACK_DRAFT_LIMIT && oldest.done !== true) {
    approvalFeedbackDrafts.delete(oldest.value);
  }
}

interface Submission {
  readonly busy: boolean;
  readonly error: string | null;
}
const IDLE_SUBMISSION: Submission = { busy: false, error: null };
// Keyed by `trayCardKey` outside the cards: stepping away unmounts a card, and coming back must
// neither reopen a decision that is still in flight nor hide why it failed.
const submissions = create<Readonly<Record<string, Submission>>>(() => ({}));

function setSubmission(key: string, next: Submission | null): void {
  submissions.setState((state) => {
    const { [key]: _previous, ...rest } = state;
    return next === null ? rest : { ...rest, [key]: next };
  }, true);
}

/** Runs one decision per request at a time and keeps its failure until the next attempt. */
async function submitOnce(key: string, work: () => Promise<unknown>): Promise<void> {
  if (submissions.getState()[key]?.busy === true) return;
  const attempt: Submission = { busy: true, error: null };
  // A sign-out clears the entry; a reply that lands later belongs to nobody.
  const settle = (next: Submission | null) => {
    if (submissions.getState()[key] === attempt) setSubmission(key, next);
  };
  setSubmission(key, attempt);
  try {
    await work();
    settle(null);
  } catch (error) {
    settle({ busy: false, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Forgets failures the caller proves gone. A decision in flight keeps its lock. */
function pruneFailedSubmissions(isGone: (key: string) => boolean): void {
  submissions.setState((state) => {
    const entries = Object.entries(state);
    const kept = entries.filter(([key, submission]) => submission.busy || !isGone(key));
    return kept.length === entries.length ? state : Object.fromEntries(kept);
  }, true);
}

export function resetNeedsYouTrayDecisions(): void {
  submissions.setState({}, true);
  approvalFeedbackDrafts.clear();
}

useCockpitStore.subscribe((state, previous) => {
  const signedOut =
    state.authStatus !== previous.authStatus && state.authStatus !== "authenticated";
  if (signedOut || (state.session !== previous.session && previous.session !== null)) {
    resetNeedsYouTrayDecisions();
  }
});

const useSubmission = (key: string) => submissions((state) => state[key] ?? IDLE_SUBMISSION);

interface SecretDraft {
  readonly single: string;
  readonly fields: Readonly<Record<string, string>>;
}
const EMPTY_SECRET_DRAFT: SecretDraft = { single: "", fields: {} };

/** The card to show once `goneId` left: the next one in the previous order, else the one before. */
function adjacentCardIndex(
  previousIds: ReadonlyArray<string>,
  goneId: string,
  cards: ReadonlyArray<TrayCardDescriptor>,
): number {
  const at = previousIds.indexOf(goneId);
  if (at < 0) return 0;
  const candidates = [...previousIds.slice(at + 1), ...previousIds.slice(0, at).reverse()];
  for (const id of candidates) {
    const index = cards.findIndex((card) => card.cardId === id);
    if (index >= 0) return index;
  }
  return 0;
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

const CARD_FOCUS_RING_CLASS =
  "rounded-[var(--radius-card)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring-focus)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--surface-canvas)]";

function formatCollapsedSummary(cards: ReadonlyArray<TrayCardDescriptor>, t: Translator): string {
  let approvals = 0;
  let questions = 0;
  let secrets = 0;
  let paused = 0;
  const childNames: string[] = [];
  const seenChildNames = new Set<string>();

  for (const card of cards) {
    if (card.kind === "approval") approvals += 1;
    else if (card.kind === "question") questions += 1;
    else if (card.kind === "paused") paused += 1;
    else secrets += 1;

    if (card.childThreadId !== null && !seenChildNames.has(card.sourceLabel)) {
      seenChildNames.add(card.sourceLabel);
      childNames.push(card.sourceLabel);
    }
  }

  const parts: string[] = [];
  if (approvals > 0) {
    parts.push(t(approvals === 1 ? "{count} approval" : "{count} approvals", { count: approvals }));
  }
  if (questions > 0) {
    parts.push(t(questions === 1 ? "{count} question" : "{count} questions", { count: questions }));
  }
  if (secrets > 0) {
    parts.push(t(secrets === 1 ? "{count} secret" : "{count} secrets", { count: secrets }));
  }
  if (paused > 0) parts.push(t("{count} paused", { count: paused }));

  const countsText = parts.join(", ");
  if (childNames.length === 0) return countsText;

  const visibleNames = childNames.slice(0, 3);
  const overflow = childNames.length - visibleNames.length;
  const namesSuffix =
    overflow > 0 ? `${visibleNames.join(", ")}, +${overflow}` : visibleNames.join(", ");
  return `${countsText} (${namesSuffix})`;
}

function isQuestionUpload(
  attachment: WireChatAttachment,
): attachment is WireSendableChatAttachment {
  return attachment.type === "image" || attachment.type === "file";
}

function isQuestionAnswered(draft: QuestionDraftAnswer | undefined): boolean {
  return (draft?.selected.length ?? 0) > 0 || (draft?.customText.trim().length ?? 0) > 0;
}

function SubagentProvenanceHeader({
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

function PausedTaskCard({
  threadId,
  agent,
}: {
  readonly threadId: string;
  readonly agent: NonNullable<TrayCardDescriptor["pausedAgent"]>;
}) {
  const t = useT("approvals");
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  return (
    <div {...strikeCardProps("paused")} data-paused-task={agent.subagentId}>
      <StrikeRail />
      <StrikeHeader label={t("▲ PAUSED // SEAT LIMIT")} />
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 text-xs">
          <div className="truncate font-medium text-[var(--ink-primary)]">{agent.title}</div>
          <div className="text-2xs text-[var(--status-needs-you)]">
            {formatPausedReason(agent.pause, agent.executionTimeoutMs)}
          </div>
        </div>
        <button
          type="button"
          onClick={() =>
            inspectSubagent({
              key: agent.key,
              owningThreadId: agent.owningThreadId,
              subagentId: agent.subagentId,
              childThreadId: agent.childThreadId,
              origin: agent.origin,
            })
          }
          className="shrink-0 cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {t("Inspect ↗")}
        </button>
      </div>
      {agent.pause.partialSummary ? (
        <p className="line-clamp-2 text-xs text-[var(--ink-secondary)]">
          {agent.pause.partialSummary}
        </p>
      ) : null}
      <div>
        <PausedTaskContinue
          parentThreadId={threadId}
          taskId={agent.subagentId}
          pause={agent.pause}
          allowStop={true}
        />
      </div>
    </div>
  );
}

function ApprovalCard({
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
    await submitOnce(submissionKey, async () => {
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

function TrayResponseFooter({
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

function QuestionCard({
  rootThreadId,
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
  readonly threadId: string;
  readonly request: WireOrchestrationV2RuntimeRequest;
  readonly item: WireOrchestrationV2UserInputRequestTurnItem | null;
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
  const questions = item?.questions ?? [];
  const [questionIndex, setQuestionIndex] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const submissionKey = trayCardKey({ kind: "question", threadId, requestId: request.id });
  const { busy, error: submissionError } = useSubmission(submissionKey);

  const safeIndex = Math.min(questionIndex, Math.max(0, questions.length - 1));
  const currentQuestion = questions[safeIndex] ?? null;
  const responseMode = request.responseCapability.type;
  const isMessageMode = responseMode === "message";

  const draftKey = JSON.stringify([threadId, request.id]);
  const draftItemId = item?.id ?? deriveRuntimeRequestTurnItemId(request.id);
  const { answers: savedAnswers, attempt, uploads } = useQuestionDraft(draftKey);
  const drafts = savedAnswers ?? createInitialQuestionDrafts(questions);
  const picker = useRef<HTMLInputElement>(null);
  const [dragOverQuestionId, setDragOverQuestionId] = useState<string | null>(null);
  const eligibleQuestions = questions.filter((question) =>
    isMessageMode
      ? question.attachmentsAllowedInMessage === true
      : responseMode === "live" && question.attachmentsAllowed === true,
  );
  const attachmentsByQuestionId: WireUserInputAttachments = Object.fromEntries(
    eligibleQuestions.flatMap(({ id }) => {
      const files = uploads.flatMap((upload) =>
        upload.questionId === id && upload.status === "ready" ? [upload.attachment] : [],
      );
      return files.length > 0 ? [[id, files]] : [];
    }),
  );
  const attachmentAnswerIds = new Set(Object.keys(attachmentsByQuestionId));
  const hasUnfinishedUploads = uploads.some(
    (upload) =>
      upload.status !== "ready" &&
      eligibleQuestions.some((question) => question.id === upload.questionId),
  );

  const removeUpload = (id: string) => {
    const upload = uploads.find((entry) => entry.id === id);
    updateQuestionUploads(
      draftKey,
      (current) => current.filter((entry) => entry.id !== id),
      draftItemId,
    );
    if (upload?.status === "ready") deleteQuestionUpload(upload.attachment.id);
  };

  const uploadFile = async (upload: QuestionUpload) => {
    const pending = { ...upload, status: "uploading" } as const;
    updateQuestionUploads(
      draftKey,
      (current) =>
        current.some(({ id }) => id === upload.id)
          ? current.map((entry) => (entry.id === upload.id ? pending : entry))
          : [...current, pending],
      draftItemId,
    );
    try {
      const attachment = await useCockpitStore.getState().uploadAttachment(threadId, upload.file);
      if (!isQuestionUpload(attachment)) {
        deleteQuestionUpload(attachment.id);
        throw new Error(t("Unsupported attachment."));
      }
      const ready: QuestionUpload = {
        ...pending,
        status: "ready",
        attachment,
      };
      updateQuestionUploads(
        draftKey,
        (current) => {
          if (!current.includes(pending)) {
            deleteQuestionUpload(attachment.id);
            return current;
          }
          return current.map((entry) => (entry === pending ? ready : entry));
        },
        draftItemId,
      );
    } catch (error) {
      updateQuestionUploads(
        draftKey,
        (current) =>
          !current.includes(pending)
            ? current
            : current.map((entry) =>
                entry === pending
                  ? {
                      ...pending,
                      status: "failed",
                      error: error instanceof Error ? error.message : String(error),
                    }
                  : entry,
              ),
        draftItemId,
      );
    }
  };

  const canAttach = currentQuestion !== null && eligibleQuestions.includes(currentQuestion);

  const addFiles = (files: FileList | readonly File[]) => {
    if (busy || !canAttach) return;
    for (const file of Array.from(files)) {
      void uploadFile({
        id: newClientId("question-upload"),
        questionId: currentQuestion.id,
        file,
        status: "uploading",
      });
    }
  };

  const questionAnswered = (id: string) =>
    isQuestionAnswered(drafts[id]) || attachmentAnswerIds.has(id);

  const toggleOption = (questionId: string, optionValue: string, multiSelect: boolean) => {
    setValidationError(null);
    updateQuestionDraft(
      draftKey,
      (draft) => {
        const prev = draft.answers ?? drafts;
        const existing = prev[questionId] ?? { selected: [], customText: "" };
        if (multiSelect) {
          const already = existing.selected.includes(optionValue);
          const nextSelected = already
            ? existing.selected.filter((entry) => entry !== optionValue)
            : [...existing.selected, optionValue];
          return {
            ...draft,
            answers: { ...prev, [questionId]: { ...existing, selected: nextSelected } },
          };
        }
        return {
          ...draft,
          answers: {
            ...prev,
            [questionId]: { ...existing, selected: [optionValue], customText: "" },
          },
        };
      },
      draftItemId,
    );
  };

  const setCustomText = (questionId: string, text: string, multiSelect: boolean) => {
    setValidationError(null);
    updateQuestionDraft(
      draftKey,
      (draft) => {
        const prev = draft.answers ?? drafts;
        const existing = prev[questionId] ?? { selected: [], customText: "" };
        return {
          ...draft,
          answers: {
            ...prev,
            [questionId]: {
              selected: multiSelect
                ? existing.selected
                : text.trim().length > 0
                  ? []
                  : existing.selected,
              customText: text,
            },
          },
        };
      },
      draftItemId,
    );
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || hasUnfinishedUploads || !isSynchronized(useCockpitStore.getState())) return;
    const missing = validateQuestionDrafts(questions, drafts, attachmentAnswerIds);
    if (missing.length > 0) {
      const firstMissingIndex = questions.findIndex((q) => q.id === missing[0]);
      if (firstMissingIndex !== -1) setQuestionIndex(firstMissingIndex);
      setValidationError(t("Please answer all required questions before submitting."));
      return;
    }
    setValidationError(null);
    const answers = buildUserInputAnswersPayload(questions, drafts, {
      responseMode: isMessageMode ? "message" : "live",
    });
    const attachmentPayload = attachmentAnswerIds.size > 0 ? { attachmentsByQuestionId } : {};
    const payload = JSON.stringify({ answers, ...attachmentPayload });
    const commandId = attempt?.payload === payload ? attempt.commandId : newClientId("cmd");
    updateQuestionDraft(
      draftKey,
      (draft) => ({ ...draft, attempt: { payload, commandId } }),
      draftItemId,
    );
    await submitOnce(submissionKey, async () => {
      await dispatchCommand({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId: request.id,
        answers,
        ...attachmentPayload,
      });
      clearQuestionDraft(draftKey);
    });
  };

  const handleDismiss = async () => {
    if (!isSynchronized(useCockpitStore.getState())) return;
    setValidationError(null);
    await submitOnce(submissionKey, async () => {
      await dispatchCommand({
        type: "thread.user-input.dismiss",
        commandId: newClientId("cmd"),
        threadId,
        requestId: request.id,
      });
      clearQuestionDraft(draftKey);
    });
  };

  if (currentQuestion === null) {
    const isUnavailable = itemLoadState === "unavailable";
    return (
      <div {...strikeCardProps("question")}>
        <StrikeRail />
        <StrikeHeader label={t("▲ QUESTION // INPUT")} />
        {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
        <StrikeTrail trail={trail} />
        <p className="text-xs text-[var(--ink-secondary)]">
          {isUnavailable
            ? itemLoadError
              ? t("Request details unavailable: {error}", { error: itemLoadError })
              : t("Request details unavailable.")
            : fallbackSummary || t("Loading question details...")}
        </p>
        <TrayResponseFooter
          error={validationError ?? submissionError}
          busy={busy}
          synchronized={synchronized}
          onRetry={isUnavailable ? onRetryLoad : undefined}
          onDismiss={() => void handleDismiss()}
        />
      </div>
    );
  }

  const currentDraft = drafts[currentQuestion.id] ?? { selected: [], customText: "" };
  const allowCustom =
    currentQuestion.allowCustomAnswer !== false || currentQuestion.options.length === 0;
  const hasRemainingUnansweredRequired = questions.some(
    (question, idx) =>
      idx > safeIndex && (question.required ?? true) && !questionAnswered(question.id),
  );
  const promoteNext = safeIndex < questions.length - 1 && hasRemainingUnansweredRequired;

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      onPaste={(event) => {
        if (!canAttach || busy) return;
        const files = clipboardFiles(event.clipboardData);
        if (files.length === 0) return;
        if (!event.clipboardData.getData("text/plain")) event.preventDefault();
        addFiles(files);
      }}
      {...strikeCardProps("question")}
    >
      <StrikeRail />
      <StrikeHeader
        label={t("▲ QUESTION // INPUT")}
        meta={
          questions.length > 1 ? (
            <span className="tabular-nums">
              {safeIndex + 1}/{questions.length}
            </span>
          ) : null
        }
      />
      {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
      <StrikeTrail trail={trail} />

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-[var(--ink-primary)]">
            {currentQuestion.header || t("Question")}
          </span>
          {currentQuestion.required === false ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-2 py-0.5 text-2xs text-[var(--ink-muted)]">
              {t("optional")}
            </span>
          ) : null}
          {isMessageMode ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--status-input-surface)] px-2 py-0.5 text-2xs text-[var(--status-input)]">
              {t("non-blocking")}
            </span>
          ) : null}
        </div>
        {questions.length > 1 ? (
          <div
            className="flex shrink-0 items-center gap-1"
            role="group"
            aria-label={t("Question steps")}
          >
            <button
              type="button"
              disabled={safeIndex === 0}
              onClick={() => setQuestionIndex((prev) => Math.max(0, prev - 1))}
              aria-label={t("Previous question")}
              className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-30"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {questions.map((question, idx) => {
              const answered = questionAnswered(question.id);
              const isCurrent = idx === safeIndex;
              return (
                <button
                  key={question.id}
                  type="button"
                  onClick={() => setQuestionIndex(idx)}
                  aria-label={t(answered ? "Question {number} (answered)" : "Question {number}", {
                    number: idx + 1,
                  })}
                  aria-current={isCurrent ? "step" : undefined}
                  className={`tabular-nums min-w-[22px] cursor-pointer rounded-[var(--radius-chip)] border px-1.5 py-0.5 font-mono text-2xs font-medium transition-colors ${
                    isCurrent
                      ? answered
                        ? "border-[var(--status-success)] bg-[var(--status-success-surface)] text-[var(--status-success)]"
                        : "border-[var(--accent-brand)] bg-[var(--surface-elevated)] text-[var(--ink-primary)]"
                      : answered
                        ? "border-[var(--status-success)]/40 bg-[var(--status-success-surface)] text-[var(--status-success)] hover:border-[var(--status-success)]"
                        : "border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {idx + 1}
                </button>
              );
            })}
            <button
              type="button"
              disabled={safeIndex >= questions.length - 1}
              onClick={() => setQuestionIndex((prev) => Math.min(questions.length - 1, prev + 1))}
              aria-label={t("Next question")}
              className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-30"
            >
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>

      <p className="text-xs leading-relaxed text-[var(--ink-primary)]">
        {currentQuestion.question}
      </p>

      {currentQuestion.options.length > 0 ? (
        <div className="divide-y divide-[var(--hairline-subtle)] overflow-hidden rounded-[var(--radius-control)] bg-[var(--surface-subtle)]">
          {currentQuestion.options.map((option) => {
            const optValue = option.value ?? option.label;
            const checked = currentDraft.selected.includes(optValue);
            const description = option.description?.trim();
            const showDescription =
              description !== undefined &&
              description.length > 0 &&
              description !== option.label.trim();
            return (
              <label
                key={optValue}
                className={`block cursor-pointer px-3 py-2 text-xs transition-colors ${
                  checked ? "bg-[var(--surface-elevated)]" : "hover:bg-[var(--surface-hover)]"
                }`}
              >
                <div className="flex items-start gap-2">
                  <input
                    type={currentQuestion.multiSelect ? "checkbox" : "radio"}
                    name={`question-${currentQuestion.id}`}
                    checked={checked}
                    onChange={() =>
                      toggleOption(
                        currentQuestion.id,
                        optValue,
                        Boolean(currentQuestion.multiSelect),
                      )
                    }
                    className="mt-0.5 accent-[var(--accent-primary)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-[var(--ink-primary)]">{option.label}</div>
                    {showDescription ? (
                      <div className="mt-0.5 text-2xs text-[var(--ink-secondary)]">
                        {option.description}
                      </div>
                    ) : null}
                    {option.preview ? (
                      <pre className="mt-1.5 max-h-24 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-chip)] bg-[var(--surface-canvas)] px-2.5 py-1.5 font-mono text-2xs text-[var(--ink-secondary)]">
                        {option.preview}
                      </pre>
                    ) : null}
                  </div>
                </div>
              </label>
            );
          })}
        </div>
      ) : null}

      {allowCustom ? (
        <input
          type="text"
          value={currentDraft.customText}
          onChange={(event) =>
            setCustomText(
              currentQuestion.id,
              event.target.value,
              Boolean(currentQuestion.multiSelect),
            )
          }
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !isImeKeyEvent(event) &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey &&
              safeIndex < questions.length - 1
            ) {
              event.preventDefault();
              setQuestionIndex((prev) => Math.min(questions.length - 1, prev + 1));
            }
          }}
          placeholder={
            currentQuestion.options.length > 0
              ? t("Or enter a custom answer...")
              : t("Type your answer...")
          }
          aria-label={t("Custom answer for {question}", {
            question: currentQuestion.header || currentQuestion.id,
          })}
          className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
        />
      ) : null}

      {canAttach ? (
        <div className="space-y-1">
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              if (event.currentTarget.files) addFiles(event.currentTarget.files);
              event.currentTarget.value = "";
            }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => picker.current?.click()}
            onDragOver={(event) => {
              event.preventDefault();
              if (event.dataTransfer.types.includes("Files")) {
                event.dataTransfer.dropEffect = "copy";
                setDragOverQuestionId(currentQuestion.id);
              }
            }}
            onDragLeave={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                setDragOverQuestionId(null);
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setDragOverQuestionId(null);
              const dataTransfer = event.dataTransfer;
              const fileItems = Array.from(dataTransfer?.items ?? []).filter(
                (item) => item.kind === "file",
              );
              const files: File[] = [];
              if (fileItems.length > 0) {
                for (const item of fileItems) {
                  const entry =
                    typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
                  if (entry?.isDirectory) continue;
                  const file = item.getAsFile();
                  if (file === null || (entry === null && file.size === 0 && file.type === "")) {
                    continue;
                  }
                  files.push(file);
                }
              } else {
                for (const file of Array.from(dataTransfer?.files ?? [])) {
                  if (file.size === 0 && file.type === "") continue;
                  files.push(file);
                }
              }
              if (files.length > 0) addFiles(files);
            }}
            data-drag-over={dragOverQuestionId === currentQuestion.id ? "true" : undefined}
            className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--radius-control)] border border-dashed border-[var(--hairline-strong)] px-3 py-2 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] data-[drag-over=true]:border-[var(--accent-brand)] data-[drag-over=true]:bg-[var(--surface-hover)] disabled:opacity-50"
          >
            <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
            {t("Drop files or choose files")}
          </button>
          {uploads
            .filter((upload) => upload.questionId === currentQuestion.id)
            .map((upload) => (
              <div
                key={upload.id}
                className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-secondary)]"
              >
                <span className="min-w-0 break-all">{upload.file.name}</span>
                {upload.status === "uploading" ? (
                  <span role="status">{t("Uploading…")}</span>
                ) : null}
                {upload.status === "failed" ? (
                  <>
                    <span role="alert" className="text-[var(--status-failed)]">
                      {upload.error}
                    </span>
                    <button type="button" disabled={busy} onClick={() => void uploadFile(upload)}>
                      {t("Retry")}
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t("Remove {name}", { name: upload.file.name })}
                  onClick={() => removeUpload(upload.id)}
                >
                  {t("Remove")}
                </button>
              </div>
            ))}
        </div>
      ) : null}

      <TrayResponseFooter
        error={validationError ?? submissionError}
        busy={busy}
        synchronized={synchronized}
        onDismiss={() => void handleDismiss()}
      >
        <div className="flex items-center gap-1.5">
          {safeIndex < questions.length - 1 ? (
            <button
              type="button"
              onClick={() => setQuestionIndex((prev) => Math.min(questions.length - 1, prev + 1))}
              data-variant={promoteNext ? "submit" : "neutral"}
              className="hud-strike-btn"
            >
              {t("Next")}
            </button>
          ) : null}
          <button
            type="submit"
            disabled={!synchronized || busy || hasUnfinishedUploads}
            data-variant={promoteNext ? "neutral" : "submit"}
            className="hud-strike-btn"
          >
            {busy ? t("Sending...") : isMessageMode ? t("Send Answer") : t("Submit")}
          </button>
        </div>
      </TrayResponseFooter>
    </form>
  );
}

function SecretRequestCard({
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
    await submitOnce(submissionKey, async () => {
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

interface MissingItemTarget {
  readonly cardId: string;
  readonly key: string;
  readonly targetThreadId: string;
  readonly itemId: string;
  readonly isChild: boolean;
}

// Both reducers allocate new action descriptors. Keep the last array while the
// request and item references (and all other descriptor fields) are unchanged.
function createTrayRowsSelector<Input, Row>(
  read: (state: CockpitStoreState) => Input,
  derive: (input: Input) => readonly Row[],
) {
  let last: Input | undefined;
  let rows: readonly Row[] = [];
  return (state: CockpitStoreState) => {
    const input = read(state);
    if (input === last) return rows;
    const next = derive(input);
    last = input;
    if (next.length !== rows.length || next.some((row, i) => !shallow(row, rows[i]))) rows = next;
    return rows;
  };
}

export function NeedsYouTray({
  threadId,
  activeRequestKey,
  isApprovalCurrent,
  onActiveRequestChange,
}: NeedsYouTrayProps) {
  const t = useT("approvals");
  const trayId = useId();
  const provesAbsence = useCockpitStore((state) => {
    const session = rootSession(state, threadId);
    return state.shell.synchronized && session.synchronized && session.projection !== null;
  });
  const snapshotGeneration = useCockpitStore(
    (state) => rootSession(state, threadId).snapshotGeneration,
  );
  const selectActions = useMemo(
    () =>
      createTrayRowsSelector(
        (state) => rootSession(state, threadId).projection,
        selectPendingOperatorActions,
      ),
    [threadId],
  );
  const actions = useCockpitStore(selectActions);
  const selectChildren = useMemo(
    () =>
      createTrayRowsSelector(
        (state) => state.shell,
        (shell) => selectChildPendingOperatorActionsForRoot(shell, threadId),
      ),
    [threadId],
  );
  const pendingChildren = useCockpitStore(selectChildren);
  const subagents = useCockpitStore((state) =>
    pendingChildren.length ? rootSession(state, threadId).projection?.subagents : undefined,
  );
  const providers = useCockpitStore((state) => (pendingChildren.length ? state.providers : null));
  const subagentSummaries = useCockpitStore((state) =>
    pendingChildren.length
      ? (state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES)
      : EMPTY_SUBAGENT_SUMMARIES,
  );
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const fleetAgents = useCockpitStore(
    useShallow((state) =>
      selectThreadFleet(state, threadId).filter((agent) => agent.pause !== null),
    ),
  );
  const focusNeedsYouNonce = useCockpitStore((state) => state.focusNeedsYouNonce);
  const focusNeedsYouTarget = useCockpitStore((state) => state.focusNeedsYouTarget);
  const consumedFocusNeedsYouNonce = useCockpitStore((state) => state.consumedFocusNeedsYouNonce);
  const consumeFocusNeedsYou = useCockpitStore((state) => state.consumeFocusNeedsYou);

  const [collapsedState, setCollapsedState] = useState<{
    readonly collapsed: boolean;
    readonly atFocusNonce: number;
  }>({ collapsed: false, atFocusNonce: 0 });
  const [stepperState, setStepperState] = useState<{
    readonly cardId: string | null;
    readonly atFocusNonce: number;
    readonly showAll: boolean;
    /** The controlled card Show all was toggled for; a new controlled card returns to Single. */
    readonly showAllKey?: string | null;
    /** Card ids in the order last shown, to find the neighbor of a card that left. */
    readonly order: string;
  }>({ cardId: null, atFocusNonce: 0, showAll: false, order: "" });
  const [showAllPageState, setShowAllPageState] = useState({ page: 0, atFocusNonce: 0 });
  const [childItemsByKey, setChildItemsByKey] = useState<
    Readonly<Record<string, WireOrchestrationV2TurnItem | null>>
  >({});
  const [fetchStatusByKey, setFetchStatusByKey] = useState<
    Readonly<Record<string, ItemFetchRecord>>
  >({});
  // Typed secrets live in this tray's memory only: never in browser storage, logs or the store.
  const [secretDrafts, setSecretDrafts] = useState<Readonly<Record<string, SecretDraft>>>({});
  const attemptedKeysRef = useRef<Set<string>>(new Set());
  const inFlightKeysRef = useRef<Map<string, symbol>>(new Map());
  const trayRef = useRef<HTMLElement | null>(null);
  const cardElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const stepperTabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const needsDetails = actions.some((action) => action.kind !== "secret" && action.item === null);
  const selectRequestRows = useMemo(
    () =>
      createTrayRowsSelector(
        (state) =>
          needsDetails ? rootSession(state, threadId).projection?.visibleTurnItems : undefined,
        (rows) =>
          rows?.filter(
            (row) => row.item.type === "approval_request" || row.item.type === "user_input_request",
          ) ?? [],
      ),
    [threadId, needsDetails],
  );
  const requestRows = useCockpitStore(selectRequestRows);
  const childIds = useMemo(() => pendingChildren.map((child) => child.threadId), [pendingChildren]);
  const childShells = useFleetChildShells(childIds);
  const sourceId = focusNeedsYouTarget.sourceAction?.threadId;
  const telemetryIds = useMemo(() => new Set([...childIds, sourceId]), [childIds, sourceId]);
  const telemetry = useCockpitStore(
    useShallow((state) =>
      childIds.length || sourceId
        ? Object.values(state.subagentTelemetryByKey).filter(
            (entry) => entry.childThreadId !== null && telemetryIds.has(entry.childThreadId),
          )
        : [],
    ),
  );

  const parentAudienceIdsByThread = useMemo(() => {
    const ids = new Map<string, Set<string>>();
    for (const entry of telemetry) {
      if (!entry.childThreadId) continue;
      for (const pending of entry.pendingActions) {
        if (pending.audience !== "parent") continue;
        const actions = ids.get(entry.childThreadId) ?? new Set<string>();
        if (pending.requestId) actions.add(pending.requestId);
        if (pending.turnItemId) actions.add(pending.turnItemId);
        ids.set(entry.childThreadId, actions);
      }
    }
    return ids;
  }, [telemetry]);

  const childPendingActions = useMemo(
    () =>
      pendingChildren.filter(
        (child) =>
          child.threadId !== threadId &&
          !parentAudienceIdsByThread.get(child.threadId)?.has(child.id),
      ),
    [parentAudienceIdsByThread, pendingChildren, threadId],
  );

  const childAliasesByThreadId = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const addAlias = (childThreadId: string, alias: string | null | undefined) => {
      if (!alias) return;
      let set = map.get(childThreadId);
      if (!set) {
        set = new Set<string>([childThreadId]);
        map.set(childThreadId, set);
      }
      set.add(alias);
    };

    for (const child of childPendingActions) {
      addAlias(child.threadId, child.threadId);
    }
    for (const sub of subagents ?? []) {
      if (sub.childThreadId) {
        addAlias(sub.childThreadId, sub.id);
      }
    }
    for (const summary of subagentSummaries) {
      if (summary.childThreadId) {
        addAlias(summary.childThreadId, summary.subagentId);
      }
    }
    for (const entry of telemetry) {
      if (entry.childThreadId) {
        addAlias(entry.childThreadId, entry.subagentId);
        addAlias(entry.childThreadId, entry.key);
      }
    }
    return map;
  }, [childPendingActions, subagents, subagentSummaries, telemetry]);

  const childProvenanceByThreadId = useMemo(() => {
    const providerDriverByInstanceId = new Map<string, string>();
    for (const provider of providers ?? []) {
      providerDriverByInstanceId.set(provider.instanceId, provider.driver);
    }

    const telemetryByChildThreadId = new Map<string, (typeof telemetry)[number]>();
    for (const entry of telemetry) {
      if (entry.childThreadId) {
        telemetryByChildThreadId.set(entry.childThreadId, entry);
      }
    }

    const subagentByChildThreadId = new Map<string, NonNullable<typeof subagents>[number]>();
    for (const sub of subagents ?? []) {
      if (sub.childThreadId) {
        subagentByChildThreadId.set(sub.childThreadId, sub);
      }
    }

    const summaryByChildThreadId = new Map<string, WireOrchestrationV2SubagentSummary>();
    for (const summary of subagentSummaries) {
      if (summary.childThreadId) {
        summaryByChildThreadId.set(summary.childThreadId, summary);
      }
    }

    const map = new Map<string, ChildSubagentProvenance>();
    for (const child of childPendingActions) {
      if (map.has(child.threadId)) continue;
      const childShell = childShells[child.threadId];
      const telemetry = telemetryByChildThreadId.get(child.threadId);
      const subagentRecord = subagentByChildThreadId.get(child.threadId);
      const summary = summaryByChildThreadId.get(child.threadId);

      const providerInstanceId =
        telemetry?.providerInstanceId ??
        subagentRecord?.providerInstanceId ??
        summary?.providerInstanceId ??
        childShell?.providerInstanceId ??
        null;
      const driver =
        telemetry?.providerDriver ??
        subagentRecord?.driver ??
        summary?.driver ??
        (providerInstanceId ? (providerDriverByInstanceId.get(providerInstanceId) ?? null) : null);

      const rawModel =
        telemetry?.model ??
        subagentRecord?.model ??
        summary?.model ??
        childShell?.modelSelection?.model ??
        null;

      const rawOrigin = telemetry?.origin ?? summary?.origin ?? subagentRecord?.origin;
      const origin: InspectedChildTarget["origin"] =
        rawOrigin === "provider_native" ? "provider_native" : "app_owned";

      map.set(child.threadId, {
        childThreadId: child.threadId,
        title: child.title,
        provider: resolveProviderIdentityKey(driver, providerInstanceId),
        modelLabel: formatCompactModelEffort(rawModel, null, true),
        inspectTarget: {
          key: telemetry?.key ?? summary?.key ?? child.threadId,
          owningThreadId: telemetry?.owningThreadId ?? threadId,
          subagentId:
            telemetry?.subagentId ?? summary?.subagentId ?? subagentRecord?.id ?? child.threadId,
          childThreadId: child.threadId,
          origin,
        },
      });
    }
    return map;
  }, [
    childPendingActions,
    subagents,
    providers,
    childShells,
    subagentSummaries,
    telemetry,
    threadId,
  ]);

  const trayCards: ReadonlyArray<TrayCardDescriptor> = useMemo(() => {
    const cards: TrayCardDescriptor[] = [];
    for (const action of actions) {
      const requestId = action.kind === "secret" ? action.turnItemId : action.requestId;
      const renderKey =
        action.kind === "question" ? `${action.id}:${action.item?.id ?? "pending"}` : action.id;
      cards.push({
        cardId: action.id,
        refKey: trayCardKey({ kind: action.kind, threadId, requestId }),
        renderKey,
        kind: action.kind,
        requestId,
        sourceLabel: "Root",
        chipLabel: `${t(formatTrayCardKindLabel(action.kind))} · ${t("Root")}`,
        childThreadId: null,
        childKeys: new Set<string>(),
        ownAction: action,
        childAction: null,
        provenance: null,
      });
    }
    for (const child of childPendingActions) {
      const cardId = `child:${child.threadId}:${child.kind}:${child.id}`;
      const itemId = resolveChildActionItemId(child);
      const fetchedItem = childItemsByKey[`${child.threadId}:${itemId}`] ?? null;
      const renderKey =
        child.kind === "question"
          ? `${cardId}:${fetchedItem?.type === "user_input_request" ? fetchedItem.id : "pending"}`
          : cardId;
      cards.push({
        cardId,
        refKey: trayCardKey({ kind: child.kind, threadId: child.threadId, requestId: child.id }),
        renderKey,
        kind: child.kind,
        requestId: child.id,
        sourceLabel: child.title,
        chipLabel: `${t(formatTrayCardKindLabel(child.kind))} · ${child.title}`,
        childThreadId: child.threadId,
        childKeys: childAliasesByThreadId.get(child.threadId) ?? new Set<string>([child.threadId]),
        ownAction: null,
        childAction: child,
        provenance: childProvenanceByThreadId.get(child.threadId) ?? null,
      });
    }
    for (const agent of fleetAgents) {
      if (agent.pause === null) continue;
      const pause = agent.pause;
      cards.push({
        cardId: `paused:${agent.subagentId}:${pause.sourceRunId}`,
        refKey: trayCardKey({ kind: "paused", subagentId: agent.subagentId }),
        renderKey: `paused:${agent.subagentId}:${pause.sourceRunId}`,
        kind: "paused",
        requestId: pause.sourceRunId,
        sourceLabel: agent.title,
        chipLabel: `${t("Paused")} · ${agent.title}`,
        childThreadId: agent.childThreadId,
        childKeys: new Set(
          [agent.key, agent.subagentId, agent.childThreadId].filter((id) => id !== null),
        ),
        ownAction: null,
        childAction: null,
        provenance: null,
        pausedAgent: { ...agent, pause },
      });
    }
    return cards;
  }, [
    actions,
    fleetAgents,
    childAliasesByThreadId,
    childItemsByKey,
    childPendingActions,
    childProvenanceByThreadId,
    t,
    threadId,
  ]);

  const ownItemKey = useCallback(
    (itemId: string) => `${threadId}:${snapshotGeneration}:${itemId}`,
    [snapshotGeneration, threadId],
  );

  const ownMissingTargets: ReadonlyArray<MissingItemTarget> = useMemo(
    () =>
      actions.flatMap((action) => {
        if (action.kind === "secret" || action.item !== null) return [];
        const matchingRow = requestRows.find(
          (row) =>
            (row.item.type === "approval_request" || row.item.type === "user_input_request") &&
            row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        return [
          {
            cardId: action.id,
            key: ownItemKey(itemId),
            targetThreadId: threadId,
            itemId,
            isChild: false,
          },
        ];
      }),
    [actions, ownItemKey, requestRows, threadId],
  );

  const childMissingTargets: ReadonlyArray<MissingItemTarget> = useMemo(
    () =>
      childPendingActions.flatMap((child) => {
        const itemId = resolveChildActionItemId(child);
        const key = `${child.threadId}:${itemId}`;
        if (childItemsByKey[key] !== undefined && childItemsByKey[key] !== null) return [];
        return [
          {
            cardId: `child:${child.threadId}:${child.kind}:${child.id}`,
            key,
            targetThreadId: child.threadId,
            itemId,
            isChild: true,
          },
        ];
      }),
    [childItemsByKey, childPendingActions],
  );

  const missingTargets = useMemo(
    () => [...ownMissingTargets, ...childMissingTargets],
    [childMissingTargets, ownMissingTargets],
  );

  const loadItem = useCallback(
    (target: MissingItemTarget, retry = false) => {
      const { key, targetThreadId, itemId, isChild } = target;
      if (inFlightKeysRef.current.has(key) || (!retry && attemptedKeysRef.current.has(key))) {
        return false;
      }
      const request = Symbol();
      inFlightKeysRef.current.set(key, request);
      attemptedKeysRef.current.add(key);

      const isCurrent = () => {
        if (inFlightKeysRef.current.get(key) !== request) return false;
        inFlightKeysRef.current.delete(key);
        // Activity disconnects effects while hidden but retains this tray's state and attempt keys.
        return true;
      };
      void getTurnItem(targetThreadId, itemId).then(
        (result) => {
          if (!isCurrent()) return;
          if (isChild) setChildItemsByKey((prev) => ({ ...prev, [key]: result.item }));
          setFetchStatusByKey((prev) => ({
            ...prev,
            [key]: { status: result.item !== null ? "done" : "missing" },
          }));
        },
        (error: unknown) => {
          if (!isCurrent()) return;
          const message = error instanceof Error ? error.message : String(error);
          setFetchStatusByKey((prev) => ({ ...prev, [key]: { status: "error", error: message } }));
        },
      );
      return true;
    },
    [getTurnItem],
  );

  const handleRetryLoad = (targetThreadId: string, itemId: string, isChild: boolean) => {
    const key = isChild ? `${targetThreadId}:${itemId}` : ownItemKey(itemId);
    if (loadItem({ cardId: "", key, targetThreadId, itemId, isChild }, true)) {
      setFetchStatusByKey((prev) => ({ ...prev, [key]: { status: "loading" } }));
    }
  };

  const resolveLoadInfo = (
    key: string,
    hasItem: boolean,
  ): { readonly state: ItemLoadState; readonly error: string | null } => {
    if (hasItem) return { state: "ready", error: null };
    const record = fetchStatusByKey[key];
    if (record?.status === "missing" || record?.status === "error" || record?.status === "done") {
      return { state: "unavailable", error: record.error ?? null };
    }
    return { state: "loading", error: null };
  };

  const activeChildItemKeySig = childPendingActions
    .map((child) => `${child.threadId}:${resolveChildActionItemId(child)}`)
    .join("\n");
  const activeOwnItemKeySig = ownMissingTargets.map((target) => target.key).join("\n");

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- prunes cached child items and fetch tracking once synchronized state proves those requests are gone
  useEffect(() => {
    if (!provesAbsence) return;
    const activeChildKeys = new Set(
      activeChildItemKeySig === "" ? [] : activeChildItemKeySig.split("\n"),
    );
    const activeOwnKeys = new Set(
      activeOwnItemKeySig === "" ? [] : activeOwnItemKeySig.split("\n"),
    );
    for (const key of attemptedKeysRef.current) {
      if (!activeChildKeys.has(key) && !activeOwnKeys.has(key)) {
        attemptedKeysRef.current.delete(key);
      }
    }
    setChildItemsByKey((prev) => {
      const kept = Object.entries(prev).filter(([key]) => activeChildKeys.has(key));
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
    setFetchStatusByKey((prev) => {
      const kept = Object.entries(prev).filter(
        ([key]) => activeChildKeys.has(key) || activeOwnKeys.has(key),
      );
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
  }, [activeChildItemKeySig, activeOwnItemKeySig, provesAbsence]);

  const cardOrder = trayCards.map(({ cardId }) => cardId).join("\n");
  const secretKeys = trayCards
    .filter(({ kind }) => kind === "secret")
    .map(({ refKey }) => refKey)
    .join("\n");

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- drops a typed secret from memory once its request is answered or withdrawn elsewhere
  useEffect(() => {
    if (!provesAbsence) return;
    const pending = new Set(secretKeys.split("\n"));
    setSecretDrafts((current) => {
      const kept = Object.entries(current).filter(([key]) => pending.has(key));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [provesAbsence, secretKeys]);

  const cardKeys = trayCards.map(({ refKey }) => refKey).join("\n");
  const failedKeys = submissions((state) =>
    Object.keys(state)
      .filter((key) => state[key]!.error !== null)
      .join("\n"),
  );
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- drops a failed decision's error from the shared store once its request is gone, including a failure that lands after the card left
  useEffect(() => {
    if (!provesAbsence || failedKeys === "") return;
    const listed = new Set(cardKeys.split("\n"));
    const { threadsById } = useCockpitStore.getState().shell;
    // Another root's cards are not listed here, so only this tray's own threads prove absence.
    pruneFailedSubmissions((key) => {
      if (listed.has(key)) return false;
      const [, ownerId] = JSON.parse(key) as [string, string, string];
      const owner = threadsById[ownerId];
      return (
        ownerId === threadId ||
        !isLiveShellThread(owner) ||
        findChildAttentionOwner(threadsById, owner) === threadId
      );
    });
  }, [provesAbsence, cardKeys, failedKeys, threadId]);

  const secretDraftProps = (card: TrayCardDescriptor) => ({
    draft: secretDrafts[card.refKey] ?? EMPTY_SECRET_DRAFT,
    onDraftChange: (update: (draft: SecretDraft) => SecretDraft) =>
      setSecretDrafts((current) => {
        const { [card.refKey]: previous = EMPTY_SECRET_DRAFT, ...rest } = current;
        const next = update(previous);
        return next === EMPTY_SECRET_DRAFT ? rest : { ...rest, [card.refKey]: next };
      }),
  });

  const totalActions = trayCards.length;
  const prevActionCountRef = useRef(0);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fires finite Overdrive WAAPI lock impulse when new approval/input requests arrive
  useEffect(() => {
    const prev = prevActionCountRef.current;
    prevActionCountRef.current = totalActions;
    if (totalActions > prev) {
      triggerHudImpulse(trayRef.current, "warn", "lock");
    }
  }, [totalActions]);
  const ownsFocus = useCockpitStore(
    (state) => state.activeThreadId === threadId || state.workspace.order.length === 1,
  );
  const effectiveFocusNonce = ownsFocus
    ? Math.max(focusNeedsYouTarget.nonce, focusNeedsYouNonce)
    : 0;
  const collapsed = collapsedState.collapsed && collapsedState.atFocusNonce === effectiveFocusNonce;

  const { requestId, childKey, pausedSubagentId, sourceAction } = focusNeedsYouTarget;
  const hasExplicitFocusTarget = Boolean(requestId || childKey || pausedSubagentId);

  const focusMatchedCard = hasExplicitFocusTarget
    ? trayCards.find((card) => {
        if (pausedSubagentId !== undefined)
          return card.pausedAgent?.subagentId === pausedSubagentId;
        return (
          (requestId === null || card.requestId === requestId) &&
          (childKey === null || card.childKeys.has(childKey)) &&
          (sourceAction === undefined ||
            (card.kind === sourceAction.kind &&
              (card.childThreadId ?? threadId) === sourceAction.threadId))
        );
      })
    : undefined;

  const focusProvenStale = useCockpitStore((state) => {
    if (
      !sourceAction ||
      !state.shell.synchronized ||
      effectiveFocusNonce <= consumedFocusNeedsYouNonce
    )
      return false;
    const sourceThread = state.shell.threadsById[sourceAction.threadId];
    const focusActionId = pausedSubagentId ?? requestId;
    return (
      !isLiveShellThread(sourceThread) ||
      parentAudienceIdsByThread.get(sourceAction.threadId)?.has(focusActionId!) ||
      (sourceThread.pendingOperatorActions
        ? !sourceThread.pendingOperatorActions.some(
            (action) => action.kind === sourceAction.kind && action.id === focusActionId,
          ) &&
          (sourceThread.pendingOperatorActionCount ?? 0) <=
            sourceThread.pendingOperatorActions.length
        : sourceThread.pendingRuntimeRequest?.id !== focusActionId &&
          (sourceThread.pendingOperatorActionCount ?? 0) === 0)
    );
  });

  const controlledCard =
    activeRequestKey == null
      ? undefined
      : trayCards.find((card) => card.refKey === activeRequestKey);
  const missingSelection = activeRequestKey != null && controlledCard === undefined;
  const preferredCardId =
    controlledCard?.cardId ??
    (effectiveFocusNonce > consumedFocusNeedsYouNonce && focusMatchedCard
      ? focusMatchedCard.cardId
      : stepperState.cardId);

  const resolvedIndex = preferredCardId
    ? trayCards.findIndex((card) => card.cardId === preferredCardId)
    : -1;
  const activeIndex =
    resolvedIndex >= 0
      ? resolvedIndex
      : preferredCardId
        ? adjacentCardIndex(stepperState.order.split("\n"), preferredCardId, trayCards)
        : 0;
  const activeCardId = missingSelection ? null : (trayCards[activeIndex]?.cardId ?? null);
  const showAll =
    stepperState.showAll &&
    (activeRequestKey === undefined || stepperState.showAllKey === activeRequestKey);

  // Pin the displayed cardId immediately during render so newly prepended root requests never swap Approve under the pointer.
  if (
    activeCardId !== null &&
    (stepperState.cardId !== activeCardId ||
      stepperState.atFocusNonce !== effectiveFocusNonce ||
      stepperState.order !== cardOrder)
  ) {
    setStepperState({
      ...stepperState,
      cardId: activeCardId,
      atFocusNonce: effectiveFocusNonce,
      order: cardOrder,
    });
  }
  // An approval burst can hold a card per seat: mount the selected card, or one page of cards,
  // and fetch details only for what is mounted. A new focus request opens the active card's page.
  const pageCount = Math.max(1, Math.ceil(trayCards.length / NEEDS_YOU_SHOW_ALL_PAGE));
  const showAllPage = Math.min(
    pageCount - 1,
    showAllPageState.atFocusNonce === effectiveFocusNonce
      ? showAllPageState.page
      : Math.floor(activeIndex / NEEDS_YOU_SHOW_ALL_PAGE),
  );
  const renderedCards = missingSelection
    ? []
    : showAll
      ? trayCards.slice(
          showAllPage * NEEDS_YOU_SHOW_ALL_PAGE,
          (showAllPage + 1) * NEEDS_YOU_SHOW_ALL_PAGE,
        )
      : trayCards.filter((card) => totalActions <= 1 || card.cardId === activeCardId);
  const renderedCardKey = renderedCards.map(({ cardId }) => cardId).join("\n");
  const visibleMissingTargets = useMemo(() => {
    const rendered = new Set(renderedCardKey.split("\n"));
    return missingTargets.filter((target) => rendered.has(target.cardId));
  }, [missingTargets, renderedCardKey]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- hydrates request details for the cards currently mounted
  useEffect(() => {
    for (const target of visibleMissingTargets) loadItem(target);
  }, [loadItem, visibleMissingTargets]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- consumes store focusNeedsYou nonce once, focusing matched card container safely without auto-focusing Approve
  useEffect(() => {
    if (effectiveFocusNonce <= consumedFocusNeedsYouNonce) return;
    if (focusProvenStale) {
      consumeFocusNeedsYou(effectiveFocusNonce);
      return;
    }
    if (totalActions === 0 || (hasExplicitFocusTarget && !focusMatchedCard)) return;

    const targetCardId = focusMatchedCard?.cardId ?? activeCardId;
    const cardElement = targetCardId ? cardElementsRef.current.get(targetCardId) : undefined;
    if (hasExplicitFocusTarget && !cardElement) return;
    const target = cardElement ?? trayRef.current;
    target?.scrollIntoView?.({ block: "nearest" });
    target?.focus();
    consumeFocusNeedsYou(effectiveFocusNonce);
  }, [
    activeCardId,
    consumeFocusNeedsYou,
    consumedFocusNeedsYouNonce,
    effectiveFocusNonce,
    focusMatchedCard,
    focusProvenStale,
    hasExplicitFocusTarget,
    totalActions,
  ]);

  const registerCardRef = (cardId: string) => (element: HTMLDivElement | null) => {
    if (element) {
      cardElementsRef.current.set(cardId, element);
    } else {
      cardElementsRef.current.delete(cardId);
    }
  };

  if (missingSelection)
    return (
      <p role="status" className="text-xs text-[var(--ink-secondary)]" data-request-unavailable="">
        {t(
          "The selected request is no longer available in this conversation. Check the queue for updates.",
        )}
      </p>
    );
  if (totalActions === 0) return null;

  const collapsedSummary = formatCollapsedSummary(trayCards, t);

  const selectCardAt = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(trayCards.length - 1, nextIndex));
    const nextCard = trayCards[clamped];
    if (!nextCard) return;
    setStepperState((prev) => ({
      ...prev,
      cardId: nextCard.cardId,
      atFocusNonce: effectiveFocusNonce,
    }));
    if (nextCard.cardId !== activeCardId) onActiveRequestChange?.(nextCard.refKey);
  };

  const trailFor = (
    sourceThreadId: string,
    kind: "approval" | "question" | "secret",
    requestId: string,
    createdAt: string | null,
  ): TrayStrikeTrail => ({ threadId: sourceThreadId, kind, requestId, createdAt });

  const renderCardContent = (card: TrayCardDescriptor) => {
    if (card.pausedAgent !== undefined) {
      return <PausedTaskCard threadId={threadId} agent={card.pausedAgent} />;
    }
    if (card.ownAction !== null) {
      const action = card.ownAction;
      if (action.kind === "approval") {
        const matchingRow = requestRows.find(
          (row) => row.item.type === "approval_request" && row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        const key = ownItemKey(itemId);
        const loadInfo = resolveLoadInfo(key, action.item !== null);
        return (
          <ApprovalCard
            rootThreadId={threadId}
            isCurrent={isApprovalCurrent && (() => isApprovalCurrent(card.refKey))}
            threadId={threadId}
            request={action.runtimeRequest}
            item={action.item}
            trail={trailFor(
              threadId,
              "approval",
              action.requestId,
              action.runtimeRequest.createdAt,
            )}
            itemLoadState={loadInfo.state}
            itemLoadError={loadInfo.error}
            onRetryLoad={() => handleRetryLoad(threadId, itemId, false)}
          />
        );
      }
      if (action.kind === "question") {
        const matchingRow = requestRows.find(
          (row) =>
            row.item.type === "user_input_request" && row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        const key = ownItemKey(itemId);
        const loadInfo = resolveLoadInfo(key, action.item !== null);
        return (
          <QuestionCard
            key={action.requestId}
            rootThreadId={threadId}
            threadId={threadId}
            request={action.runtimeRequest}
            item={action.item}
            trail={trailFor(
              threadId,
              "question",
              action.requestId,
              action.runtimeRequest.createdAt,
            )}
            itemLoadState={loadInfo.state}
            itemLoadError={loadInfo.error}
            onRetryLoad={() => handleRetryLoad(threadId, itemId, false)}
          />
        );
      }
      return (
        <SecretRequestCard
          rootThreadId={threadId}
          threadId={threadId}
          turnItemId={action.turnItemId}
          {...secretDraftProps(card)}
          item={action.item}
          trail={trailFor(
            threadId,
            "secret",
            action.turnItemId,
            action.item.startedAt ?? action.item.updatedAt,
          )}
        />
      );
    }

    const child = card.childAction!;
    const itemId = resolveChildActionItemId(child);
    const key = `${child.threadId}:${itemId}`;
    const fetchedItem = childItemsByKey[key] ?? null;
    const childTrail = trailFor(child.threadId, child.kind, child.id, child.createdAt);

    if (child.kind === "secret") {
      const secretItem = fetchedItem?.type === "secret_request" ? fetchedItem : null;
      const loadInfo = resolveLoadInfo(key, secretItem !== null);
      return (
        <SecretRequestCard
          rootThreadId={threadId}
          threadId={child.threadId}
          turnItemId={itemId}
          {...secretDraftProps(card)}
          item={secretItem}
          provenance={card.provenance}
          trail={childTrail}
          fallbackSummary={child.summary}
          itemLoadState={loadInfo.state}
          itemLoadError={loadInfo.error}
          onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
        />
      );
    }

    const cardRequest = toChildCardRuntimeRequest(child, fetchedItem);

    if (child.kind === "question") {
      const questionItem = fetchedItem?.type === "user_input_request" ? fetchedItem : null;
      const loadInfo = resolveLoadInfo(key, questionItem !== null);
      return (
        <QuestionCard
          key={card.cardId}
          rootThreadId={threadId}
          threadId={child.threadId}
          request={cardRequest}
          item={questionItem}
          provenance={card.provenance}
          trail={childTrail}
          fallbackSummary={child.summary}
          itemLoadState={loadInfo.state}
          itemLoadError={loadInfo.error}
          onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
        />
      );
    }

    const approvalItem = fetchedItem?.type === "approval_request" ? fetchedItem : null;
    const loadInfo = resolveLoadInfo(key, approvalItem !== null);
    return (
      <ApprovalCard
        rootThreadId={threadId}
        isCurrent={isApprovalCurrent && (() => isApprovalCurrent(card.refKey))}
        threadId={child.threadId}
        request={cardRequest}
        item={approvalItem}
        provenance={card.provenance}
        trail={childTrail}
        fallbackSummary={child.summary}
        itemLoadState={loadInfo.state}
        itemLoadError={loadInfo.error}
        onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
      />
    );
  };

  return (
    <section
      ref={trayRef}
      tabIndex={-1}
      data-attention-tray=""
      aria-label={t("Needs You action tray")}
      className="flex min-h-0 shrink flex-col bg-[var(--surface-canvas)] px-4 pb-2 focus:outline-none"
    >
      <div className="mx-auto flex min-h-0 w-full max-w-[var(--stream-measure)] flex-col gap-2">
        <div
          className={
            collapsed
              ? "hud-chamfer-sm flex shrink-0 items-center justify-between gap-2 border border-[var(--hairline-strong)] border-l-2 border-l-[var(--status-needs-you)] bg-[var(--surface-panel)] px-3 py-1.5 shadow-[var(--edge-light)]"
              : "flex shrink-0 flex-wrap items-center justify-between gap-2 px-0.5"
          }
        >
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
              aria-hidden="true"
            />
            <span className="shrink-0 font-semibold text-[var(--status-needs-you)]">
              {t("Needs You")}
            </span>
            <span className="tabular-nums shrink-0 rounded-full bg-[var(--status-needs-you-surface)] px-2 py-0.5 font-mono text-2xs font-medium text-[var(--status-needs-you)]">
              {totalActions}
            </span>
            {collapsed ? (
              <span className="min-w-0 truncate text-xs text-[var(--ink-secondary)]">
                · {collapsedSummary}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {!collapsed && totalActions > 1 ? (
              <>
                {!showAll ? (
                  <div
                    className="flex items-center gap-0.5"
                    role="group"
                    aria-label={t("Pending action stepper")}
                  >
                    <button
                      type="button"
                      disabled={activeIndex === 0}
                      onClick={() => selectCardAt(activeIndex - 1)}
                      aria-label={t("Previous pending action")}
                      className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="tabular-nums px-1 font-mono text-2xs text-[var(--ink-secondary)]">
                      {t("{index} of {total}", { index: activeIndex + 1, total: totalActions })}
                    </span>
                    <button
                      type="button"
                      disabled={activeIndex >= totalActions - 1}
                      onClick={() => selectCardAt(activeIndex + 1)}
                      aria-label={t("Next pending action")}
                      className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                    >
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
                <button
                  type="button"
                  aria-pressed={showAll}
                  onClick={() => {
                    setShowAllPageState({
                      page: Math.floor(activeIndex / NEEDS_YOU_SHOW_ALL_PAGE),
                      atFocusNonce: effectiveFocusNonce,
                    });
                    setStepperState((prev) => ({
                      ...prev,
                      showAll: !showAll,
                      showAllKey: activeRequestKey ?? null,
                      atFocusNonce: effectiveFocusNonce,
                    }));
                  }}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  {showAll ? t("Single") : t("Show all")}
                </button>
              </>
            ) : null}

            <button
              type="button"
              data-tray-collapse="true"
              onClick={() =>
                setCollapsedState({
                  collapsed: !collapsed,
                  atFocusNonce: effectiveFocusNonce,
                })
              }
              aria-expanded={!collapsed}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 py-0.5 text-2xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {collapsed ? (
                <>
                  {t("Expand")}
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                </>
              ) : (
                <>
                  {t("Collapse")}
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </>
              )}
            </button>
          </div>
        </div>

        {!collapsed && totalActions > 1 && !showAll ? (
          <div
            className="flex shrink-0 items-center gap-1 overflow-x-auto overflow-y-hidden pb-0.5"
            role="tablist"
            aria-label={t("Pending actions")}
          >
            {trayCards.map((card, index) => {
              const isSelected = card.cardId === activeCardId;
              const activeChipTone =
                card.kind === "question"
                  ? "border-[var(--status-input)]/60 bg-[var(--status-input-surface)] text-[var(--ink-primary)]"
                  : "border-[var(--status-needs-you)]/60 bg-[var(--status-needs-you-surface)] text-[var(--ink-primary)]";
              return (
                <button
                  key={card.cardId}
                  ref={(node) => {
                    if (node) {
                      stepperTabRefs.current.set(card.cardId, node);
                    } else {
                      stepperTabRefs.current.delete(card.cardId);
                    }
                  }}
                  type="button"
                  id={`${trayId}-tab-${index}`}
                  role="tab"
                  tabIndex={isSelected ? 0 : -1}
                  aria-selected={isSelected}
                  aria-controls={`${trayId}-panel`}
                  onClick={() => selectCardAt(index)}
                  onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
                    let nextIndex: number | null = null;
                    if (event.key === "ArrowRight") {
                      nextIndex = (index + 1) % trayCards.length;
                    } else if (event.key === "ArrowLeft") {
                      nextIndex = (index - 1 + trayCards.length) % trayCards.length;
                    } else if (event.key === "Home") {
                      nextIndex = 0;
                    } else if (event.key === "End") {
                      nextIndex = trayCards.length - 1;
                    }
                    if (nextIndex === null) return;
                    const targetCard = trayCards[nextIndex];
                    if (!targetCard) return;
                    event.preventDefault();
                    selectCardAt(nextIndex);
                    stepperTabRefs.current.get(targetCard.cardId)?.focus();
                  }}
                  className={`max-w-[180px] shrink-0 cursor-pointer truncate rounded-[var(--radius-chip)] border px-2 py-0.5 text-2xs transition-colors ${
                    isSelected
                      ? `${activeChipTone} font-medium`
                      : "border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] text-[var(--ink-secondary)] hover:border-[var(--hairline-strong)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {card.chipLabel}
                </button>
              );
            })}
          </div>
        ) : null}

        {!collapsed ? (
          <div
            data-tray-cards=""
            id={!showAll && totalActions > 1 ? `${trayId}-panel` : undefined}
            role={!showAll && totalActions > 1 ? "tabpanel" : undefined}
            aria-labelledby={
              !showAll && totalActions > 1
                ? `${trayId}-tab-${Math.max(
                    0,
                    trayCards.findIndex((card) => card.cardId === activeCardId),
                  )}`
                : undefined
            }
            className={
              showAll
                ? "max-h-[clamp(224px,52vh,580px)] min-h-0 space-y-2 overflow-x-hidden overflow-y-auto pr-0.5 [@media(max-height:640px)]:min-h-[120px]"
                : "max-h-[clamp(224px,52vh,580px)] min-h-0 overflow-x-hidden overflow-y-auto pr-0.5 [@media(max-height:640px)]:min-h-[120px]"
            }
          >
            {renderedCards.map((card) => {
              const isHidden = !showAll && totalActions > 1 && card.cardId !== activeCardId;
              return (
                <div
                  key={card.renderKey}
                  ref={registerCardRef(card.cardId)}
                  tabIndex={-1}
                  hidden={isHidden}
                  data-needs-you-card="true"
                  data-action-kind={card.kind}
                  data-request-id={card.requestId}
                  data-card-key={card.refKey}
                  data-child-thread-id={card.childThreadId ?? undefined}
                  className={isHidden ? "hidden" : CARD_FOCUS_RING_CLASS}
                >
                  {renderCardContent(card)}
                </div>
              );
            })}
            {showAll && pageCount > 1 ? (
              <div
                role="group"
                aria-label={t("Pending action pages")}
                className="flex items-center justify-between gap-2 px-1 py-1 text-2xs text-[var(--ink-secondary)]"
              >
                {[
                  { label: "Previous page", page: showAllPage - 1 },
                  { label: "Next page", page: showAllPage + 1 },
                ].map(({ label, page }) => (
                  <button
                    key={label}
                    type="button"
                    disabled={page < 0 || page >= pageCount}
                    onClick={() => setShowAllPageState({ page, atFocusNonce: effectiveFocusNonce })}
                    className="cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 font-medium hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                  >
                    {t(label)}
                  </button>
                ))}
                <span className="tabular-nums order-first font-mono">
                  {t("Page {page} of {count}", { page: showAllPage + 1, count: pageCount })}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

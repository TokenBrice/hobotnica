import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireChatAttachment,
  WireSendableChatAttachment,
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2PendingRuntimeRequestSummary,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2UserInputRequestTurnItem,
  WireProviderApprovalDecision,
  WireProviderApprovalOption,
  WireProviderRequestKind,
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
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import "../styles/cyber-hud.css";
import "../styles/hud-rail.css";
import { useT, type Translator } from "../i18n/index.ts";
import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore, type InspectedChildTarget } from "../state/cockpitStore.ts";
import { selectThreadFleet, type FleetAgentEntry } from "../state/fleetReducer.ts";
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
import {
  deriveTrayProvenance,
  trayCardKey,
  type TrayProvenance,
} from "../state/triageBlastRadius.ts";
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

type TrayCardKind = "approval" | "question" | "secret" | "paused";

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

const APPROVAL_KIND_LABEL: Readonly<Record<WireProviderRequestKind, string>> = {
  command: "COMMAND",
  "file-change": "FILE CHANGE",
  "file-read": "FILE READ",
  "mcp-elicitation": "MCP INPUT",
  permission: "PERMISSION",
};

function toStrikeApprovalKind(kind: string): WireProviderRequestKind {
  return Object.hasOwn(APPROVAL_KIND_LABEL, kind)
    ? (kind as WireProviderRequestKind)
    : "permission";
}

/** Where a strike card's request came from and when it started waiting. */
interface TrayStrikeTrail {
  readonly provenance: TrayProvenance;
  readonly waitingSinceMs: number | null;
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
  if (!trail) return null;
  return (
    <p className="hud-strike-prov" data-strike-provenance="">
      <span>{trail.provenance.project}</span>
      <span>{trail.provenance.seat}</span>
      <span className="hud-strike-prov-checkout">{trail.provenance.checkout}</span>
      {trail.waitingSinceMs === null ? null : (
        <span>
          {"⧗ "}
          <ElapsedTimer startedAtMs={trail.waitingSinceMs} completedAtMs={null} format="compact" />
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
const approvalFeedbackKey = (threadId: string, requestId: string) => `${threadId}\n${requestId}`;
function saveApprovalFeedback(key: string, value: string): void {
  approvalFeedbackDrafts.delete(key);
  if (value.length === 0) return;
  approvalFeedbackDrafts.set(key, value);
  const oldest = approvalFeedbackDrafts.keys().next();
  if (approvalFeedbackDrafts.size > APPROVAL_FEEDBACK_DRAFT_LIMIT && oldest.done !== true) {
    approvalFeedbackDrafts.delete(oldest.value);
  }
}
const CARD_FOCUS_RING_CLASS =
  "rounded-[var(--radius-card)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring-focus)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--surface-canvas)]";

function deriveRuntimeRequestTurnItemId(requestId: string): string {
  return `turn-item:runtime-request:${encodeURIComponent(requestId)}`;
}

function resolveChildActionItemId(child: ChildPendingOperatorAction): string {
  if (child.kind === "secret") return child.id;
  const fromChild = (child as { readonly itemId?: string | null }).itemId;
  if (typeof fromChild === "string" && fromChild.length > 0) return fromChild;
  const fromRequest = (child.request as { readonly itemId?: string | null } | null)?.itemId;
  if (typeof fromRequest === "string" && fromRequest.length > 0) return fromRequest;
  return deriveRuntimeRequestTurnItemId(child.id);
}

function toCardRuntimeRequest(
  summary: WireOrchestrationV2PendingRuntimeRequestSummary | WireOrchestrationV2RuntimeRequest,
  fetchedItem: WireOrchestrationV2TurnItem | null,
): WireOrchestrationV2RuntimeRequest {
  if ("responseCapability" in summary) {
    return summary;
  }
  const responseCapability: WireOrchestrationV2RuntimeRequest["responseCapability"] =
    fetchedItem?.type === "user_input_request" && fetchedItem.responseMode === "message"
      ? { type: "message" }
      : { type: "live", providerSessionId: "" };
  return {
    id: summary.id,
    nodeId: fetchedItem?.nodeId ?? "",
    providerTurnId: fetchedItem?.providerTurnId ?? null,
    nativeRequestRef: fetchedItem?.nativeItemRef ?? null,
    kind: summary.kind,
    status: "pending",
    responseCapability,
    createdAt: summary.createdAt,
    resolvedAt: null,
  };
}

function toChildCardRuntimeRequest(
  child: ChildPendingOperatorAction,
  fetchedItem: WireOrchestrationV2TurnItem | null,
): WireOrchestrationV2RuntimeRequest {
  if (child.request !== null) {
    return toCardRuntimeRequest(child.request, fetchedItem);
  }
  const kind: WireOrchestrationV2RuntimeRequest["kind"] =
    child.kind === "question"
      ? "user_input"
      : fetchedItem?.type === "approval_request"
        ? fetchedItem.requestKind
        : "permission";
  const responseCapability: WireOrchestrationV2RuntimeRequest["responseCapability"] =
    fetchedItem?.type === "user_input_request" && fetchedItem.responseMode === "message"
      ? { type: "message" }
      : { type: "live", providerSessionId: "" };
  return {
    id: child.id,
    nodeId: fetchedItem?.nodeId ?? "",
    providerTurnId: fetchedItem?.providerTurnId ?? null,
    nativeRequestRef: fetchedItem?.nativeItemRef ?? null,
    kind,
    status: "pending",
    responseCapability,
    createdAt: child.createdAt,
    resolvedAt: null,
  };
}

function formatKindLabel(kind: TrayCardKind): string {
  switch (kind) {
    case "paused":
      return "Paused";
    case "approval":
      return "Approval";
    case "question":
      return "Question";
    case "secret":
      return "Secret";
  }
}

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
  const feedbackKey = approvalFeedbackKey(threadId, request.id);
  const [feedback, setFeedback] = useState(() => approvalFeedbackDrafts.get(feedbackKey) ?? "");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const respond = async (decision: WireProviderApprovalDecision) => {
    if (busy) return;
    if (isCurrent && !isCurrent()) {
      setErrorText(
        t("That request is no longer pending or changed. Review the queue before deciding."),
      );
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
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
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const options: ReadonlyArray<WireProviderApprovalOption> =
    item === null
      ? [{ decision: "decline", label: t("Deny") }]
      : (item.options ?? [
          { decision: "accept", label: t("Approve") },
          { decision: "acceptForSession", label: t("Approve Session") },
          { decision: "decline", label: t("Deny") },
        ]);
  const warnedOptions = options.filter(
    (option) => typeof option.warning === "string" && option.warning.trim().length > 0,
  );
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
        meta={<span data-request-kind="">{item?.requestKind ?? request.kind}</span>}
      />
      {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
      <StrikeTrail trail={trail} />

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]">
          <ShieldAlert
            className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
            aria-hidden="true"
          />
          <span className="truncate">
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

      {item?.prompt ? (
        <pre className="max-h-28 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-control)] bg-[var(--surface-canvas)] px-3 py-2 font-mono text-xs text-[var(--ink-primary)]">
          {item.prompt}
        </pre>
      ) : null}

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
          {options.map((option) => {
            const isDecline = option.decision === "decline" || option.decision === "cancel";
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
                disabled={busy}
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
        </div>
      </div>
    </div>
  );
}

function TrayResponseFooter({
  error,
  busy,
  onRetry,
  onDismiss,
  dismissLabel = "Dismiss",
  children,
}: {
  readonly error: string | null;
  readonly busy: boolean;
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
          disabled={busy}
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
  const questions = item?.questions ?? [];
  const [questionIndex, setQuestionIndex] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
    if (busy || hasUnfinishedUploads) return;
    const missing = validateQuestionDrafts(questions, drafts, attachmentAnswerIds);
    if (missing.length > 0) {
      const firstMissingIndex = questions.findIndex((q) => q.id === missing[0]);
      if (firstMissingIndex !== -1) setQuestionIndex(firstMissingIndex);
      setValidationError(t("Please answer all required questions before submitting."));
      return;
    }
    setBusy(true);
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
    try {
      await dispatchCommand({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId: request.id,
        answers,
        ...attachmentPayload,
      });
      clearQuestionDraft(draftKey);
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    if (busy) return;
    setBusy(true);
    setValidationError(null);
    try {
      await dispatchCommand({
        type: "thread.user-input.dismiss",
        commandId: newClientId("cmd"),
        threadId,
        requestId: request.id,
      });
      clearQuestionDraft(draftKey);
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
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
          error={validationError}
          busy={busy}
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
    <form onSubmit={(event) => void handleSubmit(event)} {...strikeCardProps("question")}>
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
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229 &&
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
              addFiles(event.dataTransfer.files);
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
        error={validationError}
        busy={busy}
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
            disabled={busy || hasUnfinishedUploads}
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
  threadId,
  turnItemId,
  item,
  provenance,
  trail,
  fallbackSummary,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly threadId: string;
  readonly turnItemId: string;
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

  // Kept strictly in ephemeral React state; never written to localStorage or logged.
  const [singleValue, setSingleValue] = useState("");
  const [fieldValues, setFieldValues] = useState<Readonly<Record<string, string>>>({});
  const [showSingle, setShowSingle] = useState(false);
  const [revealedFields, setRevealedFields] = useState<Readonly<Record<string, boolean>>>({});
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const answer =
    item === null ? null : buildSecretRequestAnswerPayload(item, singleValue, fieldValues);

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || item === null) return;
    if (answer === null) {
      setErrorText(t("Please complete all required fields."));
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await answerSecretRequest({
        threadId,
        turnItemId: item.id,
        answer,
      });
      setSingleValue("");
      setFieldValues({});
      setShowSingle(false);
      setRevealedFields({});
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const handleDecline = async () => {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await answerSecretRequest({
        threadId,
        turnItemId: item?.id ?? turnItemId,
        answer: { type: "decline" },
      });
      setSingleValue("");
      setFieldValues({});
      setShowSingle(false);
      setRevealedFields({});
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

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
        {item.url ? (
          <button
            type="button"
            onClick={() => void openExternal(item.url!).catch(() => undefined)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            {t("Open setup")}
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </button>
        ) : null}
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
                      setFieldValues((prev) => ({ ...prev, [field.name]: value }));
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
            onChange={(event) => setSingleValue(event.target.value)}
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
        onDismiss={() => void handleDecline()}
        dismissLabel="Decline"
      >
        <button
          type="submit"
          disabled={busy || answer === null}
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

export function NeedsYouTray({
  threadId,
  activeRequestKey,
  isApprovalCurrent,
  onActiveRequestChange,
}: NeedsYouTrayProps) {
  const t = useT("approvals");
  const projection = useCockpitStore((state) => rootSession(state, threadId).projection);
  const shell = useCockpitStore((state) => state.shell);
  const providers = useCockpitStore((state) => state.providers);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const subagentSummaries = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
  );
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const fleetAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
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
  }>({ cardId: null, atFocusNonce: 0, showAll: false });
  const [showAllPageState, setShowAllPageState] = useState({ page: 0, atFocusNonce: 0 });
  const [childItemsByKey, setChildItemsByKey] = useState<
    Readonly<Record<string, WireOrchestrationV2TurnItem | null>>
  >({});
  const [fetchStatusByKey, setFetchStatusByKey] = useState<
    Readonly<Record<string, ItemFetchRecord>>
  >({});
  const attemptedKeysRef = useRef<Set<string>>(new Set());
  const inFlightKeysRef = useRef<Map<string, symbol>>(new Map());
  const mountedRef = useRef(false);
  const trayRef = useRef<HTMLElement | null>(null);
  const cardElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const stepperTabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const actions: ReadonlyArray<ThreadPendingOperatorAction> = useMemo(
    () => selectPendingOperatorActions(projection),
    [projection],
  );

  const parentAudienceIdsByThread = useMemo(() => {
    const ids = new Map<string, Set<string>>();
    for (const entry of Object.values(subagentTelemetryByKey)) {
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
  }, [subagentTelemetryByKey]);

  const childPendingActions = useMemo(
    () =>
      selectChildPendingOperatorActionsForRoot(shell, threadId).filter(
        (child) =>
          child.threadId !== threadId &&
          !parentAudienceIdsByThread.get(child.threadId)?.has(child.id),
      ),
    [parentAudienceIdsByThread, shell, threadId],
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
    for (const sub of projection?.subagents ?? []) {
      if (sub.childThreadId) {
        addAlias(sub.childThreadId, sub.id);
      }
    }
    for (const summary of subagentSummaries) {
      if (summary.childThreadId) {
        addAlias(summary.childThreadId, summary.subagentId);
      }
    }
    for (const entry of Object.values(subagentTelemetryByKey)) {
      if (entry.childThreadId) {
        addAlias(entry.childThreadId, entry.subagentId);
        addAlias(entry.childThreadId, entry.key);
      }
    }
    return map;
  }, [childPendingActions, projection?.subagents, subagentSummaries, subagentTelemetryByKey]);

  const childProvenanceByThreadId = useMemo(() => {
    const providerDriverByInstanceId = new Map<string, string>();
    for (const provider of providers) {
      providerDriverByInstanceId.set(provider.instanceId, provider.driver);
    }

    const telemetryByChildThreadId = new Map<string, (typeof subagentTelemetryByKey)[string]>();
    for (const entry of Object.values(subagentTelemetryByKey)) {
      if (entry.childThreadId) {
        telemetryByChildThreadId.set(entry.childThreadId, entry);
      }
    }

    const subagentByChildThreadId = new Map<
      string,
      NonNullable<typeof projection>["subagents"][number]
    >();
    for (const sub of projection?.subagents ?? []) {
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
      const childShell = shell.threadsById[child.threadId];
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
    projection?.subagents,
    providers,
    shell,
    subagentSummaries,
    subagentTelemetryByKey,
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
        chipLabel: `${t(formatKindLabel(action.kind))} · ${t("Root")}`,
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
        chipLabel: `${t(formatKindLabel(child.kind))} · ${child.title}`,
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

  const ownMissingTargets: ReadonlyArray<MissingItemTarget> = useMemo(
    () =>
      actions.flatMap((action) => {
        if (action.kind === "secret" || action.item !== null) return [];
        const matchingRow = projection?.visibleTurnItems.find(
          (row) =>
            (row.item.type === "approval_request" || row.item.type === "user_input_request") &&
            row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        return [
          {
            cardId: action.id,
            key: `${threadId}:${itemId}`,
            targetThreadId: threadId,
            itemId,
            isChild: false,
          },
        ];
      }),
    [actions, projection, threadId],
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

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- tracks whether pending item requests can still publish into the tray
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
        return mountedRef.current;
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
    const key = `${targetThreadId}:${itemId}`;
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
    if (record?.status === "missing" || record?.status === "error") {
      return { state: "unavailable", error: record.error ?? null };
    }
    return { state: "loading", error: null };
  };

  const totalActions = trayCards.length;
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

  const sourceThread = sourceAction && shell.threadsById[sourceAction.threadId];
  const focusActionId = pausedSubagentId ?? requestId;
  const focusProvenStale =
    sourceAction !== undefined &&
    shell.synchronized &&
    (!isLiveShellThread(sourceThread) ||
      parentAudienceIdsByThread.get(sourceAction.threadId)?.has(focusActionId!) ||
      (sourceThread.pendingOperatorActions
        ? !sourceThread.pendingOperatorActions.some(
            (action) => action.kind === sourceAction.kind && action.id === focusActionId,
          ) &&
          (sourceThread.pendingOperatorActionCount ?? 0) <=
            sourceThread.pendingOperatorActions.length
        : sourceThread.pendingRuntimeRequest?.id !== focusActionId &&
          (sourceThread.pendingOperatorActionCount ?? 0) === 0));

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
  const activeIndex = resolvedIndex >= 0 ? resolvedIndex : 0;
  const activeCardId = missingSelection ? null : (trayCards[activeIndex]?.cardId ?? null);
  const showAll =
    stepperState.showAll &&
    (activeRequestKey === undefined || stepperState.showAllKey === activeRequestKey);

  // Pin the displayed cardId immediately during render so newly prepended root requests never swap Approve under the pointer.
  if (
    activeCardId !== null &&
    (stepperState.cardId !== activeCardId || stepperState.atFocusNonce !== effectiveFocusNonce)
  ) {
    setStepperState({
      ...stepperState,
      cardId: activeCardId,
      atFocusNonce: effectiveFocusNonce,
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
  ): TrayStrikeTrail | null => {
    const provenance = deriveTrayProvenance(
      shell,
      sourceThreadId,
      kind,
      requestId,
      createdAt ?? "",
      t,
    );
    if (provenance === null) return null;
    const waitingSinceMs = createdAt === null ? Number.NaN : Date.parse(createdAt);
    return { provenance, waitingSinceMs: Number.isFinite(waitingSinceMs) ? waitingSinceMs : null };
  };

  const renderCardContent = (card: TrayCardDescriptor) => {
    if (card.pausedAgent !== undefined) {
      return <PausedTaskCard threadId={threadId} agent={card.pausedAgent} />;
    }
    if (card.ownAction !== null) {
      const action = card.ownAction;
      if (action.kind === "approval") {
        const matchingRow = projection?.visibleTurnItems.find(
          (row) => row.item.type === "approval_request" && row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        const key = `${threadId}:${itemId}`;
        const loadInfo = resolveLoadInfo(key, action.item !== null);
        return (
          <ApprovalCard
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
        const matchingRow = projection?.visibleTurnItems.find(
          (row) =>
            row.item.type === "user_input_request" && row.item.requestId === action.requestId,
        );
        const itemId =
          matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
        const key = `${threadId}:${itemId}`;
        const loadInfo = resolveLoadInfo(key, action.item !== null);
        return (
          <QuestionCard
            key={action.requestId}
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
          threadId={threadId}
          turnItemId={action.turnItemId}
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
          threadId={child.threadId}
          turnItemId={itemId}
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
              ? "flex shrink-0 items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--hairline-strong)] border-l-2 border-l-[var(--status-needs-you)] bg-[var(--surface-panel)] px-3 py-2 shadow-[var(--edge-light)]"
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
                  role="tab"
                  tabIndex={isSelected ? 0 : -1}
                  aria-selected={isSelected}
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

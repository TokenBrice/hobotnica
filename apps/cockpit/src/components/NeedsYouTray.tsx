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
  WireSecretReference,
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
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore, type InspectedChildTarget } from "../state/cockpitStore.ts";
import { selectThreadFleet, type FleetAgentEntry } from "../state/fleetReducer.ts";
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
import {
  selectPendingOperatorActions,
  type ThreadPendingOperatorAction,
} from "../state/threadSync.ts";
import { PausedTaskContinue } from "./PausedTaskContinue.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

export interface NeedsYouTrayProps {
  readonly threadId: string;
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

const CARD_SHELL_NEEDS_YOU =
  "overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-strong)] border-l-2 border-l-[var(--status-needs-you)] bg-[var(--surface-panel)] px-3.5 py-3 shadow-[var(--edge-light)]";

const CARD_SHELL_INPUT =
  "overflow-hidden rounded-[var(--radius-card)] border border-[var(--hairline-strong)] border-l-2 border-l-[var(--status-input)] bg-[var(--surface-panel)] px-3.5 py-3 shadow-[var(--edge-light)]";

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

function formatCollapsedSummary(cards: ReadonlyArray<TrayCardDescriptor>): string {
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
  if (approvals > 0) parts.push(`${approvals} ${approvals === 1 ? "approval" : "approvals"}`);
  if (questions > 0) parts.push(`${questions} ${questions === 1 ? "question" : "questions"}`);
  if (secrets > 0) parts.push(`${secrets} ${secrets === 1 ? "secret" : "secrets"}`);
  if (paused > 0) parts.push(`${paused} paused`);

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
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);

  return (
    <div className="-mx-3.5 -mt-3 mb-2.5 flex items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-subtle)] px-3.5 py-1.5">
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        <ProviderIcon provider={provenance.provider} size={13} colored />
        <span className="truncate">
          <span className="text-2xs text-[var(--ink-muted)]">Subagent · </span>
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
        Inspect ↗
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
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  return (
    <div className={CARD_SHELL_NEEDS_YOU} data-paused-task={agent.subagentId}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 text-xs">
          <div className="truncate font-medium text-[var(--ink-primary)]">{agent.title}</div>
          <div className="text-2xs text-[var(--status-needs-you)]">Turn limit reached</div>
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
          Inspect ↗
        </button>
      </div>
      {agent.pause.partialSummary ? (
        <p className="mt-1.5 line-clamp-2 text-xs text-[var(--ink-secondary)]">
          {agent.pause.partialSummary}
        </p>
      ) : null}
      <div className="mt-2">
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
  threadId,
  request,
  item,
  provenance,
  fallbackSummary,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly threadId: string;
  readonly request: WireOrchestrationV2RuntimeRequest;
  readonly item: WireOrchestrationV2ApprovalRequestTurnItem | null;
  readonly provenance?: ChildSubagentProvenance | null | undefined;
  readonly fallbackSummary?: string | null | undefined;
  readonly itemLoadState?: ItemLoadState;
  readonly itemLoadError?: string | null | undefined;
  readonly onRetryLoad?: (() => void) | undefined;
}) {
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const feedbackKey = approvalFeedbackKey(threadId, request.id);
  const [feedback, setFeedback] = useState(() => approvalFeedbackDrafts.get(feedbackKey) ?? "");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const respond = async (decision: WireProviderApprovalDecision) => {
    if (busy) return;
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
      ? [{ decision: "decline", label: "Deny" }]
      : (item.options ?? [
          { decision: "accept", label: "Approve" },
          { decision: "acceptForSession", label: "Approve Session" },
          { decision: "decline", label: "Deny" },
        ]);
  const warnedOptions = options.filter(
    (option) => typeof option.warning === "string" && option.warning.trim().length > 0,
  );
  const fullAccessBadgeLabel =
    item?.fullAccessOverride === "ask_rule"
      ? "Ask rule triggered"
      : item?.fullAccessOverride === "provider_check"
        ? "Safety check required"
        : null;

  return (
    <div className={`space-y-2.5 ${CARD_SHELL_NEEDS_YOU}`}>
      {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}

      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]">
          <ShieldAlert
            className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
            aria-hidden="true"
          />
          <span className="truncate">
            {item?.title || fallbackSummary || `Approval required (${request.kind})`}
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
        <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-2 py-0.5 font-mono text-2xs text-[var(--ink-muted)]">
          {item?.requestKind ?? request.kind}
        </span>
      </div>

      {item === null && itemLoadState === "loading" ? (
        <p className="border-t border-[var(--hairline-subtle)] pt-2 font-mono text-2xs text-[var(--ink-muted)]">
          Loading approval details...
        </p>
      ) : null}

      {item === null && itemLoadState === "unavailable" ? (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-2 text-2xs text-[var(--ink-secondary)]">
          <span className="min-w-0 break-words">
            Request details unavailable{itemLoadError ? `: ${itemLoadError}` : "."}
          </span>
          {onRetryLoad ? (
            <button
              type="button"
              onClick={onRetryLoad}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              Retry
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
            <span className="font-medium text-[var(--ink-primary)]">Push hooks</span>
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-primary)]">
              {item.pushHooks.branch}
            </span>
            {item.pushHooks.files.length > 0 ? (
              <span className="text-[var(--ink-muted)]">
                {item.pushHooks.files.length} {item.pushHooks.files.length === 1 ? "file" : "files"}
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
          placeholder="Optional decline reason..."
          aria-label="Approval feedback"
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

        <div className="flex flex-wrap items-center gap-1.5">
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

            const buttonClass = isPrimary
              ? "bg-[var(--status-success)] text-[var(--status-success-foreground)] shadow-[var(--shadow-cta)] hover:opacity-90"
              : isDecline
                ? "border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] text-[var(--status-failed)] hover:bg-[var(--status-failed)]/20"
                : isEscalating && hasWarning
                  ? "border border-[var(--status-needs-you)]/40 bg-[var(--status-needs-you-surface)]/60 text-[var(--ink-primary)] hover:border-[var(--status-needs-you)]/70"
                  : "border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]";

            return (
              <button
                key={option.decision}
                type="button"
                disabled={busy}
                aria-describedby={warningId}
                onClick={() => void respond(option.decision)}
                className={`cursor-pointer rounded-[var(--radius-control)] px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${buttonClass}`}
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

function QuestionCard({
  threadId,
  request,
  item,
  provenance,
  fallbackSummary,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly threadId: string;
  readonly request: WireOrchestrationV2RuntimeRequest;
  readonly item: WireOrchestrationV2UserInputRequestTurnItem | null;
  readonly provenance?: ChildSubagentProvenance | null | undefined;
  readonly fallbackSummary?: string | null | undefined;
  readonly itemLoadState?: ItemLoadState;
  readonly itemLoadError?: string | null | undefined;
  readonly onRetryLoad?: (() => void) | undefined;
}) {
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
        throw new Error("Unsupported attachment.");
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
      setValidationError("Please answer all required questions before submitting.");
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
      <div className={`space-y-2.5 text-xs ${CARD_SHELL_INPUT}`}>
        {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
        <p className="text-[var(--ink-secondary)]">
          {isUnavailable
            ? `Request details unavailable${itemLoadError ? `: ${itemLoadError}` : "."}`
            : fallbackSummary || "Loading question details..."}
        </p>
        {validationError ? (
          <p role="alert" className="text-2xs text-[var(--status-failed)]">
            {validationError}
          </p>
        ) : null}
        <div className="flex items-center gap-1.5 border-t border-[var(--hairline-subtle)] pt-2">
          {isUnavailable && onRetryLoad ? (
            <button
              type="button"
              disabled={busy}
              onClick={onRetryLoad}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)] disabled:opacity-50"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              Retry
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleDismiss()}
            className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
          >
            Dismiss
          </button>
        </div>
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
      className={`space-y-2.5 ${CARD_SHELL_INPUT}`}
    >
      {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-[var(--ink-primary)]">
            {currentQuestion.header || "Question"}
          </span>
          {currentQuestion.required === false ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-2 py-0.5 text-2xs text-[var(--ink-muted)]">
              optional
            </span>
          ) : null}
          {isMessageMode ? (
            <span className="rounded-[var(--radius-chip)] bg-[var(--status-input-surface)] px-2 py-0.5 text-2xs text-[var(--status-input)]">
              non-blocking
            </span>
          ) : null}
        </div>
        {questions.length > 1 ? (
          <div
            className="flex shrink-0 items-center gap-1"
            role="group"
            aria-label="Question steps"
          >
            <button
              type="button"
              disabled={safeIndex === 0}
              onClick={() => setQuestionIndex((prev) => Math.max(0, prev - 1))}
              aria-label="Previous question"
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
                  aria-label={`Question ${idx + 1}${answered ? " (answered)" : ""}`}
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
              aria-label="Next question"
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
              ? "Or enter a custom answer..."
              : "Type your answer..."
          }
          aria-label={`Custom answer for ${currentQuestion.header || currentQuestion.id}`}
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
            Drop files or choose files
          </button>
          {uploads
            .filter((upload) => upload.questionId === currentQuestion.id)
            .map((upload) => (
              <div
                key={upload.id}
                className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-secondary)]"
              >
                <span className="min-w-0 break-all">{upload.file.name}</span>
                {upload.status === "uploading" ? <span role="status">Uploading…</span> : null}
                {upload.status === "failed" ? (
                  <>
                    <span role="alert" className="text-[var(--status-failed)]">
                      {upload.error}
                    </span>
                    <button type="button" disabled={busy} onClick={() => void uploadFile(upload)}>
                      Retry
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove ${upload.file.name}`}
                  onClick={() => removeUpload(upload.id)}
                >
                  Remove
                </button>
              </div>
            ))}
        </div>
      ) : null}

      {validationError ? (
        <p role="alert" className="text-2xs text-[var(--status-failed)]">
          {validationError}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleDismiss()}
          className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
        >
          Dismiss
        </button>

        <div className="flex items-center gap-1.5">
          {safeIndex < questions.length - 1 ? (
            <button
              type="button"
              onClick={() => setQuestionIndex((prev) => Math.min(questions.length - 1, prev + 1))}
              className={`cursor-pointer rounded-[var(--radius-control)] px-3 py-1.5 text-xs font-medium transition-colors ${
                promoteNext
                  ? "bg-[var(--accent-primary)] text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] hover:bg-[var(--accent-primary-hover)]"
                  : "border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
              }`}
            >
              Next
            </button>
          ) : null}
          <button
            type="submit"
            disabled={busy || hasUnfinishedUploads}
            className={`cursor-pointer rounded-[var(--radius-control)] px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
              promoteNext
                ? "border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
                : "bg-[var(--accent-primary)] text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] hover:bg-[var(--accent-primary-hover)]"
            }`}
          >
            {busy ? "Sending..." : isMessageMode ? "Send Answer" : "Submit"}
          </button>
        </div>
      </div>
    </form>
  );
}

function SecretRequestCard({
  threadId,
  turnItemId,
  item,
  provenance,
  fallbackSummary,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly threadId: string;
  readonly turnItemId: string;
  readonly item: WireOrchestrationV2SecretRequestTurnItem | null;
  readonly provenance?: ChildSubagentProvenance | null | undefined;
  readonly fallbackSummary?: string | null | undefined;
  readonly itemLoadState?: ItemLoadState;
  readonly itemLoadError?: string | null | undefined;
  readonly onRetryLoad?: (() => void) | undefined;
}) {
  const answerSecretRequest = useCockpitStore((state) => state.answerSecretRequest);
  const openExternal = useCockpitStore((state) => state.openExternal);

  const configuredProviders = useCockpitStore(
    (state) => state.serverConfig.settings?.secretProviders,
  );
  const supportsReferences = useCockpitStore((state) =>
    item?.fields === undefined
      ? state.serverConfig.config?.secretRequestReferences
      : state.serverConfig.config?.secretRequestFieldReferences,
  );
  const supportedKinds = useCockpitStore((state) => state.serverConfig.config?.secretProviderKinds);
  const providers = Object.entries(configuredProviders ?? {}).filter(([, provider]) =>
    supportedKinds?.includes(provider.kind),
  );
  const defaultProvider = providers[0]?.[0] ?? "";
  const canUseReferences = supportsReferences === true && defaultProvider !== "";
  const [useReferences, setUseReferences] = useState(false);
  const [references, setReferences] = useState<Readonly<Record<string, WireSecretReference>>>({});
  const providerIsAvailable = (id: string) => providers.some(([provider]) => provider === id);
  const readReference = (name: string): WireSecretReference =>
    (Object.hasOwn(references, name) ? references[name] : undefined) ?? {
      provider: defaultProvider,
      reference: "",
    };

  // Kept strictly in ephemeral React state; never written to localStorage or logged.
  const [singleValue, setSingleValue] = useState("");
  const [fieldValues, setFieldValues] = useState<Readonly<Record<string, string>>>({});
  const [showSingle, setShowSingle] = useState(false);
  const [revealedFields, setRevealedFields] = useState<Readonly<Record<string, boolean>>>({});
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const buildReferenceAnswer = (
    card: WireOrchestrationV2SecretRequestTurnItem,
  ): WireSecretRequestAnswer | null => {
    if (!canUseReferences) return null;
    const entries = (card.fields ?? [{ name: "" }]).map(({ name }) => {
      const { provider, reference } = readReference(name);
      return [name, { provider, reference: reference.trim() }] as const;
    });
    if (entries.some(([, entry]) => entry.reference === "" || !providerIsAvailable(entry.provider)))
      return null;
    if (card.fields === undefined && entries[0] !== undefined) {
      return { type: "reference", reference: entries[0][1] };
    }
    return { type: "reference", references: Object.fromEntries(entries) };
  };

  const answer =
    item === null
      ? null
      : useReferences
        ? buildReferenceAnswer(item)
        : buildSecretRequestAnswerPayload(item, singleValue, fieldValues);

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || item === null) return;
    if (answer === null) {
      setErrorText("Please complete all required fields.");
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
      setReferences({});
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
      setReferences({});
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
      <div className={`space-y-2.5 text-xs ${CARD_SHELL_NEEDS_YOU}`}>
        {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}
        <div className="flex items-center gap-1.5 font-semibold text-[var(--ink-primary)]">
          <KeyRound
            className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
            aria-hidden="true"
          />
          <span className="truncate">{fallbackSummary || "Secret required"}</span>
        </div>
        <p className="text-[var(--ink-secondary)]">
          {isUnavailable
            ? `Request details unavailable${itemLoadError ? `: ${itemLoadError}` : "."}`
            : "Loading secret request details..."}
        </p>
        {errorText ? (
          <p role="alert" className="text-2xs text-[var(--status-failed)]">
            {errorText}
          </p>
        ) : null}
        <div className="flex items-center gap-1.5 border-t border-[var(--hairline-subtle)] pt-2">
          {isUnavailable && onRetryLoad ? (
            <button
              type="button"
              disabled={busy}
              onClick={onRetryLoad}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)] disabled:opacity-50"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              Retry
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleDecline()}
            className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-50"
          >
            Decline
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={(event) => void handleSave(event)}
      className={`space-y-2.5 ${CARD_SHELL_NEEDS_YOU}`}
    >
      {provenance ? <SubagentProvenanceHeader provenance={provenance} /> : null}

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
            Open setup
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <p className="text-xs text-[var(--ink-secondary)]">{item.reason}</p>

      {canUseReferences || useReferences ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (!useReferences) {
              setReferences(
                Object.fromEntries(
                  (item.fields ?? [{ name: "" }]).map(({ name }) => [name, readReference(name)]),
                ),
              );
            } else if (!canUseReferences) {
              setSingleValue("");
              setFieldValues({});
            }
            setUseReferences(!useReferences);
            setErrorText(null);
          }}
          className="cursor-pointer text-xs text-[var(--ink-secondary)] underline hover:text-[var(--ink-primary)] disabled:opacity-50"
        >
          {useReferences ? "Enter value manually" : "Use secret provider"}
        </button>
      ) : null}

      {useReferences && !canUseReferences ? (
        <p role="status" className="text-xs text-[var(--ink-secondary)]">
          Secret providers are unavailable.
        </p>
      ) : useReferences ? (
        <div className="space-y-2">
          {(item.fields ?? [{ name: "", label: item.label }]).map(({ name, label }) => {
            const entry = readReference(name);
            const inputClass =
              "min-w-0 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2 py-1.5 text-xs text-[var(--ink-primary)]";
            return (
              <fieldset key={name} disabled={busy} className="space-y-1">
                <legend className="text-2xs font-medium text-[var(--ink-secondary)]">
                  {label}
                </legend>
                <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-1.5">
                  <select
                    aria-label={`${label} provider`}
                    className={inputClass}
                    value={entry.provider}
                    onChange={(event) => {
                      const provider = event.target.value;
                      setReferences((prev) => ({ ...prev, [name]: { ...entry, provider } }));
                    }}
                  >
                    {!providerIsAvailable(entry.provider) ? (
                      <option value={entry.provider} disabled>
                        Provider unavailable
                      </option>
                    ) : null}
                    {providers.map(([id, config]) => (
                      <option key={id} value={id}>
                        {config.label}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label={`${label} reference`}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Provider reference"
                    maxLength={1024}
                    className={inputClass}
                    value={entry.reference}
                    onChange={(event) => {
                      const reference = event.target.value;
                      setReferences((prev) => ({ ...prev, [name]: { ...entry, reference } }));
                    }}
                  />
                </div>
              </fieldset>
            );
          })}
        </div>
      ) : item.fields && item.fields.length > 0 ? (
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
                      aria-label="Show secret"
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
            placeholder={item.placeholder ?? "Enter secret value"}
            aria-label={item.label}
            className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] py-1.5 pl-3 pr-9 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setShowSingle((prev) => !prev)}
            aria-pressed={showSingle}
            aria-label="Show secret"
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
        <span>Kept in memory only · never saved to browser storage</span>
      </p>

      {errorText ? (
        <p role="alert" className="text-2xs text-[var(--status-failed)]">
          {errorText}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] pt-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleDecline()}
          className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-50"
        >
          Decline
        </button>
        <button
          type="submit"
          disabled={busy || answer === null}
          className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
        >
          {busy ? "Saving..." : "Submit"}
        </button>
      </div>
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

export function NeedsYouTray({ threadId }: NeedsYouTrayProps) {
  const projection = useCockpitStore((state) => state.activeThread.projection);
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
        (providerInstanceId
          ? (providerDriverByInstanceId.get(providerInstanceId) ?? null)
          : null) ??
        providerInstanceId;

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
        provider: driver,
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
        renderKey,
        kind: action.kind,
        requestId,
        sourceLabel: "Root",
        chipLabel: `${formatKindLabel(action.kind)} · Root`,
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
        renderKey,
        kind: child.kind,
        requestId: child.id,
        sourceLabel: child.title,
        chipLabel: `${formatKindLabel(child.kind)} · ${child.title}`,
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
        renderKey: `paused:${agent.subagentId}:${pause.sourceRunId}`,
        kind: "paused",
        requestId: pause.sourceRunId,
        sourceLabel: agent.title,
        chipLabel: `Paused · ${agent.title}`,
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
  const effectiveFocusNonce = Math.max(focusNeedsYouTarget.nonce, focusNeedsYouNonce);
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

  const preferredCardId =
    effectiveFocusNonce > consumedFocusNeedsYouNonce && focusMatchedCard
      ? focusMatchedCard.cardId
      : stepperState.cardId;

  const resolvedIndex = preferredCardId
    ? trayCards.findIndex((card) => card.cardId === preferredCardId)
    : -1;
  const activeIndex = resolvedIndex >= 0 ? resolvedIndex : 0;
  const activeCardId = trayCards[activeIndex]?.cardId ?? null;
  const showAll = stepperState.showAll;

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
  const renderedCards = showAll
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

  if (totalActions === 0) return null;

  const collapsedSummary = formatCollapsedSummary(trayCards);

  const selectCardAt = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(trayCards.length - 1, nextIndex));
    const nextCard = trayCards[clamped];
    if (!nextCard) return;
    setStepperState((prev) => ({
      ...prev,
      cardId: nextCard.cardId,
      atFocusNonce: effectiveFocusNonce,
    }));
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
            threadId={threadId}
            request={action.runtimeRequest}
            item={action.item}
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
            itemLoadState={loadInfo.state}
            itemLoadError={loadInfo.error}
            onRetryLoad={() => handleRetryLoad(threadId, itemId, false)}
          />
        );
      }
      return (
        <SecretRequestCard threadId={threadId} turnItemId={action.turnItemId} item={action.item} />
      );
    }

    const child = card.childAction!;
    const itemId = resolveChildActionItemId(child);
    const key = `${child.threadId}:${itemId}`;
    const fetchedItem = childItemsByKey[key] ?? null;

    if (child.kind === "secret") {
      const secretItem = fetchedItem?.type === "secret_request" ? fetchedItem : null;
      const loadInfo = resolveLoadInfo(key, secretItem !== null);
      return (
        <SecretRequestCard
          threadId={child.threadId}
          turnItemId={itemId}
          item={secretItem}
          provenance={card.provenance}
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
        threadId={child.threadId}
        request={cardRequest}
        item={approvalItem}
        provenance={card.provenance}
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
      aria-label="Needs You action tray"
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
            <span className="shrink-0 font-semibold text-[var(--status-needs-you)]">Needs You</span>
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
                    aria-label="Pending action stepper"
                  >
                    <button
                      type="button"
                      disabled={activeIndex === 0}
                      onClick={() => selectCardAt(activeIndex - 1)}
                      aria-label="Previous pending action"
                      className="cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="tabular-nums px-1 font-mono text-2xs text-[var(--ink-secondary)]">
                      {activeIndex + 1} of {totalActions}
                    </span>
                    <button
                      type="button"
                      disabled={activeIndex >= totalActions - 1}
                      onClick={() => selectCardAt(activeIndex + 1)}
                      aria-label="Next pending action"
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
                      showAll: !prev.showAll,
                      atFocusNonce: effectiveFocusNonce,
                    }));
                  }}
                  className="cursor-pointer rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  {showAll ? "Single" : "Show all"}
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
                  Expand
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                </>
              ) : (
                <>
                  Collapse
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
            aria-label="Pending actions"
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
                aria-label="Pending action pages"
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
                    {label}
                  </button>
                ))}
                <span className="tabular-nums order-first font-mono">
                  Page {showAllPage + 1} of {pageCount}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

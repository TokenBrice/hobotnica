import type {
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2PendingRuntimeRequestSummary,
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2UserInputRequestTurnItem,
  WireProviderApprovalDecision,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import {
  buildSecretRequestAnswerPayload,
  buildUserInputAnswersPayload,
  createInitialQuestionDrafts,
  newClientId,
  validateQuestionDrafts,
  type QuestionDraftAnswer,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  selectChildPendingRuntimeRequestsForRoot,
  type ChildPendingRuntimeRequest,
} from "../state/shellReducer.ts";
import {
  selectPendingOperatorActions,
  type ThreadPendingOperatorAction,
} from "../state/threadSync.ts";

export interface NeedsYouTrayProps {
  readonly threadId: string;
}

type ItemLoadState = "ready" | "loading" | "unavailable";

interface ItemFetchRecord {
  readonly status: "loading" | "done" | "missing" | "error";
  readonly error?: string;
}

interface CardTargetDescriptor {
  readonly cardId: string;
  readonly requestId: string;
  readonly childKeys: ReadonlySet<string>;
}

const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];

function deriveRuntimeRequestTurnItemId(requestId: string): string {
  return `turn-item:runtime-request:${encodeURIComponent(requestId)}`;
}

function resolveChildRequestItemId(child: ChildPendingRuntimeRequest): string {
  const fromChild = (child as { readonly itemId?: string | null }).itemId;
  if (typeof fromChild === "string" && fromChild.length > 0) return fromChild;
  const fromRequest = (child.request as { readonly itemId?: string | null }).itemId;
  if (typeof fromRequest === "string" && fromRequest.length > 0) return fromRequest;
  return deriveRuntimeRequestTurnItemId(child.request.id);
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

function focusCardPrimaryControl(cardElement: HTMLElement): boolean {
  const primary = cardElement.querySelector<HTMLElement>(
    '[data-primary-control="true"]:not([disabled])',
  );
  if (primary) {
    primary.focus();
    return true;
  }
  const fallback = cardElement.querySelector<HTMLElement>(
    'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]):not([data-tray-collapse="true"])',
  );
  if (fallback) {
    fallback.focus();
    return true;
  }
  cardElement.focus();
  return false;
}

function SubagentBadge({ title }: { readonly title: string }) {
  return (
    <span className="inline-flex max-w-[200px] items-center gap-1 rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] font-medium text-[var(--ink-secondary)]">
      <Bot className="h-2.5 w-2.5 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
      <span className="truncate">Subagent · {title}</span>
    </span>
  );
}

function ApprovalCard({
  threadId,
  request,
  item,
  subagentTitle,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly threadId: string;
  readonly request: WireOrchestrationV2RuntimeRequest;
  readonly item: WireOrchestrationV2ApprovalRequestTurnItem | null;
  readonly subagentTitle?: string | null | undefined;
  readonly itemLoadState?: ItemLoadState;
  readonly itemLoadError?: string | null | undefined;
  readonly onRetryLoad?: (() => void) | undefined;
}) {
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const [feedback, setFeedback] = useState("");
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
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const options = item?.options ?? [
    { decision: "accept" as const, label: "Approve" },
    { decision: "acceptForSession" as const, label: "Approve Session" },
    { decision: "decline" as const, label: "Deny" },
  ];
  const hasAcceptOption = options.some((option) => option.decision === "accept");

  return (
    <div className="space-y-2.5 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]">
          <ShieldAlert
            className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]"
            aria-hidden="true"
          />
          <span className="truncate">{item?.title || `Approval required (${request.kind})`}</span>
          {subagentTitle ? <SubagentBadge title={subagentTitle} /> : null}
        </div>
        <span className="shrink-0 rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[10px] text-[var(--ink-muted)]">
          {item?.requestKind ?? request.kind}
        </span>
      </div>

      {item === null && itemLoadState === "unavailable" ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2 text-[11px] text-[var(--ink-secondary)]">
          <span className="min-w-0 break-words">
            Request details unavailable{itemLoadError ? `: ${itemLoadError}` : "."}
          </span>
          {onRetryLoad ? (
            <button
              type="button"
              onClick={onRetryLoad}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-[10px] font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
            >
              <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
              Retry
            </button>
          ) : null}
        </div>
      ) : null}

      {item?.prompt ? (
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3 py-2 font-mono text-[11px] text-[var(--ink-primary)]">
          {item.prompt}
        </pre>
      ) : null}

      {item?.reason ? <p className="text-xs text-[var(--ink-secondary)]">{item.reason}</p> : null}

      {request.responseCapability.type === "live" && request.responseCapability.supportsFeedback ? (
        <input
          type="text"
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
          placeholder="Optional decline reason..."
          aria-label="Approval feedback"
          className="w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
        />
      ) : null}

      {errorText ? (
        <p role="alert" className="text-[11px] text-[var(--status-failed)]">
          {errorText}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {options.map((option, index) => {
          const isDecline = option.decision === "decline" || option.decision === "cancel";
          const isPrimary = option.decision === "accept";
          const isPrimaryControl = isPrimary || (!hasAcceptOption && index === 0);
          return (
            <button
              key={option.decision}
              type="button"
              disabled={busy}
              data-primary-control={isPrimaryControl ? "true" : undefined}
              onClick={() => void respond(option.decision)}
              className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                isPrimary
                  ? "bg-[var(--status-success)] text-[#04140e] shadow-[var(--shadow-cta)] hover:opacity-90"
                  : isDecline
                    ? "border border-[var(--status-failed)]/40 bg-[var(--status-failed-surface)] text-[var(--status-failed)] hover:bg-[var(--status-failed)]/20"
                    : "border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function QuestionCard({
  threadId,
  request,
  item,
  subagentTitle,
  itemLoadState = "ready",
  itemLoadError,
  onRetryLoad,
}: {
  readonly threadId: string;
  readonly request: WireOrchestrationV2RuntimeRequest;
  readonly item: WireOrchestrationV2UserInputRequestTurnItem | null;
  readonly subagentTitle?: string | null | undefined;
  readonly itemLoadState?: ItemLoadState;
  readonly itemLoadError?: string | null | undefined;
  readonly onRetryLoad?: (() => void) | undefined;
}) {
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const questions = item?.questions ?? [];
  const [drafts, setDrafts] = useState<Readonly<Record<string, QuestionDraftAnswer>>>(() =>
    createInitialQuestionDrafts(questions),
  );
  const [questionIndex, setQuestionIndex] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const safeIndex = Math.min(questionIndex, Math.max(0, questions.length - 1));
  const currentQuestion = questions[safeIndex] ?? null;
  const isMessageMode =
    item?.responseMode === "message" || request.responseCapability.type === "message";

  const toggleOption = (questionId: string, optionValue: string, multiSelect: boolean) => {
    setValidationError(null);
    setDrafts((prev) => {
      const existing = prev[questionId] ?? { selected: [], customText: "" };
      if (multiSelect) {
        const already = existing.selected.includes(optionValue);
        const nextSelected = already
          ? existing.selected.filter((entry) => entry !== optionValue)
          : [...existing.selected, optionValue];
        return {
          ...prev,
          [questionId]: { ...existing, selected: nextSelected },
        };
      }
      return {
        ...prev,
        [questionId]: { ...existing, selected: [optionValue], customText: "" },
      };
    });
  };

  const setCustomText = (questionId: string, text: string, multiSelect: boolean) => {
    setValidationError(null);
    setDrafts((prev) => {
      const existing = prev[questionId] ?? { selected: [], customText: "" };
      return {
        ...prev,
        [questionId]: {
          selected: multiSelect
            ? existing.selected
            : text.trim().length > 0
              ? []
              : existing.selected,
          customText: text,
        },
      };
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const missing = validateQuestionDrafts(questions, drafts);
    if (missing.length > 0) {
      const firstMissingIndex = questions.findIndex((q) => q.id === missing[0]);
      if (firstMissingIndex !== -1) setQuestionIndex(firstMissingIndex);
      setValidationError("Please answer all required questions before submitting.");
      return;
    }
    setBusy(true);
    setValidationError(null);
    try {
      const answers = buildUserInputAnswersPayload(questions, drafts, {
        responseMode: isMessageMode ? "message" : "live",
      });
      await dispatchCommand({
        type: "runtime-request.respond",
        commandId: newClientId("cmd"),
        threadId,
        requestId: request.id,
        answers,
      });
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
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  if (currentQuestion === null) {
    const isUnavailable = itemLoadState === "unavailable";
    return (
      <div className="space-y-2.5 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)] p-3.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[var(--ink-secondary)]">
            {isUnavailable
              ? `Request details unavailable${itemLoadError ? `: ${itemLoadError}` : "."}`
              : "Loading question details..."}
          </p>
          {subagentTitle ? <SubagentBadge title={subagentTitle} /> : null}
        </div>
        {validationError ? (
          <p role="alert" className="text-[11px] text-[var(--status-failed)]">
            {validationError}
          </p>
        ) : null}
        <div className="flex items-center gap-1.5">
          {isUnavailable && onRetryLoad ? (
            <button
              type="button"
              disabled={busy}
              data-primary-control="true"
              onClick={onRetryLoad}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)] disabled:opacity-50"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              Retry
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            data-primary-control={!isUnavailable || !onRetryLoad ? "true" : undefined}
            onClick={() => void handleDismiss()}
            className="cursor-pointer rounded-lg px-2.5 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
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

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className={`space-y-2.5 rounded-xl border bg-[var(--surface-panel)] p-3.5 ${
        isMessageMode ? "border-[var(--hairline-subtle)]" : "border-[var(--status-needs-you)]/35"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-xs font-semibold text-[var(--ink-primary)]">
            {currentQuestion.header || "Question"}
          </span>
          {subagentTitle ? <SubagentBadge title={subagentTitle} /> : null}
          {currentQuestion.required === false ? (
            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] text-[var(--ink-muted)]">
              optional
            </span>
          ) : null}
          {isMessageMode ? (
            <span className="rounded-full bg-[var(--status-input-surface)] px-2 py-0.5 text-[10px] text-[var(--status-input)]">
              non-blocking
            </span>
          ) : null}
        </div>
        {questions.length > 1 ? (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={safeIndex === 0}
              onClick={() => setQuestionIndex((prev) => Math.max(0, prev - 1))}
              aria-label="Previous question"
              className="cursor-pointer rounded-md p-1 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-30"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span className="tabular-nums font-mono text-[11px] text-[var(--ink-secondary)]">
              {safeIndex + 1} / {questions.length}
            </span>
            <button
              type="button"
              disabled={safeIndex >= questions.length - 1}
              onClick={() => setQuestionIndex((prev) => Math.min(questions.length - 1, prev + 1))}
              aria-label="Next question"
              className="cursor-pointer rounded-md p-1 text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-30"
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
        <div className="space-y-1.5">
          {currentQuestion.options.map((option, optIndex) => {
            const optValue = option.value ?? option.label;
            const checked = currentDraft.selected.includes(optValue);
            return (
              <label
                key={optValue}
                className={`block cursor-pointer rounded-lg border px-3 py-2 text-xs transition-colors ${
                  checked
                    ? "border-[var(--accent-primary)]/60 bg-[var(--surface-elevated)]"
                    : "border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] hover:border-[var(--hairline-strong)]"
                }`}
              >
                <div className="flex items-start gap-2">
                  <input
                    type={currentQuestion.multiSelect ? "checkbox" : "radio"}
                    name={`question-${currentQuestion.id}`}
                    checked={checked}
                    data-primary-control={optIndex === 0 ? "true" : undefined}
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
                    {option.description ? (
                      <div className="mt-0.5 text-[11px] text-[var(--ink-secondary)]">
                        {option.description}
                      </div>
                    ) : null}
                    {option.preview ? (
                      <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap rounded-md border border-[var(--hairline-subtle)] bg-[var(--surface-rail)] px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--ink-secondary)]">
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
          data-primary-control={currentQuestion.options.length === 0 ? "true" : undefined}
          onChange={(event) =>
            setCustomText(
              currentQuestion.id,
              event.target.value,
              Boolean(currentQuestion.multiSelect),
            )
          }
          placeholder={
            currentQuestion.options.length > 0
              ? "Or enter a custom answer..."
              : "Type your answer..."
          }
          aria-label={`Custom answer for ${currentQuestion.header || currentQuestion.id}`}
          className="w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
        />
      ) : null}

      {validationError ? (
        <p role="alert" className="text-[11px] text-[var(--status-failed)]">
          {validationError}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleDismiss()}
          className="cursor-pointer rounded-lg px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
        >
          Dismiss
        </button>

        <div className="flex items-center gap-1.5">
          {safeIndex < questions.length - 1 ? (
            <button
              type="button"
              onClick={() => setQuestionIndex((prev) => Math.min(questions.length - 1, prev + 1))}
              className="cursor-pointer rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1 text-xs font-medium text-[var(--ink-primary)] hover:border-[var(--ink-secondary)]"
            >
              Next
            </button>
          ) : null}
          <button
            type="submit"
            disabled={busy}
            className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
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
  item,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2SecretRequestTurnItem;
}) {
  const answerSecretRequest = useCockpitStore((state) => state.answerSecretRequest);
  const openExternal = useCockpitStore((state) => state.openExternal);

  // Kept strictly in ephemeral React state; never written to localStorage or logged.
  const [singleValue, setSingleValue] = useState("");
  const [fieldValues, setFieldValues] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const answer = buildSecretRequestAnswerPayload(item, singleValue, fieldValues);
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
        turnItemId: item.id,
        answer: { type: "decline" },
      });
      setSingleValue("");
      setFieldValues({});
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void handleSave(event)}
      className="space-y-2.5 rounded-xl border border-[var(--status-needs-you)]/35 bg-[var(--surface-panel)] p-3.5"
    >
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
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--ink-secondary)] hover:border-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
          >
            Open setup
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <p className="text-xs text-[var(--ink-secondary)]">{item.reason}</p>

      {item.fields && item.fields.length > 0 ? (
        <div className="space-y-2">
          {item.fields.map((field, fieldIndex) => {
            const isMasked = field.secret !== false;
            return (
              <div key={field.name} className="space-y-1">
                <label
                  htmlFor={`secret-${item.id}-${field.name}`}
                  className="block text-[11px] font-medium text-[var(--ink-secondary)]"
                >
                  {field.label}
                </label>
                <input
                  id={`secret-${item.id}-${field.name}`}
                  type={isMasked ? "password" : "text"}
                  autoComplete={isMasked ? "new-password" : "off"}
                  spellCheck={false}
                  data-primary-control={fieldIndex === 0 ? "true" : undefined}
                  value={fieldValues[field.name] ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    setFieldValues((prev) => ({ ...prev, [field.name]: value }));
                  }}
                  placeholder={field.placeholder ?? ""}
                  className="w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
                />
              </div>
            );
          })}
        </div>
      ) : (
        <input
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          data-primary-control="true"
          value={singleValue}
          onChange={(event) => setSingleValue(event.target.value)}
          placeholder={item.placeholder ?? "Enter secret value"}
          aria-label={item.label}
          className="w-full rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:border-[var(--ring-focus)] focus:outline-none"
        />
      )}

      {errorText ? (
        <p role="alert" className="text-[11px] text-[var(--status-failed)]">
          {errorText}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleDecline()}
          className="cursor-pointer rounded-lg px-2.5 py-1 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-50"
        >
          Decline
        </button>
        <button
          type="submit"
          disabled={busy}
          className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-medium text-[var(--accent-primary-foreground)] shadow-[var(--shadow-cta)] transition-colors hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
        >
          {busy ? "Saving..." : "Submit"}
        </button>
      </div>
    </form>
  );
}

interface MissingItemTarget {
  readonly key: string;
  readonly targetThreadId: string;
  readonly itemId: string;
  readonly isChild: boolean;
}

export function NeedsYouTray({ threadId }: NeedsYouTrayProps) {
  const projection = useCockpitStore((state) => state.activeThread.projection);
  const shell = useCockpitStore((state) => state.shell);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const subagentSummaries = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
  );
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const focusNeedsYouNonce = useCockpitStore((state) => state.focusNeedsYouNonce);
  const focusNeedsYouTarget = useCockpitStore((state) => state.focusNeedsYouTarget);
  const consumedFocusNeedsYouNonce = useCockpitStore((state) => state.consumedFocusNeedsYouNonce);
  const consumeFocusNeedsYou = useCockpitStore((state) => state.consumeFocusNeedsYou);

  const [collapsedState, setCollapsedState] = useState<{
    readonly collapsed: boolean;
    readonly atFocusNonce: number;
  }>({ collapsed: false, atFocusNonce: 0 });
  const [childItemsByKey, setChildItemsByKey] = useState<
    Readonly<Record<string, WireOrchestrationV2TurnItem | null>>
  >({});
  const [fetchStatusByKey, setFetchStatusByKey] = useState<
    Readonly<Record<string, ItemFetchRecord>>
  >({});
  const attemptedKeysRef = useRef<Set<string>>(new Set());
  const trayRef = useRef<HTMLElement | null>(null);
  const cardElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const actions: ReadonlyArray<ThreadPendingOperatorAction> = useMemo(
    () => selectPendingOperatorActions(projection),
    [projection],
  );

  const ownRequestIds = useMemo(
    () =>
      new Set(actions.flatMap((action) => (action.kind === "secret" ? [] : [action.requestId]))),
    [actions],
  );

  const childPendingRequests = useMemo(() => {
    const raw = selectChildPendingRuntimeRequestsForRoot(shell, threadId);
    return raw.filter(
      (child) => child.threadId !== threadId && !ownRequestIds.has(child.request.id),
    );
  }, [ownRequestIds, shell, threadId]);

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

    for (const child of childPendingRequests) {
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
  }, [childPendingRequests, projection?.subagents, subagentSummaries, subagentTelemetryByKey]);

  const orderedCardTargets: ReadonlyArray<CardTargetDescriptor> = useMemo(() => {
    const cards: CardTargetDescriptor[] = [];
    for (const action of actions) {
      cards.push({
        cardId: action.id,
        requestId: action.kind === "secret" ? action.turnItemId : action.requestId,
        childKeys: new Set<string>(),
      });
    }
    for (const child of childPendingRequests) {
      cards.push({
        cardId: `child:${child.threadId}:${child.request.id}`,
        requestId: child.request.id,
        childKeys: childAliasesByThreadId.get(child.threadId) ?? new Set<string>([child.threadId]),
      });
    }
    return cards;
  }, [actions, childAliasesByThreadId, childPendingRequests]);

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
      childPendingRequests.flatMap((child) => {
        const itemId = resolveChildRequestItemId(child);
        const key = `${child.threadId}:${itemId}`;
        if (childItemsByKey[key] !== undefined && childItemsByKey[key] !== null) return [];
        return [
          {
            key,
            targetThreadId: child.threadId,
            itemId,
            isChild: true,
          },
        ];
      }),
    [childItemsByKey, childPendingRequests],
  );

  const missingTargets = useMemo(
    () => [...ownMissingTargets, ...childMissingTargets],
    [childMissingTargets, ownMissingTargets],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates missing root and subagent turn item payloads on demand and records terminal fetch failures
  useEffect(() => {
    if (missingTargets.length === 0) return;
    let cancelled = false;
    const startedInThisEffect: string[] = [];
    const settledInThisEffect = new Set<string>();

    for (const target of missingTargets) {
      if (attemptedKeysRef.current.has(target.key)) continue;
      attemptedKeysRef.current.add(target.key);
      startedInThisEffect.push(target.key);

      void getTurnItem(target.targetThreadId, target.itemId)
        .then((result) => {
          settledInThisEffect.add(target.key);
          if (cancelled) return;
          if (target.isChild) {
            setChildItemsByKey((prev) => ({ ...prev, [target.key]: result.item }));
          }
          setFetchStatusByKey((prev) => ({
            ...prev,
            [target.key]: { status: result.item !== null ? "done" : "missing" },
          }));
        })
        .catch((error: unknown) => {
          settledInThisEffect.add(target.key);
          if (cancelled) return;
          const message = error instanceof Error ? error.message : String(error);
          setFetchStatusByKey((prev) => ({
            ...prev,
            [target.key]: { status: "error", error: message },
          }));
        });
    }

    return () => {
      cancelled = true;
      for (const key of startedInThisEffect) {
        if (!settledInThisEffect.has(key)) {
          attemptedKeysRef.current.delete(key);
        }
      }
    };
  }, [getTurnItem, missingTargets]);

  const handleRetryLoad = (targetThreadId: string, itemId: string, isChild: boolean) => {
    const key = `${targetThreadId}:${itemId}`;
    attemptedKeysRef.current.add(key);
    setFetchStatusByKey((prev) => ({ ...prev, [key]: { status: "loading" } }));
    void getTurnItem(targetThreadId, itemId)
      .then((result) => {
        if (isChild) {
          setChildItemsByKey((prev) => ({ ...prev, [key]: result.item }));
        }
        setFetchStatusByKey((prev) => ({
          ...prev,
          [key]: { status: result.item !== null ? "done" : "missing" },
        }));
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        setFetchStatusByKey((prev) => ({
          ...prev,
          [key]: { status: "error", error: message },
        }));
      });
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

  const totalActions = actions.length + childPendingRequests.length;
  const effectiveFocusNonce = Math.max(focusNeedsYouTarget.nonce, focusNeedsYouNonce);
  const collapsed = collapsedState.collapsed && collapsedState.atFocusNonce === effectiveFocusNonce;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes store focusNeedsYou nonce once, focusing matched card control or neutral tray container when explicit target cleared
  useEffect(() => {
    if (effectiveFocusNonce <= 0 || effectiveFocusNonce <= consumedFocusNeedsYouNonce) return;
    if (totalActions === 0) return;

    consumeFocusNeedsYou(effectiveFocusNonce);

    const activeTarget =
      focusNeedsYouTarget.nonce === effectiveFocusNonce
        ? focusNeedsYouTarget
        : { nonce: effectiveFocusNonce, childKey: null, requestId: null };

    const hasExplicitTarget = Boolean(activeTarget.requestId || activeTarget.childKey);

    const matchedDescriptor =
      activeTarget.requestId !== null
        ? (orderedCardTargets.find(
            (card) =>
              card.requestId === activeTarget.requestId &&
              (activeTarget.childKey === null || card.childKeys.has(activeTarget.childKey)),
          ) ?? null)
        : activeTarget.childKey !== null
          ? (orderedCardTargets.find((card) => card.childKeys.has(activeTarget.childKey!)) ?? null)
          : (orderedCardTargets[0] ?? null);

    const section = trayRef.current;
    if (section && typeof section.scrollIntoView === "function") {
      section.scrollIntoView({ block: "nearest" });
    }

    const cardElement = matchedDescriptor
      ? (cardElementsRef.current.get(matchedDescriptor.cardId) ?? null)
      : null;

    if (cardElement) {
      if (typeof cardElement.scrollIntoView === "function") {
        cardElement.scrollIntoView({ block: "nearest" });
      }
      focusCardPrimaryControl(cardElement);
      return;
    }

    if (hasExplicitTarget) {
      section?.focus();
      return;
    }

    if (section) {
      focusCardPrimaryControl(section);
    }
  }, [
    consumeFocusNeedsYou,
    consumedFocusNeedsYouNonce,
    effectiveFocusNonce,
    focusNeedsYouTarget,
    orderedCardTargets,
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

  return (
    <section
      ref={trayRef}
      tabIndex={-1}
      aria-label="Needs You action tray"
      className="shrink-0 bg-[var(--surface-canvas)] px-4 pb-2 focus:outline-none"
    >
      <div className="mx-auto w-full max-w-[var(--stream-measure)] space-y-2.5 rounded-2xl border border-[var(--status-needs-you)]/30 bg-[var(--surface-panel)]/70 p-3">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--status-needs-you)]">
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Needs You</span>
            <span className="tabular-nums rounded-full bg-[var(--status-needs-you-surface)] px-2 py-0.5 font-mono text-[10px]">
              {totalActions}
            </span>
          </div>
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
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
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

        {!collapsed ? (
          <div className="max-h-[340px] space-y-2 overflow-y-auto pr-0.5">
            {actions.map((action) => {
              if (action.kind === "approval") {
                const matchingRow = projection?.visibleTurnItems.find(
                  (row) =>
                    row.item.type === "approval_request" && row.item.requestId === action.requestId,
                );
                const itemId =
                  matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
                const key = `${threadId}:${itemId}`;
                const loadInfo = resolveLoadInfo(key, action.item !== null);
                return (
                  <div
                    key={action.id}
                    ref={registerCardRef(action.id)}
                    tabIndex={-1}
                    data-needs-you-card="true"
                    data-request-id={action.requestId}
                    className="focus:outline-none"
                  >
                    <ApprovalCard
                      threadId={threadId}
                      request={action.runtimeRequest}
                      item={action.item}
                      itemLoadState={loadInfo.state}
                      itemLoadError={loadInfo.error}
                      onRetryLoad={() => handleRetryLoad(threadId, itemId, false)}
                    />
                  </div>
                );
              }
              if (action.kind === "question") {
                const matchingRow = projection?.visibleTurnItems.find(
                  (row) =>
                    row.item.type === "user_input_request" &&
                    row.item.requestId === action.requestId,
                );
                const itemId =
                  matchingRow?.sourceItemId ?? deriveRuntimeRequestTurnItemId(action.requestId);
                const key = `${threadId}:${itemId}`;
                const loadInfo = resolveLoadInfo(key, action.item !== null);
                return (
                  <div
                    key={`${action.id}:${action.item?.id ?? "pending"}`}
                    ref={registerCardRef(action.id)}
                    tabIndex={-1}
                    data-needs-you-card="true"
                    data-request-id={action.requestId}
                    className="focus:outline-none"
                  >
                    <QuestionCard
                      threadId={threadId}
                      request={action.runtimeRequest}
                      item={action.item}
                      itemLoadState={loadInfo.state}
                      itemLoadError={loadInfo.error}
                      onRetryLoad={() => handleRetryLoad(threadId, itemId, false)}
                    />
                  </div>
                );
              }
              return (
                <div
                  key={action.id}
                  ref={registerCardRef(action.id)}
                  tabIndex={-1}
                  data-needs-you-card="true"
                  data-request-id={action.turnItemId}
                  className="focus:outline-none"
                >
                  <SecretRequestCard threadId={threadId} item={action.item} />
                </div>
              );
            })}

            {childPendingRequests.map((child) => {
              const cardId = `child:${child.threadId}:${child.request.id}`;
              const itemId = resolveChildRequestItemId(child);
              const key = `${child.threadId}:${itemId}`;
              const fetchedItem = childItemsByKey[key] ?? null;
              const cardRequest = toCardRuntimeRequest(child.request, fetchedItem);

              if (child.request.kind === "user_input") {
                const questionItem =
                  fetchedItem?.type === "user_input_request" ? fetchedItem : null;
                const loadInfo = resolveLoadInfo(key, questionItem !== null);
                return (
                  <div
                    key={`${cardId}:${questionItem?.id ?? "pending"}`}
                    ref={registerCardRef(cardId)}
                    tabIndex={-1}
                    data-needs-you-card="true"
                    data-request-id={child.request.id}
                    data-child-thread-id={child.threadId}
                    className="focus:outline-none"
                  >
                    <QuestionCard
                      threadId={child.threadId}
                      request={cardRequest}
                      item={questionItem}
                      subagentTitle={child.title}
                      itemLoadState={loadInfo.state}
                      itemLoadError={loadInfo.error}
                      onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
                    />
                  </div>
                );
              }

              const approvalItem = fetchedItem?.type === "approval_request" ? fetchedItem : null;
              const loadInfo = resolveLoadInfo(key, approvalItem !== null);
              return (
                <div
                  key={cardId}
                  ref={registerCardRef(cardId)}
                  tabIndex={-1}
                  data-needs-you-card="true"
                  data-request-id={child.request.id}
                  data-child-thread-id={child.threadId}
                  className="focus:outline-none"
                >
                  <ApprovalCard
                    threadId={child.threadId}
                    request={cardRequest}
                    item={approvalItem}
                    subagentTitle={child.title}
                    itemLoadState={loadInfo.state}
                    itemLoadError={loadInfo.error}
                    onRetryLoad={() => handleRetryLoad(child.threadId, itemId, true)}
                  />
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </section>
  );
}

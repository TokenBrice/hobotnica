import type {
  WireOrchestrationV2RuntimeRequest,
  WireOrchestrationV2UserInputRequestTurnItem,
  WireUserInputAttachments,
} from "@hobotnica/contracts/cockpitWireTypes";
import { ChevronLeft, ChevronRight, Paperclip } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { useT } from "../../i18n/index.ts";
import {
  deriveRuntimeRequestTurnItemId,
  isRequestSynchronized,
  trayCardKey,
} from "../../state/approvalResolution.ts";
import { submitApprovalOnce } from "../../state/approvalSubmissions.ts";
import { clipboardFiles, isImeKeyEvent, newClientId } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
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
} from "../../state/questionDrafts.ts";
import type { CockpitStoreState } from "../../state/store/types.ts";
import {
  collectDroppedFiles,
  isSendableChatAttachment,
} from "../composer/useComposerAttachments.ts";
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

function isQuestionAnswered(draft: QuestionDraftAnswer | undefined): boolean {
  return (draft?.selected.length ?? 0) > 0 || (draft?.customText.trim().length ?? 0) > 0;
}

export function QuestionCard({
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
      if (!isSendableChatAttachment(attachment)) {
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
    await submitApprovalOnce(submissionKey, async () => {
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
    await submitApprovalOnce(submissionKey, async () => {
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
              const files = collectDroppedFiles(event.dataTransfer)?.files ?? [];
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

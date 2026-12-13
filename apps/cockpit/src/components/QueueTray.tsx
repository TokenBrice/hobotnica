import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireChatAttachment,
  WireOrchestrationV2Run,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Paperclip,
  Pencil,
  Play,
  X,
} from "lucide-react";
import { useState, type FormEvent, type KeyboardEvent } from "react";

import { useT, type Translator } from "../i18n/index.ts";
import { newClientId } from "../state/cockpitHelpers.ts";
import { ACTION_LABEL, activeMessageAction, stopStatus } from "../state/composerDispatch.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { selectActiveRun, selectQueuedRuns } from "../state/threadSync.ts";

const COLLAPSED_VISIBLE_QUEUE_COUNT = 2;

export interface QueueTrayProps {
  readonly threadId: string;
}

interface ResolvedQueuedMessage {
  readonly text: string;
  readonly automatic?: boolean;
  readonly followsThreadSelection?: boolean | undefined;
  readonly attachments: ReadonlyArray<WireChatAttachment>;
}

function isImageAttachment(attachment: WireChatAttachment): boolean {
  return attachment.type === "image" || attachment.mimeType.toLowerCase().startsWith("image/");
}

function formatBlankQueuedMessageLabel(
  attachments: ReadonlyArray<WireChatAttachment>,
  t: Translator,
): string {
  if (attachments.length === 0) return t("(queued message)");
  if (attachments.every(isImageAttachment)) {
    return attachments.length === 1
      ? t("Image attachment")
      : t("{count} image attachments", { count: attachments.length });
  }
  return attachments.length === 1
    ? t("Attachment")
    : t("{count} attachments", { count: attachments.length });
}

function formatDispatchError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function QueueTray({ threadId }: QueueTrayProps) {
  const t = useT("composer");
  const projection = useCockpitStore((state) => rootSession(state, threadId).projection);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);

  const [editingRunId, setEditingRunId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busyRunId, setBusyRunId] = useState<string | null>(null);
  const [expandedForThreadId, setExpandedForThreadId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const queuedRuns = selectQueuedRuns(projection);
  const activeRun = selectActiveRun(projection);
  const queueOnly = useCockpitStore(
    (state) =>
      state.serverConfig.config?.drainState?.draining === true ||
      stopStatus(state, projection, activeRun) !== null,
  );
  if (queuedRuns.length === 0 || projection === null) return null;

  const isHeld = queuedRuns.some((run) => run.queueHeld === true && run.drainHeld !== true);
  const isDrainHeld = queuedRuns.some((run) => run.drainHeld === true);
  const hasOverflow = queuedRuns.length > COLLAPSED_VISIBLE_QUEUE_COUNT;
  const isExpanded = hasOverflow && expandedForThreadId === threadId;
  const visibleRuns = isExpanded ? queuedRuns : queuedRuns.slice(0, COLLAPSED_VISIBLE_QUEUE_COUNT);
  const hiddenCount = queuedRuns.length - COLLAPSED_VISIBLE_QUEUE_COUNT;

  const resolveQueuedMessage = (run: WireOrchestrationV2Run): ResolvedQueuedMessage => {
    const msg = projection.messages.find((entry) => entry.id === run.userMessageId);
    if (msg) {
      return {
        text: msg.text,
        automatic: msg.notification !== undefined || msg.delegatedCompletion !== undefined,
        followsThreadSelection: msg.followsThreadSelection,
        attachments: msg.attachments,
      };
    }
    const item = projection.turnItems.find(
      (entry) => entry.type === "user_message" && entry.messageId === run.userMessageId,
    );
    if (item && item.type === "user_message") {
      return {
        text: item.text,
        attachments: item.attachments,
      };
    }
    return { text: "", attachments: [], automatic: true };
  };

  const handleResumeQueue = () => {
    setActionError(null);
    void dispatchCommand({
      type: "queue.resume",
      commandId: newClientId("cmd"),
      threadId,
    }).catch((error: unknown) => {
      setActionError(formatDispatchError(error));
    });
  };

  const handleReorder = (runId: string, beforeRunId: string | null) => {
    setBusyRunId(runId);
    setActionError(null);
    void dispatchCommand({
      type: "queued-run.reorder",
      commandId: newClientId("cmd"),
      threadId,
      runId,
      beforeRunId,
    })
      .catch((error: unknown) => {
        setActionError(formatDispatchError(error));
      })
      .finally(() => setBusyRunId(null));
  };

  const saveEdit = async (runId: string) => {
    const trimmed = editText.trim();
    if (trimmed.length === 0 || busyRunId === runId) return;
    setBusyRunId(runId);
    setActionError(null);
    try {
      await dispatchCommand({
        type: "queued-run.edit",
        commandId: newClientId("cmd"),
        threadId,
        runId,
        text: trimmed,
      });
      setEditingRunId(null);
    } catch (error: unknown) {
      setActionError(formatDispatchError(error));
    } finally {
      setBusyRunId(null);
    }
  };

  const handleSaveEdit = (event: FormEvent<HTMLFormElement>, runId: string) => {
    event.preventDefault();
    void saveEdit(runId);
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, runId: string) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setEditingRunId(null);
      return;
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === "Enter" &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      void saveEdit(runId);
    }
  };

  const handlePromoteToSteer = (queuedRunId: string) => {
    if (!activeRun) return;
    setBusyRunId(queuedRunId);
    setActionError(null);
    void dispatchCommand({
      type: "queued-message.promote-to-steer",
      commandId: newClientId("cmd"),
      threadId,
      queuedRunId,
      targetRunId: activeRun.id,
    })
      .catch((error: unknown) => {
        setActionError(formatDispatchError(error));
      })
      .finally(() => setBusyRunId(null));
  };

  const handleStart = (runId: string) => {
    setBusyRunId(runId);
    setActionError(null);
    void dispatchCommand({
      type: "queued-run.start",
      commandId: newClientId("cmd"),
      threadId,
      runId,
    })
      .catch((error: unknown) => {
        setActionError(formatDispatchError(error));
      })
      .finally(() => setBusyRunId(null));
  };

  const handleCancel = (runId: string) => {
    setBusyRunId(runId);
    setActionError(null);
    void dispatchCommand({
      type: "queued-run.cancel",
      commandId: newClientId("cmd"),
      threadId,
      runId,
    })
      .catch((error: unknown) => {
        setActionError(formatDispatchError(error));
      })
      .finally(() => setBusyRunId(null));
  };

  return (
    <section
      aria-label={t("Queued messages")}
      className="flex min-h-0 shrink flex-col bg-[var(--surface-canvas)] px-4 pb-1.5"
    >
      <div className="mx-auto flex min-h-0 w-full max-w-[var(--stream-measure)] flex-col gap-1.5">
        <div className="flex shrink-0 items-center justify-between gap-2 px-1 text-2xs">
          <span className="font-medium text-[var(--ink-muted)]">
            {t("Queued")} · <span className="tabular-nums font-mono">{queuedRuns.length}</span>
          </span>
          {isDrainHeld && !isHeld ? (
            <span className="text-[var(--status-working)]">{t("Queued for after restart")}</span>
          ) : null}
          {isHeld ? (
            <div className="flex items-center gap-2">
              <span className="text-[var(--status-needs-you)]">{t("Queue paused")}</span>
              <button
                type="button"
                onClick={handleResumeQueue}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-2.5 py-0.5 text-2xs font-medium text-[var(--accent-primary-foreground)] transition-colors hover:bg-[var(--accent-primary-hover)]"
              >
                <Play className="h-2.5 w-2.5" aria-hidden="true" />
                {t("Resume Queue")}
              </button>
            </div>
          ) : null}
        </div>

        {actionError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
          >
            <span className="min-w-0 truncate">{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              aria-label={t("Dismiss queue error")}
              className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] p-0.5 text-[var(--status-failed)] hover:bg-[var(--surface-hover)]"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        ) : null}

        <ul
          className={
            isExpanded
              ? "max-h-48 min-h-0 space-y-1.5 overflow-x-hidden overflow-y-auto pr-0.5"
              : "min-h-0 space-y-1.5 overflow-x-hidden overflow-y-auto"
          }
        >
          {visibleRuns.map((run, index) => {
            const queued = resolveQueuedMessage(run);
            const promotion =
              queueOnly || queued.automatic
                ? "queue"
                : activeMessageAction(projection, activeRun, {
                    ...queued,
                    freshContext: run.freshContext,
                    outputSchema: run.outputSchema,
                    modelSelection: queued.followsThreadSelection
                      ? projection.thread.modelSelection
                      : run.modelSelection,
                  });
            const attachmentCount = queued.attachments.length;
            const trimmedText = queued.text.trim();
            const isBlankText = trimmedText.length === 0;
            const displayText = isBlankText
              ? formatBlankQueuedMessageLabel(queued.attachments, t)
              : queued.text;
            const isEditing = editingRunId === run.id;
            const isBusy = busyRunId === run.id;
            const prevRun = index > 0 ? queuedRuns[index - 1] : null;
            const nextAfterNextRun =
              index + 2 < queuedRuns.length ? (queuedRuns[index + 2] ?? null) : null;

            return (
              <li
                key={run.id}
                className="group rounded-[var(--radius-card)] border border-dashed border-[var(--hairline-strong)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs transition-colors hover:border-[var(--hairline-focus)]"
              >
                {isEditing ? (
                  <form
                    onSubmit={(event) => handleSaveEdit(event, run.id)}
                    className="space-y-2 py-0.5"
                  >
                    <textarea
                      autoFocus
                      value={editText}
                      onChange={(event) => setEditText(event.target.value)}
                      onKeyDown={(event) => handleEditKeyDown(event, run.id)}
                      rows={2}
                      aria-label={t("Edit queued prompt")}
                      className="min-w-0 w-full resize-none overflow-x-hidden overflow-y-auto break-words rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingRunId(null)}
                        className="cursor-pointer rounded-[var(--radius-control)] px-2.5 py-1 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      >
                        {t("Cancel")}
                      </button>
                      <button
                        type="submit"
                        disabled={isBusy || editText.trim().length === 0}
                        className="cursor-pointer rounded-[var(--radius-control)] bg-[var(--accent-primary)] px-2.5 py-1 text-2xs font-medium text-[var(--accent-primary-foreground)] hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
                      >
                        {t("Save")}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                        #{index + 1}
                      </span>
                      {run.drainHeld === true ? (
                        <span
                          data-drain-held="true"
                          className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--status-working-surface)] px-1.5 py-0.5 text-2xs text-[var(--status-working)]"
                        >
                          {t("Queued for after restart")}
                        </span>
                      ) : null}
                      {attachmentCount > 0 ? (
                        <span
                          aria-label={
                            attachmentCount === 1
                              ? t("{count} attachment", { count: attachmentCount })
                              : t("{count} attachments", { count: attachmentCount })
                          }
                          className="tabular-nums inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]"
                        >
                          <Paperclip className="h-3 w-3" aria-hidden="true" />
                          {attachmentCount}
                        </span>
                      ) : null}
                      <span
                        className={`truncate ${
                          isBlankText
                            ? "text-[var(--ink-muted)]"
                            : "text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        {displayText}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <div className="hidden items-center gap-0.5 group-hover:inline-flex group-focus-within:inline-flex [@media(hover:none)]:inline-flex">
                        <button
                          type="button"
                          disabled={isBusy || prevRun === null}
                          onClick={() => prevRun && handleReorder(run.id, prevRun.id)}
                          aria-label={t("Move queued message up")}
                          className="inline-flex cursor-pointer items-center justify-center rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                        >
                          <ArrowUp className="h-3 w-3" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={isBusy || index >= queuedRuns.length - 1}
                          onClick={() =>
                            handleReorder(run.id, nextAfterNextRun ? nextAfterNextRun.id : null)
                          }
                          aria-label={t("Move queued message down")}
                          className="inline-flex cursor-pointer items-center justify-center rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                        >
                          <ArrowDown className="h-3 w-3" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setEditingRunId(run.id);
                            setEditText(queued.text);
                          }}
                          aria-label={t("Edit queued message")}
                          className="inline-flex cursor-pointer items-center justify-center rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                        >
                          <Pencil className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>
                      {activeRun ? (
                        promotion === "queue" ? null : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handlePromoteToSteer(run.id)}
                            aria-label={
                              promotion === "steer"
                                ? t("Promote queued message to steer")
                                : t("Interrupt & restart with queued message")
                            }
                            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] opacity-75 transition-opacity hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                          >
                            <CornerDownRight className="h-2.5 w-2.5" aria-hidden="true" />
                            {t(ACTION_LABEL[promotion])}
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleStart(run.id)}
                          aria-label={t("Start queued message now")}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs font-medium text-[var(--ink-secondary)] opacity-75 transition-opacity hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                        >
                          <Play className="h-2.5 w-2.5" aria-hidden="true" />
                          {t("Start")}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleCancel(run.id)}
                        aria-label={t("Cancel queued message")}
                        className="inline-flex cursor-pointer items-center justify-center rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] opacity-75 transition-opacity hover:bg-[var(--surface-hover)] hover:text-[var(--status-failed)] hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        {hasOverflow ? (
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={() => {
              if (isExpanded) {
                setEditingRunId(null);
                setExpandedForThreadId(null);
              } else {
                setExpandedForThreadId(threadId);
              }
            }}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-control)] px-2 py-0.5 text-2xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {isExpanded ? (
              <>
                <span>{t("Hide extra queued")}</span>
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              </>
            ) : (
              <>
                <span>{t("Show {count} more queued", { count: hiddenCount })}</span>
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
              </>
            )}
          </button>
        ) : null}
      </div>
    </section>
  );
}

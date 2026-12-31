import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireChatAttachment,
  WireOrchestrationV2UserMessageTurnItem,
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

import "../styles/hud-rail.css";
import "../styles/hud-workspace.css";
import { useT, type Translator } from "../i18n/index.ts";
import { IS_MAC, isImeKeyEvent, newClientId } from "../state/cockpitHelpers.ts";
import {
  ACTION_LABEL,
  queueActionsBlocked,
  queuedMessageAction,
  resolveQueuedMessage,
  queueCommand,
  queueDraftEmpty,
} from "../state/composerDispatch.ts";
import { beginDraftSubmission, endDraftSubmission } from "../state/boardFeedbackContext.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { selectActiveRun, selectQueuedRuns } from "../state/threadSync.ts";
import { HudTag } from "./commandRowShared.tsx";
import {
  MessageSenderLink,
  OpenThreadLink,
  ThreadJumpChips,
  ThreadWatchTag,
} from "./TimelineSourceThread.tsx";
import {
  displayWorkNotice,
  noticeThreadId,
  noticeThreadIds,
  threadWatchWakeGroup,
} from "./workNotice.ts";

const COLLAPSED_VISIBLE_QUEUE_COUNT = 2;

export interface QueueTrayProps {
  readonly threadId: string;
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
  const tTimeline = useT("timeline");
  const projection = useCockpitStore((state) => rootSession(state, threadId).projection);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);

  const [edit, setEdit] = useState<{ runId: string; text: string } | null>(null);
  const editText = edit?.text ?? "";
  const [busyRunIds, setBusyRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedForThreadId, setExpandedForThreadId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const hasBusyRun = busyRunIds.size > 0;
  const markRunBusy = (runId: string) =>
    setBusyRunIds((prev) => {
      if (prev.has(runId)) return prev;
      const next = new Set(prev);
      next.add(runId);
      return next;
    });
  const clearRunBusy = (runId: string) =>
    setBusyRunIds((prev) => {
      if (!prev.has(runId)) return prev;
      const next = new Set(prev);
      next.delete(runId);
      return next;
    });

  const queuedRuns = selectQueuedRuns(projection);
  const activeRun = selectActiveRun(projection);
  const queueOnly = useCockpitStore(
    (state) => !projection || queueActionsBlocked(state, projection, activeRun),
  );
  const draftEmpty = useCockpitStore(
    (state) => state.activeThreadId === threadId && queueDraftEmpty(state, threadId),
  );
  const isSplitPane = useCockpitStore(
    (state) => state.workspace.order.length > 1 && !state.workspace.focus,
  );
  if (queuedRuns.length === 0 || projection === null) return null;
  // The edited run can start or be cancelled elsewhere, which removes its form.
  const activeEdit = edit && queuedRuns.some((run) => run.id === edit.runId) ? edit : null;

  const collapsedVisibleCount = isSplitPane ? 1 : COLLAPSED_VISIBLE_QUEUE_COUNT;
  const isHeld = queuedRuns.some((run) => run.queueHeld === true && run.drainHeld !== true);
  const isDrainHeld = queuedRuns.some((run) => run.drainHeld === true);
  const hasOverflow = queuedRuns.length > collapsedVisibleCount;
  const isExpanded = hasOverflow && expandedForThreadId === threadId;
  const visibleRuns = isExpanded ? queuedRuns : queuedRuns.slice(0, collapsedVisibleCount);
  const hiddenCount = queuedRuns.length - collapsedVisibleCount;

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
    if (busyRunIds.has(runId)) return;
    markRunBusy(runId);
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
      .finally(() => clearRunBusy(runId));
  };

  const saveEdit = async (runId: string) => {
    const trimmed = editText.trim();
    if (trimmed.length === 0 || busyRunIds.has(runId)) return;
    markRunBusy(runId);
    setActionError(null);
    try {
      await dispatchCommand({
        type: "queued-run.edit",
        commandId: newClientId("cmd"),
        threadId,
        runId,
        text: trimmed,
      });
      setEdit((current) => (current === edit ? null : current));
    } catch (error: unknown) {
      setActionError(formatDispatchError(error));
    } finally {
      clearRunBusy(runId);
    }
  };

  const handleSaveEdit = (event: FormEvent<HTMLFormElement>, runId: string) => {
    event.preventDefault();
    void saveEdit(runId);
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, runId: string) => {
    if (event.key === "Escape" && !isImeKeyEvent(event)) {
      event.preventDefault();
      event.stopPropagation();
      setEdit(null);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !isImeKeyEvent(event)) {
      event.preventDefault();
      void saveEdit(runId);
    }
  };

  const handleSendNow = (
    runId: string,
    promotion: NonNullable<ReturnType<typeof queuedMessageAction>>,
  ) => {
    if (hasBusyRun) return;
    // The store can move on before React re-renders the button that was clicked.
    const state = useCockpitStore.getState();
    const live = rootSession(state, threadId).projection;
    const liveRun = live?.runs.find((run) => run.id === runId && run.status === "queued");
    if (!live || !liveRun) return;
    const liveActiveRun = selectActiveRun(live);
    if (
      liveActiveRun?.id !== activeRun?.id ||
      queueActionsBlocked(state, live, liveActiveRun) ||
      queuedMessageAction(live, liveActiveRun, liveRun, resolveQueuedMessage(live, liveRun)) !==
        promotion ||
      !beginDraftSubmission(threadId)
    )
      return;
    markRunBusy(runId);
    setActionError(null);
    void dispatchCommand({
      ...queueCommand(threadId, runId, liveActiveRun),
      commandId: newClientId("cmd"),
    })
      .catch((error: unknown) => {
        setActionError(formatDispatchError(error));
      })
      .finally(() => {
        endDraftSubmission(threadId);
        clearRunBusy(runId);
      });
  };

  const handleCancel = (runId: string) => {
    if (busyRunIds.has(runId)) return;
    markRunBusy(runId);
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
      .finally(() => clearRunBusy(runId));
  };

  return (
    <section
      data-queue-tray=""
      data-queue-shortcut-blocked={activeEdit || hasBusyRun ? "true" : undefined}
      aria-label={t("Queued messages")}
      className="flex min-h-0 shrink flex-col bg-[var(--surface-canvas)] px-4 pb-1.5"
    >
      <div className="hud-queue-cartridge hud-chamfer-sm mx-auto flex min-h-0 w-full max-w-[var(--stream-measure)] flex-col">
        <div className="hud-queue-head flex shrink-0 items-center justify-between gap-2 px-3 text-2xs">
          <span className="hud-queue-eyebrow">
            {t("Queued")} <span aria-hidden="true">/</span>{" "}
            <span className="tabular-nums font-mono">
              {String(queuedRuns.length).padStart(2, "0")}
            </span>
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
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--accent-primary)] px-2 py-0.5 text-2xs font-medium text-[var(--accent-primary-foreground)] transition-colors hover:bg-[var(--accent-primary-hover)]"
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
            className="flex items-center justify-between gap-2 border-t border-[var(--hairline-subtle)] bg-[var(--status-failed-surface)] px-3 py-1.5 text-2xs text-[var(--status-failed)]"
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
              ? "max-h-48 min-h-0 overflow-x-hidden overflow-y-auto"
              : "min-h-0 overflow-x-hidden overflow-y-auto"
          }
        >
          {visibleRuns.map((run, index) => {
            const queued = resolveQueuedMessage(projection, run);
            const promotion = queueOnly
              ? null
              : queuedMessageAction(projection, activeRun, run, queued);
            const shortcut =
              index === 0 && !isSplitPane && draftEmpty && !activeEdit && !hasBusyRun ? (
                <kbd aria-hidden="true" className="hidden font-mono text-2xs md:inline">
                  {IS_MAC ? "⌘↵" : "Ctrl+↵"}
                </kbd>
              ) : null;
            const attachmentCount = queued.attachments.length;
            const trimmedText = queued.text.trim();
            const noticeLabel = queued.notification
              ? displayWorkNotice(queued.notification, tTimeline)
              : null;
            const wakeGroup = queued.notification
              ? threadWatchWakeGroup(queued.notification)
              : null;
            const noticeThreads = queued.notification
              ? noticeThreadIds(queued.notification).filter((id) => id !== threadId)
              : [];
            const message =
              projection.messages.find((entry) => entry.id === run.userMessageId) ??
              projection.turnItems.find(
                (entry): entry is WireOrchestrationV2UserMessageTurnItem =>
                  entry.type === "user_message" && entry.messageId === run.userMessageId,
              );
            const fromOtherThread =
              (!queued.notification || noticeThreadId(queued.notification) === null) &&
              (message?.linkedSender !== undefined ||
                (message?.senderThreadId !== undefined && message.senderThreadId !== threadId));
            const isBlankText = noticeLabel === null && trimmedText.length === 0;
            const displayText =
              noticeLabel ??
              (isBlankText ? formatBlankQueuedMessageLabel(queued.attachments, t) : queued.text);
            const isEditing = activeEdit?.runId === run.id;
            const isBusy = busyRunIds.has(run.id);
            const prevRun = index > 0 ? queuedRuns[index - 1] : null;
            const nextAfterNextRun =
              index + 2 < queuedRuns.length ? (queuedRuns[index + 2] ?? null) : null;

            return (
              <li key={run.id} className="hud-queue-row group text-xs">
                {isEditing ? (
                  <form
                    onSubmit={(event) => handleSaveEdit(event, run.id)}
                    className="space-y-2 px-3 py-2"
                  >
                    <textarea
                      autoFocus
                      value={editText}
                      onChange={(event) => setEdit({ runId: run.id, text: event.target.value })}
                      onKeyDown={(event) => handleEditKeyDown(event, run.id)}
                      rows={2}
                      aria-label={t("Edit queued prompt")}
                      className="min-w-0 w-full resize-none overflow-x-hidden overflow-y-auto break-words rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEdit(null)}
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
                  <div className="flex min-h-[32px] items-stretch justify-between gap-2 pl-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2 py-1">
                      <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                        #{index + 1}
                      </span>
                      <span
                        aria-hidden="true"
                        className="font-mono text-2xs text-[var(--hairline-strong)]"
                      >
                        /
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
                      {queued.notification ? <ThreadWatchTag item={queued.notification} /> : null}
                      {wakeGroup !== null ? (
                        <span
                          data-watch-wake-group={wakeGroup}
                          title={tTimeline('Wake group "{name}"', { name: wakeGroup })}
                          className="watch-wake-group"
                        >
                          <HudTag tone="brand">
                            <span className="truncate">{wakeGroup}</span>
                          </HudTag>
                        </span>
                      ) : null}
                      <span
                        title={
                          noticeLabel !== null && trimmedText.length > 0 ? queued.text : undefined
                        }
                        className={`truncate ${
                          isBlankText
                            ? "text-[var(--ink-muted)]"
                            : "text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]"
                        }`}
                      >
                        {displayText}
                      </span>
                      {noticeThreads.length === 1 ? (
                        <OpenThreadLink threadId={noticeThreads[0]!} />
                      ) : message && fromOtherThread ? (
                        <span className="flex max-w-[40%] shrink-0">
                          <MessageSenderLink message={message} currentThreadId={threadId} />
                        </span>
                      ) : null}
                    </div>

                    <div className="hud-queue-actions flex shrink-0 items-stretch">
                      {queued.automatic ? null : (
                        <>
                          <button
                            type="button"
                            disabled={isBusy || prevRun === null}
                            onClick={() => prevRun && handleReorder(run.id, prevRun.id)}
                            aria-label={t("Move queued message up")}
                            className="hud-queue-blade"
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
                            className="hud-queue-blade"
                          >
                            <ArrowDown className="h-3 w-3" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setEdit({ runId: run.id, text: queued.text });
                            }}
                            aria-label={t("Edit queued message")}
                            className="hud-queue-blade"
                          >
                            <Pencil className="h-3 w-3" aria-hidden="true" />
                          </button>
                        </>
                      )}
                      {promotion !== null ? (
                        <button
                          type="button"
                          disabled={hasBusyRun}
                          onClick={() => handleSendNow(run.id, promotion)}
                          aria-label={
                            promotion === "start"
                              ? t("Start queued message now")
                              : promotion === "steer"
                                ? t("Promote queued message to steer")
                                : t("Interrupt & restart with queued message")
                          }
                          className="hud-queue-blade hud-queue-blade-steer"
                        >
                          {promotion === "start" ? (
                            <Play className="h-2.5 w-2.5" aria-hidden="true" />
                          ) : (
                            <CornerDownRight className="h-2.5 w-2.5" aria-hidden="true" />
                          )}
                          {promotion === "start" ? t("Start") : t(ACTION_LABEL[promotion])}
                          {shortcut}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleCancel(run.id)}
                        aria-label={t("Cancel queued message")}
                        className="hud-queue-blade hud-queue-blade-cancel"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
                {noticeThreads.length > 1 ? <ThreadJumpChips threadIds={noticeThreads} /> : null}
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
                setEdit(null);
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

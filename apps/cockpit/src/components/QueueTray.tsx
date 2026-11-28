import type { WireOrchestrationV2Run } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowDown, ArrowUp, CornerDownRight, Pencil, Play, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";

import { newClientId } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { selectActiveRun, selectQueuedRuns } from "../state/threadSync.ts";

const COLLAPSED_VISIBLE_QUEUE_COUNT = 2;

export interface QueueTrayProps {
  readonly threadId: string;
}

export function QueueTray({ threadId }: QueueTrayProps) {
  const projection = useCockpitStore((state) => state.activeThread.projection);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);

  const [editingRunId, setEditingRunId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busyRunId, setBusyRunId] = useState<string | null>(null);
  const [expandedForThreadId, setExpandedForThreadId] = useState<string | null>(null);

  const queuedRuns = selectQueuedRuns(projection);
  const activeRun = selectActiveRun(projection);
  if (queuedRuns.length === 0 || projection === null) return null;

  const isHeld = queuedRuns.some((run) => run.queueHeld === true);
  const hasOverflow = queuedRuns.length > COLLAPSED_VISIBLE_QUEUE_COUNT;
  const isExpanded = hasOverflow && expandedForThreadId === threadId;
  const visibleRuns = isExpanded ? queuedRuns : queuedRuns.slice(0, COLLAPSED_VISIBLE_QUEUE_COUNT);
  const hiddenCount = queuedRuns.length - COLLAPSED_VISIBLE_QUEUE_COUNT;

  const resolveQueuedText = (run: WireOrchestrationV2Run): string => {
    const msg = projection.messages.find((entry) => entry.id === run.userMessageId);
    if (msg) return msg.text;
    const item = projection.turnItems.find(
      (entry) => entry.type === "user_message" && entry.messageId === run.userMessageId,
    );
    return item && item.type === "user_message" ? item.text : "(queued message)";
  };

  const handleResumeQueue = () => {
    void dispatchCommand({
      type: "queue.resume",
      commandId: newClientId("cmd"),
      threadId,
    }).catch(() => undefined);
  };

  const handleReorder = (runId: string, beforeRunId: string | null) => {
    setBusyRunId(runId);
    void dispatchCommand({
      type: "queued-run.reorder",
      commandId: newClientId("cmd"),
      threadId,
      runId,
      beforeRunId,
    })
      .finally(() => setBusyRunId(null))
      .catch(() => undefined);
  };

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>, runId: string) => {
    event.preventDefault();
    const trimmed = editText.trim();
    if (trimmed.length === 0) return;
    setBusyRunId(runId);
    try {
      await dispatchCommand({
        type: "queued-run.edit",
        commandId: newClientId("cmd"),
        threadId,
        runId,
        text: trimmed,
      });
      setEditingRunId(null);
    } finally {
      setBusyRunId(null);
    }
  };

  const handlePromoteToSteer = (queuedRunId: string) => {
    if (!activeRun) return;
    setBusyRunId(queuedRunId);
    void dispatchCommand({
      type: "queued-message.promote-to-steer",
      commandId: newClientId("cmd"),
      threadId,
      queuedRunId,
      targetRunId: activeRun.id,
    })
      .finally(() => setBusyRunId(null))
      .catch(() => undefined);
  };

  const handleStart = (runId: string) => {
    setBusyRunId(runId);
    void dispatchCommand({
      type: "queued-run.start",
      commandId: newClientId("cmd"),
      threadId,
      runId,
    })
      .finally(() => setBusyRunId(null))
      .catch(() => undefined);
  };

  const handleCancel = (runId: string) => {
    setBusyRunId(runId);
    void dispatchCommand({
      type: "queued-run.cancel",
      commandId: newClientId("cmd"),
      threadId,
      runId,
    })
      .finally(() => setBusyRunId(null))
      .catch(() => undefined);
  };

  return (
    <section
      aria-label="Queued messages"
      className="shrink-0 bg-[var(--surface-canvas)] px-4 pb-1.5"
    >
      <div className="mx-auto w-full max-w-[var(--stream-measure)] space-y-1.5">
        <div className="flex items-center justify-between gap-2 px-1 text-[11px]">
          <span className="font-medium text-[var(--ink-muted)]">
            Queued · <span className="tabular-nums font-mono">{queuedRuns.length}</span>
          </span>
          {isHeld ? (
            <div className="flex items-center gap-2">
              <span className="text-[var(--status-needs-you)]">Queue paused</span>
              <button
                type="button"
                onClick={handleResumeQueue}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-primary-foreground)] transition-colors hover:bg-[var(--accent-primary-hover)]"
              >
                <Play className="h-2.5 w-2.5" aria-hidden="true" />
                Resume Queue
              </button>
            </div>
          ) : null}
        </div>

        <ul className={isExpanded ? "max-h-48 space-y-1.5 overflow-y-auto pr-0.5" : "space-y-1.5"}>
          {visibleRuns.map((run, index) => {
            const text = resolveQueuedText(run);
            const isEditing = editingRunId === run.id;
            const isBusy = busyRunId === run.id;
            const prevRun = index > 0 ? queuedRuns[index - 1] : null;
            const nextAfterNextRun =
              index + 2 < queuedRuns.length ? (queuedRuns[index + 2] ?? null) : null;

            return (
              <li
                key={run.id}
                className="group rounded-xl border border-dashed border-white/15 bg-white/[0.02] px-3 py-1.5 text-xs transition-colors hover:border-white/25"
              >
                {isEditing ? (
                  <form
                    onSubmit={(event) => void handleSaveEdit(event, run.id)}
                    className="space-y-2 py-0.5"
                  >
                    <textarea
                      value={editText}
                      onChange={(event) => setEditText(event.target.value)}
                      rows={2}
                      aria-label="Edit queued prompt"
                      className="w-full resize-none rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] focus:border-[var(--ring-focus)] focus:outline-none"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingRunId(null)}
                        className="cursor-pointer rounded-lg px-2.5 py-1 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isBusy || editText.trim().length === 0}
                        className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-primary-foreground)] hover:bg-[var(--accent-primary-hover)] disabled:opacity-40"
                      >
                        Save
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="tabular-nums shrink-0 font-mono text-[10px] text-[var(--ink-muted)]">
                        #{index + 1}
                      </span>
                      <span className="truncate text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]">
                        {text}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                      <button
                        type="button"
                        disabled={isBusy || prevRun === null}
                        onClick={() => prevRun && handleReorder(run.id, prevRun.id)}
                        aria-label="Move queued message up"
                        className="cursor-pointer rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                      >
                        <ArrowUp className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || index >= queuedRuns.length - 1}
                        onClick={() =>
                          handleReorder(run.id, nextAfterNextRun ? nextAfterNextRun.id : null)
                        }
                        aria-label="Move queued message down"
                        className="cursor-pointer rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30"
                      >
                        <ArrowDown className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          setEditingRunId(run.id);
                          setEditText(text);
                        }}
                        aria-label="Edit queued message"
                        className="cursor-pointer rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                      >
                        <Pencil className="h-3 w-3" aria-hidden="true" />
                      </button>
                      {activeRun ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handlePromoteToSteer(run.id)}
                          aria-label="Promote queued message to steer"
                          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                        >
                          <CornerDownRight className="h-2.5 w-2.5" aria-hidden="true" />
                          Steer
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleStart(run.id)}
                          aria-label="Start queued message now"
                          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                        >
                          <Play className="h-2.5 w-2.5" aria-hidden="true" />
                          Start
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleCancel(run.id)}
                        aria-label="Cancel queued message"
                        className="cursor-pointer rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--status-failed)] disabled:opacity-40"
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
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
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {isExpanded ? "Hide extra queued ▾" : `Show ${hiddenCount} more queued ▸`}
          </button>
        ) : null}
      </div>
    </section>
  );
}

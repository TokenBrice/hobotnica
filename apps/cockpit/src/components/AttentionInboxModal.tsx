import { useMemo, useRef, useState } from "react";
import { X } from "lucide-react";

import { deriveAttentionInbox } from "../state/attentionInbox.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { hasPausedDelegatedTask } from "../state/fleetReducer.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { hasPendingOperatorActions } from "../state/threadSync.ts";

const KIND_LABELS = {
  approval: "Approval",
  question: "Question",
  secret: "Secret",
  paused_task: "Paused task",
};

function attentionShortcutState() {
  const state = useCockpitStore.getState();
  if (
    state.authStatus !== "authenticated" ||
    state.attentionInboxOpen ||
    state.commandPaletteOpen ||
    state.settingsModalOpen ||
    state.addProjectModalOpen ||
    state.verifyGateDiffTarget !== null
  )
    return null;
  return state;
}

export function openAttentionInbox(): void {
  attentionShortcutState()?.setAttentionInboxOpen(true);
}

export function jumpToOldestAttention(): void {
  const state = attentionShortcutState();
  if (state === null) return;
  const oldest = deriveAttentionInbox(state.shell)[0];
  if (oldest) {
    state.jumpToAttention(oldest.destination, oldest.focus);
  } else if (
    state.activeThreadId !== null &&
    (hasPendingOperatorActions(state.activeThread.projection) ||
      hasPausedDelegatedTask(state, state.activeThreadId))
  ) {
    state.jumpToAttention(state.activeThreadId);
  }
}

export function AttentionInboxModal() {
  const shell = useCockpitStore((state) => state.shell);
  const rows = useMemo(() => deriveAttentionInbox(shell), [shell]);
  const dialog = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [stale, setStale] = useState(false);
  const close = () => useCockpitStore.getState().setAttentionInboxOpen(false);
  useRestoreFocus(true, closeButton);

  const openRow = (key: string) => {
    const state = useCockpitStore.getState();
    const row = deriveAttentionInbox(state.shell).find((candidate) => candidate.key === key);
    if (row) state.jumpToAttention(row.destination, row.focus);
    else {
      setStale(true);
      closeButton.current?.focus();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Attention Inbox"
        onKeyDown={(event) => handleModalFocusTrap(event, dialog.current)}
        className="flex w-full max-w-lg flex-col overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)]"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-4 py-3">
          <h2 className="text-sm font-semibold text-[var(--ink-primary)]">Attention Inbox</h2>
          <button
            ref={closeButton}
            type="button"
            onClick={close}
            aria-label="Close Attention Inbox"
            className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="max-h-[55vh] overflow-x-hidden overflow-y-auto p-1.5">
          {stale || rows.length === 0 ? (
            <p role="status" className="px-3 py-2 text-xs text-[var(--ink-muted)]">
              {stale ? "This item no longer needs attention." : "You’re all caught up."}
            </p>
          ) : null}
          <ul>
            {rows.map((row) => {
              const project = shell.projectsById[row.thread.projectId]?.title;
              return (
                <li key={row.key}>
                  <button
                    type="button"
                    onClick={() => openRow(row.key)}
                    className="block w-full cursor-pointer rounded-[var(--radius-control)] px-3 py-2 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <span className="block break-words text-xs font-medium text-[var(--ink-primary)]">
                      {row.label}
                    </span>
                    <span className="block truncate text-2xs text-[var(--ink-muted)]">
                      {[row.action && KIND_LABELS[row.action.kind], project, row.thread.title]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}

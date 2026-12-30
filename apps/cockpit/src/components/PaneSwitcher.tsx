import { useChangeBadge } from "./threadChanges.ts";
import { useT } from "../i18n/index.ts";
import { NEW_THREAD_DRAFT_KEY } from "../state/store/pendingLaunch.ts";
import { Columns2, Columns3, Maximize2, X } from "lucide-react";
import { useRef } from "react";

import type { ChatWorkspace, PaneId } from "../state/workspaceTypes.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";

function usePaneLabel(id: PaneId) {
  const t = useT("navigation");
  return useCockpitStore((state) => {
    if (id === null) return t("New thread");
    const thread = state.shell.threadsById[id];
    return thread
      ? (state.shell.projectsById[thread.projectId]?.title ?? t("Scratch")) +
          " / " +
          (thread.title || t("Untitled"))
      : t("Loading thread");
  });
}
function PaneTab({
  id,
  number,
  active,
}: {
  readonly id: PaneId;
  readonly number: number;
  readonly active: boolean;
}) {
  const t = useT("navigation");
  const select = useCockpitStore((state) => state.selectThread);
  const close = useCockpitStore((state) => state.closePane);
  const label = usePaneLabel(id);
  const change = useChangeBadge(id);
  const description = change ? label + " · " + change.description : label;
  return (
    <div
      data-pane-number={number}
      data-pane-active={active ? "true" : "false"}
      className="syn-pane-tab flex min-w-0 items-center"
    >
      <button
        type="button"
        title={description}
        className="syn-strip-btn min-w-0"
        aria-pressed={active}
        aria-label={t("Show pane {slot}, {title}", { slot: number, title: description })}
        onClick={() => select(id)}
      >
        <span aria-hidden="true" className="syn-pane-tab-slot">
          0{number}
        </span>
        <span aria-hidden="true" data-pane-cuts={number} className="pane-cuts">
          {[1, 2, 3].map((cut) => (
            <span key={cut} data-lit={cut <= number ? "true" : undefined} />
          ))}
        </span>
        <span className="truncate">{label}</span>
        {change ? (
          <span data-thread-changes={change.tone} aria-hidden="true">
            {change.count}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className="syn-strip-btn"
        aria-label={t("Close pane {slot}", { slot: number })}
        title={t("Close pane, keep thread")}
        onClick={() => close(id)}
      >
        <X size={13} />
      </button>
    </div>
  );
}

export function PaneSwitcher({
  workspace,
  activeId,
  visible,
  inWorkspace = true,
  onCount,
  onFocus,
}: {
  readonly workspace: ChatWorkspace;
  readonly activeId: PaneId;
  readonly visible: readonly PaneId[];
  readonly inWorkspace?: boolean;
  readonly onCount: (n: 2 | 3) => void;
  readonly onFocus: () => void;
}) {
  const t = useT("navigation");
  const showTabs =
    visible.length < workspace.order.length ||
    (workspace.order.includes(null) && workspace.order.length > 1);
  return (
    <>
      <div role="group" aria-label={t("Conversation layout")} className="syn-layout-picker">
        <button
          type="button"
          disabled={activeId === null}
          aria-label={t("Focus current chat")}
          title={t("Focus current chat")}
          onClick={onFocus}
          className="syn-strip-btn"
        >
          <Maximize2 size={14} />
          <span>{t("Focus")}</span>
        </button>
        <button
          type="button"
          className="syn-strip-btn"
          aria-pressed={
            inWorkspace && !workspace.focus && workspace.count === 2 && workspace.order.length >= 2
          }
          aria-label={t("Show two panes")}
          title={t("Show two panes")}
          onClick={() => onCount(2)}
        >
          <Columns2 size={15} />
          <span>{t("Two")}</span>
        </button>
        <button
          type="button"
          className="syn-strip-btn"
          aria-pressed={
            inWorkspace && !workspace.focus && workspace.count === 3 && workspace.order.length >= 3
          }
          aria-label={t("Show three panes")}
          title={t("Show three panes")}
          onClick={() => onCount(3)}
        >
          <Columns3 size={15} />
          <span>{t("Three")}</span>
        </button>
      </div>
      {showTabs ? (
        <div className="syn-pane-tabs" aria-label={t("Open conversations")}>
          {workspace.order.map((id, i) => (
            <PaneTab
              key={id ?? ""}
              id={id}
              number={i + 1}
              active={inWorkspace && activeId === id}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

function Option({ id, index }: { readonly id: PaneId; readonly index: number }) {
  const t = useT("navigation");
  const label = usePaneLabel(id);
  const replace = useCockpitStore((s) => s.replacePane);
  const draft = useCockpitStore((s) => s.draftsByThreadId[id ?? NEW_THREAD_DRAFT_KEY]);
  const slot = index + 1;
  return (
    <button
      type="button"
      data-pane-number={slot}
      onClick={() => replace(id)}
      className="night-replace-option flex w-full cursor-pointer items-center gap-3 p-3 text-left text-sm hover:bg-[var(--surface-hover)]"
    >
      <span className="night-replace-slot">
        <b>0{slot}</b>
        <span aria-hidden="true" data-pane-cuts={slot} className="pane-cuts">
          {[1, 2, 3].map((cut) => (
            <span key={cut} data-lit={cut <= slot ? "true" : undefined} />
          ))}
        </span>
      </span>
      <span className="min-w-0 flex-1 break-words">{label}</span>
      {draft?.text || draft?.attachments.length ? <span>{t("Draft")}</span> : null}
    </button>
  );
}

export function ReplacePaneDialog({ workspace }: { readonly workspace: ChatWorkspace }) {
  const t = useT("navigation");
  const ref = useRef<HTMLDivElement>(null);
  useRestoreFocus(true, ref);
  const dismiss = useCockpitStore((s) => s.dismissReplacement);
  const label = usePaneLabel(workspace.replacement?.threadId ?? null);
  return (
    <div
      className="fixed inset-0 z-[var(--z-modal)] grid place-items-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={t("Choose a pane to replace")}
        tabIndex={-1}
        onKeyDown={(event) => handleModalFocusTrap(event, ref.current)}
        className="max-h-full w-full max-w-md overflow-y-auto rounded-[var(--radius-card)] border border-[var(--hairline-strong)] bg-[var(--surface-panel)] p-5"
      >
        <h2 className="font-semibold">{t("Choose a pane to replace")}</h2>
        <p className="my-3 text-sm break-words text-[var(--ink-secondary)]">
          {t("Open {title}. Other runs and drafts stay intact.", { title: label })}
        </p>
        {workspace.order.map((id, i) => (
          <Option key={id ?? ""} id={id} index={i} />
        ))}
        <button
          type="button"
          className="mt-3 inline-flex h-8 cursor-pointer items-center rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-code)] px-3 font-mono text-xs uppercase tracking-[var(--hud-tracking)] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          onClick={dismiss}
        >
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}

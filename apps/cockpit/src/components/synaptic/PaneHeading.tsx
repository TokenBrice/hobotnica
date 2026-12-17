import { Maximize2, X } from "lucide-react";
import { type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useT } from "../../i18n/index.ts";
import { rootSession } from "../../state/chatWorkspace.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { ProjectFavicon } from "../ProjectFavicon.tsx";
import "../../styles/night-panes.css";

export function PaneHeading({
  threadId,
  projectId,
  slot,
  working,
  attention,
  onContextMenu,
  titleSlot,
  actionsSlot,
  children,
}: {
  readonly children?: ReactNode;
  readonly titleSlot?: ReactNode;
  readonly actionsSlot?: ReactNode;
  readonly onContextMenu?: ((event: ReactMouseEvent<HTMLElement>) => void) | undefined;
  readonly threadId: string;
  readonly projectId: string;
  readonly slot: number;
  readonly working: boolean;
  readonly attention: boolean;
}) {
  const t = useT("navigation");
  const project = useCockpitStore((s) => s.shell.projectsById[projectId]);
  const close = useCockpitStore((s) => s.closePane);
  const syncing = useCockpitStore((state) => {
    const pane = rootSession(state, threadId);
    return !pane.synchronized && pane.error === null;
  });
  const badgeStatus = syncing ? "Syncing" : attention ? "Needs you" : null;
  const badgeLabel =
    badgeStatus === "Syncing" ? t("Syncing") : badgeStatus === "Needs you" ? t("Needs you") : null;

  const focusPane = () => {
    const state = useCockpitStore.getState();
    if (state.activeThreadId !== threadId) state.selectThread(threadId);
    if (!state.workspace.focus) state.toggleFocus();
  };

  return (
    <header
      className="night-identity @container/header"
      data-pane-number={slot}
      data-working={working ? "true" : undefined}
      onContextMenu={onContextMenu}
    >
      <span className="night-slot" data-open-pane={slot}>
        <b>
          0{slot}
          {working && badgeStatus === null ? (
            <span aria-hidden="true" className="night-slot-dot" />
          ) : null}
        </b>
        <span aria-hidden="true" data-pane-cuts={slot} className="pane-cuts">
          {[1, 2, 3].map((cut) => (
            <span key={cut} data-lit={cut <= slot ? "true" : undefined} />
          ))}
        </span>
      </span>
      <span
        data-header-project-detail="favicon"
        className="inline-flex shrink-0 items-center"
        title={project?.title ?? t("Scratch")}
      >
        <ProjectFavicon
          project={project ?? null}
          title={project?.title ?? t("Scratch")}
          size="sm"
        />
      </span>
      {titleSlot ? <div className="night-title">{titleSlot}</div> : null}
      {children ? <div className="night-checkout">{children}</div> : null}
      {badgeStatus !== null && badgeLabel !== null ? (
        <span data-state={badgeStatus} className="night-state">
          {badgeLabel}
        </span>
      ) : null}
      {actionsSlot ? <div className="night-actions">{actionsSlot}</div> : null}
      <button
        type="button"
        data-pane-focus=""
        title={t("Focus pane {slot}", { slot })}
        aria-label={t("Focus pane {slot}", { slot })}
        onClick={focusPane}
      >
        <Maximize2 size={12} />
      </button>
      <button
        type="button"
        data-pane-close=""
        title={t("Close pane, keep thread")}
        aria-label={t("Close pane {slot}", { slot })}
        onClick={() => close(threadId)}
      >
        <X size={14} />
      </button>
    </header>
  );
}

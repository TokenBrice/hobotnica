import { useChangeBadge } from "../threadChanges.ts";
import { Maximize2, X } from "lucide-react";
import { memo, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useT } from "../../i18n/index.ts";
import { rootSession } from "../../state/chatWorkspace.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { ProjectFavicon } from "../ProjectFavicon.tsx";
import "../../styles/night-panes.css";

const filaments = Array.from(
  { length: 20 },
  (_, j) =>
    `M-186 ${25 - j} Q-125 ${105 - 2 * j} -74 ${30 - 0.9 * j} T-6 -3 Q52 ${-74 + j * 5} 130 ${-52 + j}`,
).join(" ");
const ticks = Array.from({ length: 60 }, (_, i) => {
  const angle = (i * Math.PI) / 30;
  const end = i % 5 === 0 ? 75 : 66;
  const point = (r: number) =>
    `${(r * Math.cos(angle)).toFixed(1)} ${(r * Math.sin(angle)).toFixed(1)}`;
  return `M${point(62)}L${point(end)}`;
}).join("");

const ProjectOrbit = memo(function ProjectOrbit({ slot }: { readonly slot: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 270 138"
      preserveAspectRatio="xMaxYMid slice"
      fill="none"
      stroke="currentColor"
      className="night-orbit"
    >
      <g transform={`translate(168 71) rotate(${(slot - 2) * 20})`}>
        <path d={ticks} strokeOpacity=".65" />
        <circle r={80} strokeDasharray="95 7" opacity=".35" />
        <circle r={59} strokeDasharray="74 8 2 6" opacity=".78" />
        <circle r={54} strokeDasharray="1 3" opacity=".76" />
        <circle r={38} strokeDasharray="17 5 29 4" strokeWidth={3} opacity=".4" />
        <circle r={33} strokeDasharray="90 10" opacity=".35" />
        <path d={filaments} strokeWidth=".72" opacity=".7" />
        <circle r={4} fill="currentColor" />
      </g>
    </svg>
  );
});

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
  const toggleFocus = useCockpitStore((s) => s.toggleFocus);
  const failed = useCockpitStore((s) => s.shell.threadsById[threadId]?.status === "failed");
  const syncing = useCockpitStore((state) => {
    const pane = rootSession(state, threadId);
    return !pane.synchronized && pane.error === null;
  });
  const badge = useChangeBadge(threadId);
  const change = !syncing && !failed && !attention ? badge : null;
  const status = syncing
    ? "Syncing"
    : attention
      ? "Needs you"
      : failed
        ? "Failed"
        : working
          ? "Working"
          : "Idle";
  const statusLabel = syncing
    ? t("Syncing")
    : attention
      ? t("Needs you")
      : failed
        ? t("Failed")
        : working
          ? t("Working")
          : t("Idle");
  return (
    <header
      className="night-identity @container/header"
      data-pane-number={slot}
      onContextMenu={onContextMenu}
    >
      <ProjectOrbit slot={slot} />
      <span className="night-slot" data-open-pane={slot}>
        <b>0{slot}</b>
        <span aria-hidden="true" data-pane-cuts={slot} className="pane-cuts">
          {[1, 2, 3].map((cut) => (
            <span key={cut} data-lit={cut <= slot ? "true" : undefined} />
          ))}
        </span>
      </span>
      <ProjectFavicon project={project ?? null} title={project?.title ?? t("Scratch")} size="sm" />
      <span className="night-project truncate" title={project?.title}>
        {project?.title ?? t("Scratch")}
      </span>
      {titleSlot ? <div className="night-title">{titleSlot}</div> : null}
      <div className="night-checkout">{children}</div>
      <span
        data-state={status}
        data-thread-changes={change?.tone}
        title={change ? statusLabel + " · " + change.description : undefined}
        className="night-state"
      >
        {change?.label ?? statusLabel}
      </span>
      {actionsSlot ? <div className="night-actions">{actionsSlot}</div> : null}
      <button
        type="button"
        title={t("Focus this chat")}
        aria-label={t("Focus pane {slot}", { slot })}
        onClick={toggleFocus}
      >
        <Maximize2 size={13} />
      </button>
      <button
        type="button"
        data-pane-close=""
        title={t("Close pane, keep thread")}
        aria-label={t("Close pane {slot}", { slot })}
        onClick={() => close(threadId)}
      >
        <X size={15} />
      </button>
    </header>
  );
}

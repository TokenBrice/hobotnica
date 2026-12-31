import type { WireOrchestrationV2ChiefOfStaffScope } from "@hobotnica/contracts/cockpitWireTypes";
import { ChevronDown, ChevronRight, Columns2 } from "lucide-react";
import { memo, useMemo, useRef, type KeyboardEvent, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";

import "../styles/cyber-hud.css";
import "../styles/cos-missions-strip.css";
import { useT, type Translator } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { compareIsoTimestamps } from "../state/valueHelpers.ts";
import {
  hasMissionActivity,
  missionAttention,
  missionsPanelId,
  openThread,
  reviewThreadAttention,
  selectChiefOfStaffMissions,
  summarizeMissions,
  type ChiefOfStaffMission,
} from "./chiefOfStaffMissions.ts";

export interface ChiefOfStaffMissionsStripProps {
  readonly threadId: string;
  readonly scope: WireOrchestrationV2ChiefOfStaffScope;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** The header pill, which takes focus when closing the strip leaves nothing to show. */
  readonly pillRef?: RefObject<HTMLButtonElement | null> | undefined;
}

type MissionState = ChiefOfStaffMission["status"]["kind"] | "settled";

function missionState(
  { group, status, thread }: ChiefOfStaffMission,
  visitedAt: string | undefined,
): MissionState {
  if (group === "settled") return "settled";
  // This window can know of a later visit than the shell row that still reads as unseen.
  const seen =
    status.kind === "done" &&
    visitedAt !== undefined &&
    thread.latestRunCompletedAt != null &&
    compareIsoTimestamps(thread.latestRunCompletedAt, visitedAt) <= 0;
  return seen ? "idle" : status.kind;
}

function missionStateLabel(state: MissionState, t: Translator): string {
  switch (state) {
    case "approval":
      return t("Approval");
    case "input":
      return t("Input");
    case "paused":
      return t("Paused");
    case "failed":
      return t("Failed");
    case "limited":
      return t("Limited");
    case "preparing":
      return t("Setting up");
    case "goal":
      return t("Goal");
    case "working":
      return t("Working");
    case "waiting":
      return t("Waiting");
    case "done":
      return t("Done");
    case "idle":
      return t("Idle");
    case "settled":
      return t("Settled");
  }
}

function MissionRow({
  mission,
  homeProjectId,
}: {
  readonly mission: ChiefOfStaffMission;
  /** The global Chief of Staff's own project; a mission elsewhere names its project. */
  readonly homeProjectId: string | null;
}) {
  const t = useT("navigation");
  const { projectId } = mission.thread;
  const projectTitle = useCockpitStore((state) =>
    homeProjectId === null || homeProjectId === projectId
      ? null
      : (state.shell.projectsById[projectId]?.title ?? t("Scratch")),
  );
  const visitedAt = useCockpitStore((state) => state.lastVisitedAtByThreadId[mission.id]);
  const state = missionState(mission, visitedAt);
  const title = mission.thread.title || t("Untitled thread");
  const attention = missionAttention(mission);
  return (
    <li data-mission={mission.id} data-state={state} className="cos-mission">
      <button
        type="button"
        data-mission-open=""
        title={t("Click to open {title}, Shift+click to open it beside this thread", { title })}
        onClick={(event) => openThread(mission.id, event)}
        className="cos-mission-open"
      >
        <span aria-hidden="true" className="cos-mission-led" />
        <span data-mission-state="" className="cos-mission-state">
          {missionStateLabel(state, t)}
        </span>
        <span className="cos-mission-title">{title}</span>
        {projectTitle !== null ? (
          <span data-mission-project="" className="cos-mission-project">
            {projectTitle}
          </span>
        ) : null}
        {mission.activeSubagentCount > 0 ? (
          <span
            data-mission-agents={mission.activeSubagentCount}
            title={t("{count} active subagents", { count: mission.activeSubagentCount })}
            className="cos-mission-agents"
          >
            {t("Agents")} {mission.activeSubagentCount}
          </span>
        ) : null}
      </button>
      {attention !== null ? (
        <button
          type="button"
          data-mission-review=""
          aria-label={t("Review {title}", { title })}
          onClick={() => reviewThreadAttention(mission.id, attention)}
          className="cos-mission-review"
        >
          {t("Review")}
        </button>
      ) : null}
      <button
        type="button"
        data-icon-only="true"
        data-mission-beside=""
        aria-label={t("Open {title} beside", { title })}
        title={t("Open beside")}
        onClick={() => openThread(mission.id, { shiftKey: true })}
        className="cos-mission-beside"
      >
        <Columns2 aria-hidden="true" className="h-3 w-3" />
      </button>
    </li>
  );
}

/** Missions a Chief of Staff launched. Hidden while all are quiet, unless the header pill opens it. */
export const ChiefOfStaffMissionsStrip = memo(function ChiefOfStaffMissionsStrip({
  threadId,
  scope,
  expanded,
  onToggle,
  pillRef,
}: ChiefOfStaffMissionsStripProps) {
  const t = useT("navigation");
  const missions = useCockpitStore(
    useShallow((state) => selectChiefOfStaffMissions(state, threadId)),
  );
  const homeProjectId = useCockpitStore((state) =>
    scope === "global" ? (state.shell.threadsById[threadId]?.projectId ?? null) : null,
  );
  const summary = useMemo(() => summarizeMissions(missions), [missions]);
  const toggleRef = useRef<HTMLButtonElement | null>(null);

  const lead = missions[0];
  const active = hasMissionActivity(summary);
  if (lead === undefined || (!active && !expanded)) return null;

  const { blockedCount, failedCount, liveCount } = summary;
  const heading = scope === "global" ? t("Global Missions") : t("Missions");
  const leadTitle = lead.thread.title || t("Untitled thread");
  const panelId = missionsPanelId(threadId);

  // Collapsing a quiet strip unmounts it, so focus goes back to the header pill.
  const collapse = () => {
    onToggle();
    (active ? toggleRef : pillRef)?.current?.focus();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.key !== "Escape" ||
      !expanded ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    collapse();
  };

  return (
    <section
      aria-label={heading}
      data-cos-missions-strip={scope}
      data-expanded={expanded ? "true" : "false"}
      data-tone={blockedCount > 0 ? "blocked" : failedCount > 0 ? "failed" : "live"}
      onKeyDown={handleKeyDown}
      className="syn-surface-rim cos-missions"
    >
      <button
        ref={toggleRef}
        type="button"
        data-missions-toggle=""
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        title={expanded ? t("Collapse missions") : t("Expand missions")}
        onClick={expanded ? collapse : onToggle}
        className="cos-missions-toggle"
      >
        <span className="cos-missions-eyebrow">{heading}</span>
        <span className="cos-missions-counts">
          {liveCount > 0 ? (
            <span data-count="live" className="cos-missions-count">
              {t("{count} LIVE", { count: liveCount })}
            </span>
          ) : null}
          {blockedCount > 0 ? (
            <span data-count="blocked" className="cos-missions-count">
              {t("{count} BLOCKED", { count: blockedCount })}
            </span>
          ) : null}
          {failedCount > 0 ? (
            <span data-count="failed" className="cos-missions-count">
              {t("{count} FAILED", { count: failedCount })}
            </span>
          ) : null}
        </span>
        <span
          data-missions-lead={lead.id}
          title={expanded ? undefined : leadTitle}
          className="cos-missions-lead"
        >
          {expanded ? null : leadTitle}
        </span>
        <span aria-hidden="true" className="cos-missions-chevron">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </span>
      </button>
      {expanded ? (
        <ol
          id={panelId}
          tabIndex={0}
          aria-label={t("Missions this Chief of Staff launched")}
          className="cos-missions-list"
        >
          {missions.map((mission) => (
            <MissionRow key={mission.id} mission={mission} homeProjectId={homeProjectId} />
          ))}
        </ol>
      ) : null}
    </section>
  );
});

import { useT, type Translator } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import type { WireSubagentActivityPhase } from "@hobotnica/contracts/cockpitWireTypes";
import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  type ReactNode,
  type RefObject,
} from "react";

import "../styles/hud-header.css";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { selectThreadFleet } from "../state/fleetReducer.ts";
import { Composer, type ComposerProps } from "./Composer.tsx";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { StreamHeader, type StreamHeaderProps } from "./StreamHeader.tsx";
import { Timeline, type TimelineProps } from "./Timeline.tsx";

const NeedsYouTray = retryableLazy(() =>
  import("./NeedsYouTray.tsx").then((mod) => ({ default: mod.NeedsYouTray })),
);
const QueueTray = retryableLazy(() =>
  import("./QueueTray.tsx").then((mod) => ({ default: mod.QueueTray })),
);
const WorktreeSetupStrip = retryableLazy(() =>
  import("./WorktreeSetupStrip.tsx").then((mod) => ({ default: mod.WorktreeSetupStrip })),
);

const LimitedThreadStrip = retryableLazy(() =>
  import("./LimitedThreadStrip.tsx").then((mod) => ({ default: mod.LimitedThreadStrip })),
);

const SynapticPlanStrip = retryableLazy(() =>
  import("./synaptic/SynapticPlanStrip.tsx").then((mod) => ({ default: mod.SynapticPlanStrip })),
);

export interface StreamColumnProps extends TimelineProps {
  readonly errorBanner: ReactNode;
  readonly hasNeedsYou: boolean;
  readonly fleetVisible: boolean;
  readonly showSynapticPlanStrip?: boolean | undefined;
  readonly pendingComposerFocusRef: RefObject<string | null>;
  readonly header: Omit<StreamHeaderProps, "fleetVisible">;
  readonly composer: Omit<ComposerProps, "draftKey" | "threadId">;
  /** Present when the Stage has no room inline and is closed; shows the compact live monitor. */
  readonly onOpenCompactStage?: (() => void) | undefined;
}

const MONITOR_PILL_LIMIT = 3;

function translatePhaseLabel(phase: WireSubagentActivityPhase, t: Translator): string {
  switch (phase) {
    case "awaiting_approval":
      return t("needs you");
    case "completed":
      return t("done");
    case "failed":
      return t("failed");
    case "interrupted":
      return t("stopped");
    case "starting":
      return t("starting");
    case "thinking":
      return t("thinking");
    case "tool_running":
      return t("tool");
  }
}

/** Narrow Synapse stand-in for the Stage: live seat count, what each seat runs, one click to open. */
function CompactLiveMonitor({
  threadId,
  onOpenStage,
}: {
  readonly threadId: string;
  readonly onOpenStage: () => void;
}) {
  const t = useT("navigation");
  const fleet = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const liveSeats = useMemo(() => fleet.filter((agent) => agent.isActive), [fleet]);
  if (liveSeats.length === 0) return null;
  const overflow = liveSeats.length - MONITOR_PILL_LIMIT;
  return (
    <section
      aria-label={t("Live seats monitor")}
      data-compact-live-monitor="true"
      className="hud-monitor"
    >
      <span className="hud-monitor-count" data-live-seat-count={liveSeats.length}>
        <span aria-hidden="true" className="hud-monitor-led" />
        {liveSeats.length === 1
          ? t("{count} LIVE SEAT", { count: liveSeats.length })
          : t("{count} LIVE SEATS", { count: liveSeats.length })}
      </span>
      <ul className="hud-monitor-pills">
        {liveSeats.slice(0, MONITOR_PILL_LIMIT).map((agent) => {
          const activity = agent.activeToolName ?? translatePhaseLabel(agent.phase, t);
          return (
            <li
              key={agent.key}
              className="hud-monitor-pill"
              data-phase={agent.phase}
              title={`${agent.title}: ${agent.currentActivityLabel ?? activity}`}
            >
              <span className="hud-monitor-pill-name">{agent.title}</span>
              <span className="hud-monitor-pill-tool">{activity}</span>
            </li>
          );
        })}
        {overflow > 0 ? <li className="hud-monitor-more">+{overflow}</li> : null}
      </ul>
      <button
        type="button"
        onClick={onOpenStage}
        aria-label={t("Open Synapse Stage")}
        className="hud-monitor-open hud-hdr-bracket"
      >
        {t("Open Stage")}
      </button>
    </section>
  );
}

export function StreamColumn({
  threadId,
  errorBanner,
  hasNeedsYou,
  fleetVisible,
  showSynapticPlanStrip = false,
  pendingComposerFocusRef,
  header,
  composer,
  onOpenCompactStage,
  ...timeline
}: StreamColumnProps) {
  const t = useT("navigation");
  const snapshot = useCockpitStore((state) => state.worktreeSetupByThreadId[threadId]);
  const worktreePath = useCockpitStore(
    (state) => rootSession(state, threadId).projection?.thread.worktreePath,
  );
  const worktreeSetup =
    snapshot?.worktreePath && worktreePath && snapshot.worktreePath !== worktreePath
      ? null
      : snapshot;
  const subscribeWorktreeSetup = useCockpitStore((state) => state.subscribeWorktreeSetup);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribe to the setup stream when opening an already running worktree
  useEffect(() => {
    if (worktreePath) subscribeWorktreeSetup(threadId, { existingOnly: true });
  }, [subscribeWorktreeSetup, threadId, worktreePath]);
  const retryableRun = useCockpitStore(
    (state) =>
      rootSession(state, threadId).projection?.runs.find(
        (run) =>
          run.workspacePreparation !== undefined &&
          (run.status === "failed" || run.status === "cancelled" || run.status === "preparing"),
      ) ?? null,
  );
  const hasQueuedRuns = useCockpitStore(
    (state) =>
      rootSession(state, threadId).projection?.runs.some((run) => run.status === "queued") ?? false,
  );
  const limited = useCockpitStore((state) => {
    const thread = state.shell.threadsById[threadId];
    return thread?.status === "failed" && thread.lastErrorClass === "usage_limit" ? thread : null;
  });
  const { textareaRef } = composer;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores requested composer focus once the lazy stream commits its textarea
  useLayoutEffect(() => {
    const targetThreadId = pendingComposerFocusRef.current;
    if (targetThreadId === threadId) {
      pendingComposerFocusRef.current = null;
      textareaRef.current?.focus();
    }
  }, [pendingComposerFocusRef, textareaRef, threadId]);

  return (
    <>
      <StreamHeader threadId={threadId} fleetVisible={fleetVisible} {...header} />
      {errorBanner}
      {worktreeSetup && (limited === null || worktreeSetup.phase === "running") ? (
        <PanelErrorBoundary panelName={t("Worktree Setup")} inline={true}>
          <Suspense fallback={null}>
            <WorktreeSetupStrip
              threadId={threadId}
              snapshot={worktreeSetup}
              retryableRun={retryableRun}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : limited ? (
        <PanelErrorBoundary panelName={t("Quota limit")} inline={true}>
          <Suspense fallback={null}>
            <LimitedThreadStrip
              key={limited.latestRunId}
              threadId={threadId}
              resetAt={limited.usageLimitResetAt}
            />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      {showSynapticPlanStrip ? (
        <PanelErrorBoundary panelName={t("Mission Plan")} inline={true}>
          <Suspense fallback={null}>
            <SynapticPlanStrip threadId={threadId} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      <Timeline
        key={`timeline:${threadId}`}
        threadId={threadId}
        fleetVisible={fleetVisible}
        hideRunControlBar={showSynapticPlanStrip}
        {...timeline}
      />
      {hasNeedsYou ? (
        <PanelErrorBoundary panelName={t("Needs You")} inline={true}>
          <Suspense fallback={null}>
            <NeedsYouTray threadId={threadId} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      {hasQueuedRuns ? (
        <PanelErrorBoundary panelName={t("Queued Messages")} inline={true}>
          <Suspense fallback={null}>
            <QueueTray threadId={threadId} />
          </Suspense>
        </PanelErrorBoundary>
      ) : null}
      {onOpenCompactStage ? (
        <CompactLiveMonitor threadId={threadId} onOpenStage={onOpenCompactStage} />
      ) : null}
      <Composer
        key={`composer:${threadId}`}
        draftKey={threadId}
        threadId={threadId}
        {...composer}
      />
    </>
  );
}

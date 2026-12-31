import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import { useT, type Translator } from "../i18n/index.ts";
import { rootSession } from "../state/chatWorkspace.ts";
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Columns2,
  MoreHorizontal,
  OctagonX,
  PanelLeft,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  Undo2,
} from "lucide-react";
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { formatCompactTokens, isImeKeyEvent, newClientId } from "../state/cockpitHelpers.ts";
import { useShallow } from "zustand/react/shallow";

import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  isNativeEditableContextTarget,
  openContextMenu,
  prefersNativeContextMenu,
  resolveContextMenuCoords,
  useIsContextMenuOpen,
  type ContextMenuItem,
  type OpenContextMenuOptions,
} from "../state/contextMenu.ts";
import { selectThreadFleet } from "../state/fleetReducer.ts";
import { useFleetChildShells } from "../state/useFleetChildShells.ts";
import { isThreadSettled } from "../state/shellReducer.ts";
import { resolveCouncilSeatKeys } from "../state/store/uiSlice.ts";
import { reportCommandFailure } from "../state/useThreadDispatch.ts";
import { summarizeFleet, type FleetSummaryCounts } from "../state/subagentFormat.ts";
import {
  selectActiveRun,
  selectContextWindowUsage,
  type ThreadContextWindowUsage,
} from "../state/threadSync.ts";
import { readViewportWidth, resolveEffectiveFleetOpen } from "../state/workspaceLayout.ts";
import { PaneHeading } from "./synaptic/PaneHeading.tsx";
import "../styles/hud-header.css";
import "../styles/hud-workspace.css";
import {
  missionsPanelId,
  NO_MISSION_SUMMARY,
  selectChiefOfStaffMissions,
  summarizeMissions,
  type ChiefOfStaffMissionSummary,
} from "./chiefOfStaffMissions.ts";
import { resolveContextMenuContent } from "./contextMenuBuilders.ts";
import { PanelErrorBoundary, retryableLazy } from "./PanelErrorBoundary.tsx";
import { ProjectFavicon } from "./ProjectFavicon.tsx";
import { HudLedMeter, type HudMeterTone } from "./synaptic/SynapticMeters.tsx";

const PullRequestPill = retryableLazy(() =>
  import("./PullRequestPill.tsx").then((mod) => ({ default: mod.PullRequestPill })),
);

const ContextBreakdownPopover = retryableLazy(() =>
  import("./ContextBreakdownPopover.tsx").then((mod) => ({
    default: mod.ContextBreakdownPopover,
  })),
);

/** Named after its trigger so the header can tell its own overflow menu is open. */
const OVERFLOW_MENU_LABEL = "Thread actions";

export interface StreamHeaderProps {
  readonly paneSlot?: number | undefined;
  readonly focusPaneSlot?: 1 | 2 | 3 | undefined;
  readonly paneWorking?: boolean;
  readonly paneAttention?: boolean;
  readonly threadId?: string;
  readonly isHalfTile?: boolean | undefined;
  readonly fleetVisible?: boolean | undefined;
  readonly inspectorVisible?: boolean | undefined;
  /** Fleet and Inspector share one inline Synapse Stage, so the Fleet toggle closes both. */
  readonly synapseStageInline?: boolean | undefined;
  readonly showNavToggle?: boolean | undefined;
  readonly isSidebarCollapsed?: boolean | undefined;
  readonly onOpenNav?: (() => void) | undefined;
  /**
   * Synapse fuses this header into the shell topbar: an element portals the controls into it,
   * `null` waits for the slot to mount, and `undefined` renders the standalone header row.
   */
  readonly topbarSlot?: HTMLElement | null | undefined;
  /** Whether the missions strip under this header is open. Without it the header tracks its own. */
  readonly missionsExpanded?: boolean | undefined;
  readonly onToggleMissions?: (() => void) | undefined;
  readonly missionsPillRef?: RefObject<HTMLButtonElement | null> | undefined;
}

const FLEET_TONE_DOT_COLOR: Readonly<Record<FleetSummaryCounts["worstTone"], string>> = {
  needs_you: "var(--status-needs-you)",
  failed: "var(--status-failed)",
  working: "var(--status-working)",
  success: "var(--status-success)",
  muted: "var(--ink-muted)",
};

function formatContextBreakdownTitle(usage: ThreadContextWindowUsage, t: Translator): string {
  const parts: string[] = [
    usage.maxTokens !== null
      ? t("Context: {used} / {max} tokens", {
          used: usage.usedTokens.toLocaleString(),
          max: usage.maxTokens.toLocaleString(),
        })
      : t("Context: {used} tokens", {
          used: usage.usedTokens.toLocaleString(),
        }),
  ];
  if (usage.percent !== null) {
    parts.push(`${Math.round(usage.percent)}%`);
  }
  if (usage.inputTokens !== undefined) {
    parts.push(t("Input: {value}", { value: usage.inputTokens.toLocaleString() }));
  }
  if (usage.outputTokens !== undefined) {
    parts.push(t("Output: {value}", { value: usage.outputTokens.toLocaleString() }));
  }
  if (usage.cachedInputTokens !== undefined) {
    parts.push(t("Cached: {value}", { value: usage.cachedInputTokens.toLocaleString() }));
  }
  if (usage.autoCompactThreshold !== undefined) {
    parts.push(t("Auto-compact: {value}", { value: usage.autoCompactThreshold.toLocaleString() }));
  }
  return parts.join(" | ");
}

function MissionsPill({
  panelId,
  summary,
  expanded,
  onToggle,
  buttonRef,
}: {
  /** The open missions panel. While it is closed, no element has its id. */
  readonly panelId: string | undefined;
  readonly summary: ChiefOfStaffMissionSummary;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly buttonRef: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const t = useT("navigation");
  const { blockedCount, failedCount, liveCount, watchingCount, totalCount } = summary;
  const segments = [
    { tone: "cyan", count: liveCount, label: t("{count} LIVE", { count: liveCount }) },
    { tone: "warn", count: blockedCount, label: t("{count} BLOCKED", { count: blockedCount }) },
    { tone: "fail", count: failedCount, label: t("{count} FAILED", { count: failedCount }) },
    { tone: "brand", count: watchingCount, label: t("{count} WATCHING", { count: watchingCount }) },
  ].filter(({ count }) => count > 0);
  if (segments.length === 0) {
    segments.push({
      tone: "muted",
      count: totalCount,
      label: t(totalCount === 1 ? "{count} mission" : "{count} missions", { count: totalCount }),
    });
  }
  const tone = ["warn", "fail", "cyan", "brand", "muted"].find((candidate) =>
    segments.some((segment) => segment.tone === candidate),
  );
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <button
      ref={buttonRef}
      type="button"
      data-cos-missions-pill="true"
      data-tone={tone}
      aria-expanded={expanded}
      aria-controls={panelId}
      aria-label={t("Missions: {summary}", {
        summary: segments.map(({ label }) => label).join(" · "),
      })}
      title={
        expanded
          ? t("Hide the missions this Chief of Staff launched or watches")
          : t("Show the missions this Chief of Staff launched or watches")
      }
      onClick={onToggle}
      className="hud-stamp hud-tag hud-cos-pill"
    >
      {segments.map((segment, index) => (
        <span
          key={segment.tone}
          data-segment-tone={segment.tone}
          data-short={segment.count}
          // Narrow headers keep only the segment that set the pill's tone.
          data-secondary={segment.tone === tone ? undefined : "true"}
          className="hud-cos-segment"
        >
          {index > 0 ? (
            <span aria-hidden="true" className="hud-cos-separator">
              {" · "}
            </span>
          ) : null}
          {segment.label}
        </span>
      ))}
      <Chevron aria-hidden="true" className="hud-cos-chevron" />
    </button>
  );
}

export const StreamHeader = memo(function StreamHeader({
  threadId,
  paneSlot,
  focusPaneSlot,
  paneWorking = false,
  paneAttention = false,
  fleetVisible,
  inspectorVisible,
  synapseStageInline = false,
  showNavToggle = false,
  isSidebarCollapsed = false,
  onOpenNav,
  topbarSlot,
  missionsExpanded,
  onToggleMissions,
  missionsPillRef,
}: StreamHeaderProps = {}) {
  const t = useT("navigation");
  const tCommon = useT("common");
  const overflowMenuLabel = t("Thread actions");
  const connectionState = useCockpitStore((state) => state.connectionState);
  const activeThreadId = useCockpitStore((state) => threadId ?? state.activeThreadId);
  const thread = useCockpitStore(
    useShallow((state) => {
      const shellThread = activeThreadId ? state.shell.threadsById[activeThreadId] : null;
      const current = rootSession(state, activeThreadId).projection?.thread ?? shellThread;
      if (!current) return null;
      return {
        id: current.id,
        title: current.title,
        branch: current.branch,
        projectId: current.projectId,
        worktreePath: current.worktreePath,
        settled: isThreadSettled(current),
        chiefOfStaffScope: current.chiefOfStaffScope ?? null,
        launchedByThreadId: current.launchedByThreadId ?? null,
        stopRequested:
          shellThread?.latestRunStopRequested === true ||
          ("latestRunStopRequested" in current && current.latestRunStopRequested === true),
        pullRequestThread:
          current.pullRequests?.length || current.linkedPullRequest || current.branchPullRequest
            ? current
            : null,
      };
    }),
  );
  const project = useCockpitStore((state) =>
    thread ? (state.shell.projectsById[thread.projectId] ?? null) : null,
  );
  const launchedByThreadId = thread?.launchedByThreadId ?? null;
  // `null` only for a deleted launcher. One this client has not loaded has no title but still opens.
  const launcherTitle = useCockpitStore((state) => {
    const launcher = launchedByThreadId ? state.shell.threadsById[launchedByThreadId] : undefined;
    return launcher?.deletedAt != null ? null : (launcher?.title ?? "");
  });
  const chiefThreadId = thread !== null && thread.chiefOfStaffScope !== null ? thread.id : null;
  const missions = useCockpitStore(
    useShallow((state) =>
      chiefThreadId === null
        ? NO_MISSION_SUMMARY
        : summarizeMissions(selectChiefOfStaffMissions(state, chiefThreadId)),
    ),
  );
  const activeRunId = useCockpitStore(
    (state) => selectActiveRun(rootSession(state, activeThreadId).projection)?.id ?? null,
  );
  const contextUsage = useCockpitStore(
    useShallow((state) => selectContextWindowUsage(rootSession(state, activeThreadId).projection)),
  );
  const fleetAgents = useCockpitStore((state) => selectThreadFleet(state, activeThreadId));
  const threadsById = useFleetChildShells(fleetAgents);
  const compareCandidateCount = useCockpitStore((state) =>
    activeThreadId ? resolveCouncilSeatKeys(state, activeThreadId).length : 0,
  );
  const fleetOpen = useCockpitStore((state) =>
    activeThreadId === null ? undefined : state.fleetOpenByThreadId[activeThreadId],
  );
  const effectiveInspectorVisible = useCockpitStore(
    (state) => inspectorVisible ?? state.inspectedChild.target !== null,
  );
  const compareOpen = useCockpitStore((state) => state.compareOpen);
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const stopRun = useCockpitStore((state) => state.stopRun);
  const stopping = useCockpitStore(
    (state) => activeRunId !== null && state.pendingStops.get(activeRunId) === "force",
  );
  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const setActiveLens = useCockpitStore((state) => state.setActiveLens);
  const returnToInterruptedWork = useCockpitStore((state) => state.returnToInterruptedWork);
  const returnLabel = useCockpitStore((state) => {
    const point = state.activeThreadId === activeThreadId ? state.attentionReturnPoint : null;
    if (point === null) return null;
    if (point.compare) return t("Return to Council");
    if (point.threadId === null) return t("Return to draft");
    const title = state.shell.threadsById[point.threadId]?.title;
    return title ? t("Return to {title}", { title }) : t("Return to interrupted thread");
  });
  const listVcsRefs = useCockpitStore((state) => state.listVcsRefs);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [contextPopoverThreadId, setContextPopoverThreadId] = useState<string | null>(null);
  const [ownMissionsThreadId, setOwnMissionsThreadId] = useState<string | null>(null);
  const [observedCheckout, setObservedCheckout] = useState<{
    readonly cwd: string;
    readonly branch: string | null;
    readonly isRepo: boolean;
  } | null>(null);

  const menuWasOpenOnPressRef = useRef(false);
  const originChipRef = useRef<HTMLSpanElement | null>(null);
  const fleetToggleRef = useRef<HTMLButtonElement | null>(null);
  const compareToggleRef = useRef<HTMLButtonElement | null>(null);
  const contextContainerRef = useRef<HTMLDivElement | null>(null);
  const contextTriggerRef = useRef<HTMLButtonElement | null>(null);
  const titleButtonRef = useRef<HTMLButtonElement | null>(null);
  const committedRef = useRef(false);
  const restoreTitleFocusRef = useRef(false);

  const menuOpen = useIsContextMenuOpen(
    (payload) =>
      (payload.kind === "thread" && payload.threadId === activeThreadId) ||
      (payload.kind === "custom" &&
        (payload.label === overflowMenuLabel || payload.label === OVERFLOW_MENU_LABEL)),
  );
  const contextPopoverOpen = activeThreadId !== null && contextPopoverThreadId === activeThreadId;

  const runLedger = useCockpitStore((state) =>
    contextPopoverOpen ? rootSession(state, activeThreadId).projection?.runLedger : undefined,
  );

  const closeContextPopover = useCallback((options?: { readonly restoreFocus?: boolean }) => {
    setContextPopoverThreadId(null);
    if (options?.restoreFocus) {
      contextTriggerRef.current?.focus();
    }
  }, []);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- restores keyboard focus to the title button after cancelling inline title edit via Escape
  useEffect(() => {
    if (!editingTitle && restoreTitleFocusRef.current) {
      restoreTitleFocusRef.current = false;
      titleButtonRef.current?.focus();
    }
  }, [editingTitle]);

  const cwd = thread ? (thread.worktreePath ?? project?.workspaceRoot ?? null) : null;
  const showPullRequest = thread?.pullRequestThread != null;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- reads the live Git checkout for PR drift against the recorded branch; re-reads after each run and reconnect
  useEffect(() => {
    if (!showPullRequest || cwd === null || connectionState !== "connected") return;
    let cancelled = false;
    void listVcsRefs(cwd, { refKind: "local", limit: 1 })
      .then((result) => {
        if (cancelled) return;
        const ref = result.refs[0];
        // An unborn HEAD lists no refs, so only a listed non-current ref means detached.
        if (result.isRepo && ref === undefined) {
          setObservedCheckout(null);
          return;
        }
        setObservedCheckout({
          cwd,
          branch: ref?.current === true ? ref.name : null,
          isRepo: result.isRepo,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a run that starts or ends can move the checkout
  }, [showPullRequest, cwd, activeRunId, connectionState, listVcsRefs]);

  const fleetSummary = useMemo(
    () => summarizeFleet(fleetAgents, threadsById),
    [fleetAgents, threadsById],
  );

  const fused = topbarSlot !== undefined;
  const globalNeedsYouCount = useCockpitStore((state) =>
    !fused && showNavToggle && onOpenNav ? state.globalNeedsYouCount : 0,
  );
  if (!activeThreadId || !thread || topbarSlot === null) return null;

  const { settled, stopRequested, chiefOfStaffScope } = thread;
  const originTitle = launcherTitle || tCommon("Chief of Staff");
  const originLabel = tCommon("From {title}", { title: originTitle });
  const totalAgentCount = fleetSummary.total;
  const activeAgentCount = fleetSummary.running + fleetSummary.queued + fleetSummary.needsYou;

  const effectiveFleetVisible =
    fleetVisible ?? resolveEffectiveFleetOpen(readViewportWidth(), totalAgentCount, fleetOpen);

  const handleToggleFleet = () => {
    if (synapseStageInline && effectiveFleetVisible) {
      setFleetRailOpen(activeThreadId, false);
      inspectSubagent(null);
      return;
    }
    if (!effectiveFleetVisible && effectiveInspectorVisible) {
      inspectSubagent(null);
      setFleetRailOpen(activeThreadId, true);
      return;
    }
    setFleetRailOpen(activeThreadId, !effectiveFleetVisible);
  };

  const handleToggleCompare = () => {
    if (!compareOpen && compareCandidateCount < 2) return;
    setCompareOpen(!compareOpen);
  };

  const startEditingTitle = () => {
    committedRef.current = false;
    restoreTitleFocusRef.current = false;
    setTitleDraft(thread.title);
    setEditingTitle(true);
  };

  const commitTitle = (event?: FormEvent) => {
    event?.preventDefault();
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed.length === 0 || trimmed === thread.title) return;
    void dispatchCommand({
      type: "thread.metadata.update",
      commandId: newClientId("cmd"),
      threadId: thread.id,
      title: trimmed,
    }).catch((error: unknown) => reportCommandFailure("rename thread", error));
  };

  const handleToggleSettle = () => {
    void dispatchCommand(
      settled
        ? {
            type: "thread.unsettle",
            commandId: newClientId("cmd"),
            threadId: thread.id,
            reason: "user",
          }
        : {
            type: "thread.settle",
            commandId: newClientId("cmd"),
            threadId: thread.id,
          },
    ).catch((error: unknown) =>
      reportCommandFailure(settled ? "move thread to active" : "settle thread", error),
    );
  };

  const openThreadMenu = (x: number, y: number, options?: OpenContextMenuOptions) => {
    openContextMenu(
      x,
      y,
      { kind: "thread", threadId: thread.id, onRename: startEditingTitle },
      options,
    );
  };

  const openLauncher = (beside: boolean) => {
    if (launchedByThreadId === null) return;
    const state = useCockpitStore.getState();
    if (beside) state.openThreadBeside(launchedByThreadId);
    else state.selectThread(launchedByThreadId);
  };

  // Narrow slots hide secondary actions with container queries; the overflow menu lists the ones
  // the layout hid at the moment it opens.
  const collapsedHeaderActions = (): ReadonlyArray<ContextMenuItem> => {
    const hidden = (element: HTMLElement | null) =>
      element !== null && globalThis.getComputedStyle?.(element).display === "none";
    const items: ContextMenuItem[] = [];
    if (launcherTitle !== null && hidden(originChipRef.current)) {
      items.push({
        kind: "action",
        id: "header-origin",
        label: tCommon("Open thread {title}", { title: originTitle }),
        onSelect: () => openLauncher(false),
      });
    }
    if (hidden(fleetToggleRef.current)) {
      items.push({
        kind: "action",
        id: "header-fleet",
        label: effectiveFleetVisible ? t("Hide Fleet") : t("Show Fleet"),
        shortcut: SHORTCUT.fleet,
        onSelect: handleToggleFleet,
      });
    }
    if (hidden(compareToggleRef.current)) {
      items.push({
        kind: "action",
        id: "header-compare",
        label: compareOpen ? t("Close Council Compare") : t("Council Compare"),
        shortcut: SHORTCUT.council,
        onSelect: handleToggleCompare,
      });
    }
    return items;
  };

  const openOverflowMenu = (x: number, y: number, options: OpenContextMenuOptions) => {
    const collapsed = collapsedHeaderActions();
    if (collapsed.length === 0) {
      openThreadMenu(x, y, options);
      return;
    }
    const threadMenu = resolveContextMenuContent({
      kind: "thread",
      threadId: thread.id,
      onRename: startEditingTitle,
    });
    openContextMenu(
      x,
      y,
      {
        kind: "custom",
        label: overflowMenuLabel,
        items: [...collapsed, { kind: "separator", id: "sep-header-actions" }, ...threadMenu.items],
      },
      options,
    );
  };

  const handleHeaderContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (prefersNativeContextMenu(event) || isNativeEditableContextTarget(event.target)) return;
    event.preventDefault();
    const { x, y } = resolveContextMenuCoords(
      event,
      event.target instanceof Element ? event.target : event.currentTarget,
    );
    openThreadMenu(x, y);
  };

  const contextCritical =
    contextUsage !== null && contextUsage.percent !== null && contextUsage.percent >= 92;
  const contextWarn =
    contextUsage !== null &&
    ((contextUsage.percent !== null && contextUsage.percent >= 80) ||
      (contextUsage.autoCompactThreshold !== undefined &&
        contextUsage.usedTokens >= contextUsage.autoCompactThreshold));
  const contextTone: HudMeterTone = contextCritical ? "critical" : contextWarn ? "warn" : "default";
  const contextMaxTokens =
    contextUsage !== null && contextUsage.maxTokens !== null && contextUsage.maxTokens > 0
      ? contextUsage.maxTokens
      : null;
  // An unknown window renders a hollow track with the raw count instead of a fabricated fill.
  const contextMeterPercent = contextMaxTokens === null ? null : (contextUsage?.percent ?? null);
  const contextCachedPercent =
    contextMaxTokens !== null && contextUsage?.cachedInputTokens !== undefined
      ? (contextUsage.cachedInputTokens / contextMaxTokens) * 100
      : null;
  const contextThresholdPercent =
    contextMaxTokens !== null && contextUsage?.autoCompactThreshold !== undefined
      ? (contextUsage.autoCompactThreshold / contextMaxTokens) * 100
      : null;
  const contextPercentRounded =
    contextUsage !== null && contextUsage.percent !== null
      ? Math.round(contextUsage.percent)
      : null;

  const observed =
    observedCheckout?.cwd === cwd && observedCheckout.isRepo ? observedCheckout : null;
  const checkoutDrift =
    thread.branch !== null && observed !== null && observed.branch !== thread.branch;

  const displayTitle = thread.title || t("Untitled thread");

  const fleetNeedsYouTint =
    totalAgentCount > 0 && fleetSummary.worstTone === "needs_you" && !effectiveFleetVisible;
  const showFleetToggle = totalAgentCount > 0 || effectiveFleetVisible;

  const checkout = thread.pullRequestThread ? (
    <PanelErrorBoundary panelName={t("Pull Requests")} inline={true}>
      <Suspense fallback={null}>
        <PullRequestPill thread={thread.pullRequestThread} checkoutDrift={checkoutDrift} />
      </Suspense>
    </PanelErrorBoundary>
  ) : null;

  const titleCluster = (
    <>
      {editingTitle ? (
        <form onSubmit={commitTitle} className="hud-hdr-title flex-1">
          <input
            type="text"
            autoFocus
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={() => commitTitle()}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !isImeKeyEvent(event)) {
                event.preventDefault();
                event.stopPropagation();
                committedRef.current = true;
                restoreTitleFocusRef.current = true;
                setTitleDraft(thread.title);
                setEditingTitle(false);
              }
            }}
            aria-label={t("Thread title")}
            className="w-full rounded-[var(--radius-control)] border border-[var(--hairline-focus)] bg-[var(--surface-panel)] px-2 py-0.5 text-sm font-medium tracking-[-0.01em] text-[var(--ink-primary)] focus:outline-none"
          />
        </form>
      ) : (
        <div className="hud-hdr-title group/title flex flex-1 items-center gap-1">
          <button
            ref={titleButtonRef}
            type="button"
            onDoubleClick={startEditingTitle}
            title={displayTitle}
            aria-label={t("Thread title: {title}", { title: displayTitle })}
            className="min-w-0 max-w-full cursor-default truncate rounded-[var(--radius-control)] px-1 py-0.5 text-left text-sm font-medium tracking-[-0.01em] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
          >
            {displayTitle}
          </button>
          <button
            type="button"
            onClick={startEditingTitle}
            aria-label={t("Rename thread")}
            className="hidden size-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] group-focus-within/title:inline-flex group-hover/title:inline-flex hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:inline-flex [@media(hover:none)]:inline-flex"
          >
            <Pencil className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {chiefOfStaffScope !== null ? (
        <span
          data-cos-badge={chiefOfStaffScope}
          data-short={chiefOfStaffScope === "global" ? t("G CoS") : tCommon("CoS")}
          data-tone="brand"
          title={
            chiefOfStaffScope === "global"
              ? tCommon("Global Chief of Staff")
              : tCommon("Project Chief of Staff")
          }
          className="hud-stamp hud-tag"
        >
          {chiefOfStaffScope === "global" ? tCommon("Global CoS") : tCommon("CoS")}
        </span>
      ) : null}

      {missions.totalCount > 0 ? (
        <MissionsPill
          panelId={missionsExpanded === true ? missionsPanelId(thread.id) : undefined}
          summary={missions}
          expanded={missionsExpanded ?? ownMissionsThreadId === thread.id}
          onToggle={
            onToggleMissions ??
            (() => setOwnMissionsThreadId((open) => (open === thread.id ? null : thread.id)))
          }
          buttonRef={missionsPillRef}
        />
      ) : null}

      {launchedByThreadId !== null ? (
        <span ref={originChipRef} data-origin-chip={launchedByThreadId} className="hud-hdr-origin">
          {launcherTitle !== null ? (
            <button
              type="button"
              data-tone="brand"
              title={tCommon("Click to open {title}, Shift+click to open it beside this thread", {
                title: originTitle,
              })}
              onClick={(event) => openLauncher(event.shiftKey)}
              className="hud-stamp hud-tag"
            >
              <span className="truncate">{originLabel}</span>
            </button>
          ) : (
            <span
              data-tone="muted"
              title={tCommon("The thread that launched this one is no longer available")}
              className="hud-stamp hud-tag"
            >
              <span className="truncate">{originLabel}</span>
            </span>
          )}
        </span>
      ) : null}

      {settled ? (
        <span
          data-settled-chip="true"
          className="inline-flex h-5 shrink-0 items-center rounded-[var(--radius-chip)] border border-[var(--hairline-subtle)] px-1.5 text-2xs font-medium text-[var(--ink-muted)]"
        >
          {t("Settled")}
        </span>
      ) : null}

      {returnLabel !== null ? (
        <button
          type="button"
          onClick={returnToInterruptedWork}
          aria-label={returnLabel}
          title={`${returnLabel} (${SHORTCUT.back})`}
          className="inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-full px-2 text-2xs font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <Undo2 className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="hidden truncate @[480px]/header:inline">{returnLabel}</span>
        </button>
      ) : null}
    </>
  );

  const actionsCluster = (
    <div className="flex shrink-0 flex-nowrap items-center gap-1">
      {contextUsage !== null ? (
        <div ref={contextContainerRef} className="relative shrink-0">
          <button
            ref={contextTriggerRef}
            type="button"
            onClick={() =>
              setContextPopoverThreadId((prev) => (prev === activeThreadId ? null : activeThreadId))
            }
            aria-haspopup="dialog"
            aria-expanded={contextPopoverOpen}
            title={formatContextBreakdownTitle(contextUsage, t)}
            aria-label={t("Context window {tokens} tokens used", {
              tokens: formatCompactTokens(contextUsage.usedTokens),
            })}
            data-context-instrument-tone={contextTone}
            className={`hud-hdr-bracket inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2 text-xs tabular-nums transition-colors ${
              contextPopoverOpen
                ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                : contextCritical
                  ? "bg-[var(--status-failed-surface)] text-[var(--status-failed)] hover:bg-[var(--status-failed)]/20"
                  : contextWarn
                    ? "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
                    : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            }`}
          >
            <span
              data-context-instrument="full"
              className="hidden items-center gap-1.5 @[760px]/header:inline-flex"
            >
              <HudLedMeter
                percent={contextMeterPercent}
                cachedPercent={contextCachedPercent}
                thresholdPercent={contextThresholdPercent}
                segments={24}
                width={96}
                height={12}
                tone={contextTone}
                ariaLabel={t("Context window usage")}
              />
              <span className="font-mono text-2xs">
                {formatCompactTokens(contextUsage.usedTokens)}
                {contextUsage.maxTokens !== null
                  ? `/${formatCompactTokens(contextUsage.maxTokens)}`
                  : ""}
              </span>
            </span>
            <span
              data-context-instrument="micro"
              className="inline-flex items-center gap-1 @[760px]/header:hidden"
            >
              <HudLedMeter
                percent={contextMeterPercent}
                cachedPercent={contextCachedPercent}
                thresholdPercent={contextThresholdPercent}
                segments={10}
                width={40}
                height={10}
                tone={contextTone}
                ariaLabel={t("Context window usage")}
                className="hud-hdr-tight"
              />
              <span
                data-context-warn-badge={contextWarn ? "true" : undefined}
                className="inline-flex items-center gap-1 font-mono text-2xs font-medium"
              >
                {contextPercentRounded !== null ? (
                  `${contextPercentRounded}%`
                ) : (
                  <>
                    {contextWarn ? (
                      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    ) : null}
                    <span>
                      {Number.isFinite(contextUsage.usedTokens) && contextUsage.usedTokens > 0
                        ? formatCompactTokens(contextUsage.usedTokens)
                        : contextWarn
                          ? t("Warn")
                          : "0"}
                    </span>
                  </>
                )}
              </span>
            </span>
          </button>

          {contextPopoverOpen ? (
            <PanelErrorBoundary
              panelName={t("Context Window")}
              inline={true}
              onDismiss={() => closeContextPopover()}
            >
              <Suspense fallback={null}>
                <ContextBreakdownPopover
                  usage={contextUsage}
                  runLedger={runLedger}
                  containerRef={contextContainerRef}
                  onClose={closeContextPopover}
                />
              </Suspense>
            </PanelErrorBoundary>
          ) : null}
        </div>
      ) : null}

      {showFleetToggle ? (
        <button
          ref={fleetToggleRef}
          type="button"
          onClick={handleToggleFleet}
          aria-label={t("Toggle Fleet Rail ({keys})", { keys: SHORTCUT.fleet })}
          title={t("{total} total in thread, {active} active ({keys})", {
            keys: SHORTCUT.fleet,
            total: totalAgentCount,
            active: activeAgentCount,
          })}
          aria-pressed={effectiveFleetVisible}
          className={`hud-hdr-bracket hud-hdr-tight inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-control)] text-xs transition-colors ${
            totalAgentCount > 0 ? "px-2" : "w-7"
          } ${
            effectiveFleetVisible
              ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
              : fleetNeedsYouTint
                ? "bg-[var(--status-needs-you-surface)] font-medium text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
                : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <PanelRight className="h-3.5 w-3.5 shrink-0" />
          {totalAgentCount > 0 ? (
            <>
              <span className="hud-hdr-label hidden @[560px]/header:inline">{t("Fleet")}</span>
              <span
                data-fleet-status-dot={fleetSummary.worstTone}
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: FLEET_TONE_DOT_COLOR[fleetSummary.worstTone] }}
              />
              <span className="tabular-nums font-mono text-2xs">
                {activeAgentCount > 0 ? `${activeAgentCount}/${totalAgentCount}` : totalAgentCount}
              </span>
            </>
          ) : null}
        </button>
      ) : null}

      {!synapseStageInline && (compareCandidateCount >= 2 || compareOpen) ? (
        <button
          ref={compareToggleRef}
          type="button"
          onClick={handleToggleCompare}
          title={t("Toggle Council Compare ({keys})", { keys: SHORTCUT.council })}
          aria-label={t("Toggle Council Compare ({keys})", { keys: SHORTCUT.council })}
          aria-pressed={compareOpen}
          className={`hud-hdr-bracket hud-hdr-fold inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-2 text-xs ${
            compareOpen
              ? "bg-[var(--surface-active)] font-medium text-[var(--ink-primary)]"
              : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <Columns2 className="h-3.5 w-3.5 shrink-0" />
          <span className="hud-hdr-compare hidden @[480px]/header:inline">{t("Compare")}</span>
        </button>
      ) : null}

      {activeRunId !== null && stopRequested ? (
        <button
          type="button"
          disabled={stopping === true}
          onClick={() => void stopRun(thread.id, activeRunId, "force")}
          aria-label={t("Force stop thread")}
          data-urgent-stop="true"
          className="hud-hdr-bracket hud-hdr-urgent inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] border border-[var(--status-failed)]/35 bg-[var(--status-failed-surface)] px-2 text-xs font-medium text-[var(--status-failed)] hover:bg-[var(--status-failed)]/20 disabled:opacity-50"
        >
          <OctagonX className="h-3.5 w-3.5 shrink-0" />
          <span className="hud-hdr-stop-label">
            {stopping ? t("Stopping...") : t("Force stop")}
          </span>
        </button>
      ) : null}

      <button
        type="button"
        onClick={handleToggleSettle}
        aria-label={settled ? t("Move thread to active") : t("Settle thread")}
        title={settled ? t("Move to active") : t("Settle")}
        className="hidden size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] @[920px]/header:inline-flex"
      >
        {settled ? <ArchiveRestore className="h-3.5 w-3.5" /> : <Archive className="h-3.5 w-3.5" />}
      </button>

      <button
        type="button"
        onPointerDown={() => {
          menuWasOpenOnPressRef.current = menuOpen;
        }}
        onPointerCancel={() => {
          menuWasOpenOnPressRef.current = false;
        }}
        onClick={(event) => {
          const menuWasOpenOnPress = menuWasOpenOnPressRef.current;
          menuWasOpenOnPressRef.current = false;
          // The menu's outside-press handler already closed it; a second press must not reopen.
          // Keyboard activation (detail 0) never follows that press, so it always opens.
          if (event.detail !== 0 && menuWasOpenOnPress) return;
          const rect = event.currentTarget.getBoundingClientRect();
          openOverflowMenu(rect.right, rect.bottom + 6, {
            returnFocusTo: event.currentTarget,
            align: "end",
          });
        }}
        aria-label={overflowMenuLabel}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        className={`hud-hdr-bracket inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] ${
          menuOpen
            ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
            : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        }`}
      >
        <MoreHorizontal className="h-4 w-4" />
      </button>
    </div>
  );

  const row = (
    <div className="flex h-full w-full flex-nowrap items-center justify-between gap-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {showNavToggle && onOpenNav ? (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onOpenNav}
              aria-label={t("Open navigation")}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {isSidebarCollapsed ? (
                <PanelLeftOpen className="h-4 w-4" />
              ) : (
                <PanelLeft className="h-4 w-4" />
              )}
            </button>
            {/* The fused topbar already carries the shell Needs You badge. */}
            {globalNeedsYouCount > 0 && !fused ? (
              <button
                type="button"
                onClick={() => setActiveLens("triage")}
                data-collapsed-needs-you-badge="true"
                aria-label={t("Open Attention Inbox ({count})", { count: globalNeedsYouCount })}
                className="tabular-nums inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[var(--status-needs-you-surface)] px-2 font-mono text-2xs font-medium text-[var(--status-needs-you)] hover:bg-[var(--status-needs-you)]/20"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--status-needs-you)]"
                />
                <span>{globalNeedsYouCount}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {fused && focusPaneSlot !== undefined ? (
          <span
            data-focus-pane-slot={focusPaneSlot}
            data-pane-number={focusPaneSlot}
            title={t("Open in pane {slot}", { slot: focusPaneSlot })}
            className="night-focus-slot"
          >
            <b>0{focusPaneSlot}</b>
            <span aria-hidden="true" data-pane-cuts={focusPaneSlot} className="pane-cuts">
              {[1, 2, 3].map((cut) => (
                <span key={cut} data-lit={cut <= focusPaneSlot ? "true" : undefined} />
              ))}
            </span>
          </span>
        ) : null}

        <span
          data-header-project-detail="favicon"
          className="hud-hdr-tight inline-flex shrink-0 items-center"
          title={project ? `${project.title} · ${project.workspaceRoot}` : t("Scratch")}
        >
          <ProjectFavicon project={project} title={project?.title ?? t("Scratch")} size="sm" />
        </span>

        {titleCluster}
        {checkout}
      </div>

      {actionsCluster}
    </div>
  );

  if (fused) {
    return createPortal(
      <div
        role="group"
        aria-label={t("Mission controls")}
        data-fused-stream-header="true"
        data-pane-number={focusPaneSlot}
        onContextMenu={handleHeaderContextMenu}
        className="hud-hdr-fused @container/header"
      >
        {row}
      </div>,
      topbarSlot,
    );
  }

  if (paneSlot !== undefined) {
    return (
      <PaneHeading
        threadId={activeThreadId}
        projectId={thread.projectId}
        slot={paneSlot}
        working={paneWorking}
        attention={paneAttention}
        onContextMenu={handleHeaderContextMenu}
        titleSlot={titleCluster}
        actionsSlot={actionsCluster}
      >
        {checkout}
      </PaneHeading>
    );
  }

  return (
    <header
      onContextMenu={handleHeaderContextMenu}
      className="h-[var(--topbar-height)] shrink-0 border-b border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-3.5 @container/header"
    >
      {row}
    </header>
  );
});

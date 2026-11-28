import type {
  WireClaudeVilleFocusStatus,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Columns2,
  ExternalLink,
  FolderGit2,
  GitBranch,
  MoreHorizontal,
  Pin,
  Square,
  X,
} from "lucide-react";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import { formatCompactTokens, resolvePreferredEditor } from "../state/cockpitHelpers.ts";
import { useCockpitStore, type StopWaveResult } from "../state/cockpitStore.ts";
import {
  groupFleetAgentsByWave,
  resolveCompareCandidateKeys,
  selectFleetAgentsForThread,
  type FleetAgentEntry,
  type FleetFilterMode,
} from "../state/fleetReducer.ts";
import {
  QUOTA_WARNING_COLOR,
  resolveProviderVisualMeta,
  summarizeProviderQuota,
} from "../state/providerOptions.ts";
import { selectActiveRun, selectContextWindowUsage } from "../state/threadSync.ts";
import { RIGHT_PANEL_OVERLAY_BREAKPOINT_PX, readViewportWidth } from "../state/workspaceLayout.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

export interface FleetRailProps {
  readonly threadId: string;
  readonly railRef?: RefObject<HTMLElement | null> | undefined;
}

const EMPTY_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const CV_FEEDBACK_DURATION_MS = 2_400;

interface WaveStopFailureBanner {
  readonly stoppedCount: number;
  readonly totalCount: number;
  readonly failed: StopWaveResult["failed"];
}

function formatModelEffort(agent: FleetAgentEntry): string | null {
  if (agent.model && agent.effort) return `${agent.model} · ${agent.effort}`;
  if (agent.model) return agent.model;
  if (agent.effort) return agent.effort;
  return null;
}

function normalizeForDedupe(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function resolveActivitySummary(agent: FleetAgentEntry): string | null {
  const normalizedTitle = normalizeForDedupe(agent.title);
  const candidates: Array<string | null> = [];
  if (agent.activeToolName && agent.currentActivityLabel) {
    candidates.push(
      agent.currentActivityLabel.includes(agent.activeToolName)
        ? agent.currentActivityLabel
        : `${agent.activeToolName} · ${agent.currentActivityLabel}`,
    );
  }
  candidates.push(agent.activeToolName, agent.currentActivityLabel, agent.latestSnippet);

  for (const candidate of candidates) {
    if (!candidate) continue;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    if (normalizeForDedupe(trimmed) === normalizedTitle) continue;
    return trimmed;
  }
  return null;
}

function resolveFirstPendingRequestId(
  agent: FleetAgentEntry,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): string | null {
  for (const action of agent.pendingActions) {
    if (action.requestId) return action.requestId;
  }
  if (agent.childThreadId !== null) {
    const shellPendingId = threadsById[agent.childThreadId]?.pendingRuntimeRequest?.id;
    if (shellPendingId) return shellPendingId;
  }
  for (const action of agent.pendingActions) {
    if (action.turnItemId) return action.turnItemId;
  }
  return null;
}

function resolveSubagentRunId(
  agent: FleetAgentEntry,
  projection: WireOrchestrationV2ThreadProjection | null,
  shellThread: WireOrchestrationV2ThreadShell | null,
): string | null {
  if (agent.runId) return agent.runId;
  const marker = agent.waveId.indexOf(":wave-");
  if (marker > 0) return agent.waveId.slice(0, marker);
  if (projection !== null && projection.thread.id === agent.owningThreadId) {
    const activeRun = selectActiveRun(projection);
    if (activeRun !== null) return activeRun.id;
    const latestRun = projection.runs.at(-1);
    if (latestRun !== undefined) return latestRun.id;
  }
  return shellThread?.activeRunId ?? shellThread?.latestRunId ?? null;
}

function labelForClaudeVilleStatus(status: WireClaudeVilleFocusStatus): string {
  switch (status) {
    case "focused":
      return "Focused";
    case "unreachable":
      return "Offline";
    case "rejected":
      return "Rejected";
  }
}

const FleetAgentRow = memo(function FleetAgentRow({
  threadId,
  agent,
  isInspected,
  isPinned,
  resolvedRunId,
  pendingRequestId,
  onInspect,
  onReview,
  onTogglePin,
}: {
  readonly threadId: string;
  readonly agent: FleetAgentEntry;
  readonly isInspected: boolean;
  readonly isPinned: boolean;
  readonly resolvedRunId: string | null;
  readonly pendingRequestId: string | null;
  readonly onInspect: (agent: FleetAgentEntry) => void;
  readonly onReview: (childKey: string, requestId: string | null) => void;
  readonly onTogglePin: (key: string) => void;
}) {
  const stopSubagent = useCockpitStore((state) => state.stopSubagent);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);

  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [cvBusy, setCvBusy] = useState(false);
  const [cvFeedback, setCvFeedback] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const cvTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuListRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending ClaudeVille status feedback timer on unmount
  useEffect(() => {
    return () => {
      if (cvTimerRef.current !== null) {
        clearTimeout(cvTimerRef.current);
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the row action menu on outside pointerdown or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && menuContainerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    globalThis.document?.addEventListener("pointerdown", handlePointerDown);
    globalThis.document?.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.document?.removeEventListener("pointerdown", handlePointerDown);
      globalThis.document?.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  const provider = agent.providerDriver || agent.providerInstanceId;
  const providerMeta = resolveProviderVisualMeta(provider);
  const modelEffort = formatModelEffort(agent);
  const activitySummary = resolveActivitySummary(agent);
  const needsAttention = agent.pendingActionCount > 0 || agent.phase === "awaiting_approval";
  const planProgress = agent.planProgress;
  const planPercent =
    planProgress && planProgress.total > 0
      ? Math.min(100, Math.max(0, Math.round((planProgress.completed / planProgress.total) * 100)))
      : 0;

  const statusDotClass = needsAttention
    ? "bg-[var(--status-needs-you)]"
    : agent.isFailed
      ? "bg-[var(--status-failed)]"
      : agent.isActive
        ? "bg-[var(--status-working)]"
        : "bg-[var(--status-success)]";

  const activeSubline = agent.isActive
    ? [modelEffort, activitySummary].filter((part): part is string => Boolean(part)).join(" · ")
    : "";

  const showCvFeedback = (message: string) => {
    setCvFeedback(message);
    if (cvTimerRef.current !== null) {
      clearTimeout(cvTimerRef.current);
    }
    cvTimerRef.current = setTimeout(() => {
      setCvFeedback(null);
      cvTimerRef.current = null;
    }, CV_FEEDBACK_DURATION_MS);
  };

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    try {
      await stopSubagent(threadId, {
        subagentId: agent.subagentId,
        childThreadId: agent.childThreadId,
        runId: resolvedRunId,
      });
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  };

  const handleFocusClaudeVille = async () => {
    if (cvBusy) return;
    setCvBusy(true);
    try {
      const result = await focusInClaudeVille({
        threadId: agent.childThreadId ?? agent.owningThreadId,
        subagentId: agent.subagentId,
        ...(agent.nativeSessionId ? { nativeSessionId: agent.nativeSessionId } : {}),
        ...(agent.providerDriver ? { provider: agent.providerDriver } : {}),
      });
      showCvFeedback(labelForClaudeVilleStatus(result.status));
    } catch {
      showCvFeedback("Offline");
    } finally {
      setCvBusy(false);
    }
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuListRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    if (items.length === 0) return;
    const currentIdx = items.findIndex((item) => item === globalThis.document?.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIdx + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const hasSubline =
    needsAttention ||
    planProgress !== null ||
    activeSubline.length > 0 ||
    cvFeedback !== null ||
    stopError !== null;

  return (
    <div
      data-fleet-agent-key={agent.key}
      className={`group/row relative flex items-stretch gap-2 rounded-lg px-2 py-1.5 ${
        isInspected ? "bg-[var(--surface-active)]" : "hover:bg-[var(--surface-hover)]"
      }`}
    >
      <span
        aria-hidden="true"
        data-provider-bar={providerMeta.key}
        className="my-1 w-[2px] shrink-0 rounded-full"
        style={{ backgroundColor: providerMeta.colorVar }}
      />

      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex h-6 min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => onInspect(agent)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus:outline-none"
          >
            <span
              className="relative inline-flex shrink-0 items-center"
              aria-label={providerMeta.label}
            >
              <ProviderIcon provider={provider} size={15} colored />
              <span
                aria-hidden="true"
                className={`absolute -right-0.5 -bottom-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-[var(--surface-rail)] ${statusDotClass}`}
              />
            </span>
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ink-primary)]/90">
              {agent.title}
            </span>
            {isPinned ? (
              <Pin
                aria-label="Pinned for compare"
                className="h-2.5 w-2.5 shrink-0 text-[var(--ink-secondary)]"
              />
            ) : null}
            {agent.origin === "provider_native" ? (
              <span className="shrink-0 text-[10px] text-[var(--ink-muted)]">Native</span>
            ) : null}
          </button>

          <div className="flex shrink-0 items-center gap-0.5">
            <ElapsedTimer
              startedAtMs={agent.startedAtMs}
              completedAtMs={agent.completedAtMs}
              format="compact"
              className="mr-0.5 font-mono text-[11px] text-[var(--ink-muted)]"
            />

            {agent.isActive ? (
              <button
                type="button"
                disabled={stopping}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleStop();
                }}
                aria-label={stopping ? "Stopping agent" : `Stop ${agent.title}`}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] focus-visible:opacity-100 disabled:opacity-40"
              >
                <Square className="h-3 w-3" />
                <span className="sr-only">{stopping ? "Stopping..." : "Stop"}</span>
              </button>
            ) : null}

            <div ref={menuContainerRef} className="relative shrink-0">
              <button
                ref={menuTriggerRef}
                type="button"
                aria-label={`Card actions for ${agent.title}`}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuOpen((prev) => !prev);
                }}
                className={`inline-flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)] focus-visible:opacity-100 ${
                  menuOpen
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)] opacity-100"
                    : "text-[var(--ink-muted)] opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100"
                }`}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>

              {menuOpen ? (
                <div
                  ref={menuListRef}
                  role="menu"
                  aria-label={`${agent.title} actions`}
                  onKeyDown={handleMenuKeyDown}
                  className="absolute top-full right-0 z-30 mt-1 min-w-[180px] rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={(event) => {
                      event.stopPropagation();
                      onTogglePin(agent.key);
                      setMenuOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] focus:outline-none"
                  >
                    <Pin className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]" />
                    <span>{isPinned ? "Unpin from compare" : "Pin for compare"}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={cvBusy}
                    onClick={(event) => {
                      event.stopPropagation();
                      setMenuOpen(false);
                      void handleFocusClaudeVille();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] focus:outline-none disabled:opacity-50"
                  >
                    <ExternalLink className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]" />
                    <span>Open in ClaudeVille</span>
                  </button>

                  {agent.isActive ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={stopping}
                      onClick={(event) => {
                        event.stopPropagation();
                        setMenuOpen(false);
                        void handleStop();
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[var(--status-failed)] hover:bg-[var(--status-failed-surface)] focus:bg-[var(--status-failed-surface)] focus:outline-none disabled:opacity-50"
                    >
                      <Square className="h-3 w-3 shrink-0" />
                      <span>{stopping ? "Stopping..." : "Stop agent"}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </div>

        {hasSubline ? (
          <div className="space-y-1 pl-6">
            {needsAttention ? (
              <div>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onReview(agent.key, pendingRequestId);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--status-needs-you)] hover:opacity-90"
                >
                  <AlertTriangle className="h-2.5 w-2.5" />
                  Review
                </button>
              </div>
            ) : null}

            {planProgress ? (
              <div className="flex min-w-0 items-center gap-2 text-[11px]">
                <div className="h-[2px] w-14 shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)]">
                  <div
                    className="h-full rounded-full bg-[var(--status-working)]"
                    style={{ width: `${planPercent}%` }}
                  />
                </div>
                <span className="tabular-nums shrink-0 font-mono text-[10.5px] text-[var(--ink-secondary)]">
                  {planProgress.completed}/{planProgress.total}
                </span>
                {planProgress.currentStep ? (
                  <span className="min-w-0 truncate text-[var(--ink-muted)]">
                    · {planProgress.currentStep}
                  </span>
                ) : null}
              </div>
            ) : null}

            {activeSubline.length > 0 ? (
              <p className="truncate text-[11px] text-[var(--ink-muted)]">{activeSubline}</p>
            ) : null}

            {cvFeedback ? (
              <p role="status" className="font-mono text-[10.5px] text-[var(--ink-muted)]">
                ClaudeVille: {cvFeedback}
              </p>
            ) : null}

            {stopError ? (
              <p role="alert" className="break-words text-[10.5px] text-[var(--status-failed)]">
                {stopError}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});

export function FleetRail({ threadId, railRef }: FleetRailProps) {
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const subagentsCache = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId] ?? null,
  );
  const projection = useCockpitStore((state) =>
    state.activeThread.threadId === threadId ? state.activeThread.projection : null,
  );
  const shellThreadsById = useCockpitStore((state) => state.shell.threadsById);
  const projectsById = useCockpitStore((state) => state.shell.projectsById);
  const providers = useCockpitStore((state) => state.providers);
  const availableEditors = useCockpitStore((state) => state.serverConfig.config?.availableEditors);
  const shellThread = shellThreadsById[threadId] ?? null;
  const inspectedKey = useCockpitStore((state) => state.inspectedChild.target?.key ?? null);
  const highlightedWaveId = useCockpitStore((state) => state.highlightedWaveId);
  const pinnedKeys = useCockpitStore(
    (state) => state.pinnedCompareKeysByThreadId[threadId] ?? EMPTY_STRINGS,
  );

  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const togglePinForCompare = useCockpitStore((state) => state.togglePinForCompare);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const requestFocusNeedsYou = useCockpitStore((state) => state.requestFocusNeedsYou);
  const stopSubagentWave = useCockpitStore((state) => state.stopSubagentWave);
  const loadThreadSubagents = useCockpitStore((state) => state.loadThreadSubagents);
  const openInEditor = useCockpitStore((state) => state.openInEditor);

  const [filterSelection, setFilterSelection] = useState<{
    readonly mode: FleetFilterMode;
    readonly forHighlightId: string | null;
  }>({ mode: "all", forHighlightId: null });
  const [expandedOverrides, setExpandedOverrides] = useState<
    Readonly<Record<string, { readonly expanded: boolean; readonly forHighlightId: string | null }>>
  >({});
  const [stoppingWaveIds, setStoppingWaveIds] = useState<Readonly<Record<string, boolean>>>({});
  const [waveFailuresById, setWaveFailuresById] = useState<
    Readonly<Record<string, WaveStopFailureBanner>>
  >({});

  const waveHeaderRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const allAgents = useMemo(
    () =>
      selectFleetAgentsForThread({
        threadId,
        telemetryByKey: subagentTelemetryByKey,
        summaries: subagentsCache?.entries ?? EMPTY_SUMMARIES,
        projection,
      }),
    [projection, subagentTelemetryByKey, subagentsCache?.entries, threadId],
  );

  const activeCount = useMemo(
    () => allAgents.reduce((count, agent) => count + (agent.isActive ? 1 : 0), 0),
    [allAgents],
  );
  const failedCount = useMemo(
    () => allAgents.reduce((count, agent) => count + (agent.isFailed ? 1 : 0), 0),
    [allAgents],
  );

  const rawWaves = useMemo(
    () => groupFleetAgentsByWave(allAgents, filterSelection.mode),
    [allAgents, filterSelection.mode],
  );
  const highlightedExistsInAll =
    highlightedWaveId !== null && allAgents.some((agent) => agent.waveId === highlightedWaveId);
  const revealHighlightedWave =
    highlightedExistsInAll &&
    filterSelection.forHighlightId !== highlightedWaveId &&
    !rawWaves.some((wave) => wave.waveId === highlightedWaveId);
  const filter: FleetFilterMode = revealHighlightedWave ? "all" : filterSelection.mode;
  const waves = useMemo(
    () => (revealHighlightedWave ? groupFleetAgentsByWave(allAgents, "all") : rawWaves),
    [allAgents, rawWaves, revealHighlightedWave],
  );

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);
  const validPinnedCount = useMemo(() => {
    const validKeys = new Set(allAgents.map((agent) => agent.key));
    let count = 0;
    for (const key of pinnedSet) {
      if (validKeys.has(key)) count += 1;
    }
    return count;
  }, [allAgents, pinnedSet]);
  const compareCandidateKeys = useMemo(
    () => resolveCompareCandidateKeys(allAgents, pinnedKeys),
    [allAgents, pinnedKeys],
  );

  const thread = projection?.thread ?? shellThread;
  const project = thread ? (projectsById[thread.projectId] ?? null) : null;
  const cwd = thread?.worktreePath ?? project?.workspaceRoot ?? null;
  const contextUsage = selectContextWindowUsage(projection);
  const activeProviderInstanceId =
    thread?.modelSelection.instanceId ?? thread?.providerInstanceId ?? null;
  const activeProvider = useMemo(
    () =>
      activeProviderInstanceId
        ? (providers.find((entry) => entry.instanceId === activeProviderInstanceId) ?? null)
        : null,
    [activeProviderInstanceId, providers],
  );
  const quotaWindows = useMemo(() => {
    if (!activeProvider?.usageLimits?.windows.length) return [];
    const anchorMs = Date.parse(activeProvider.usageLimits.checkedAt);
    if (!Number.isFinite(anchorMs)) return [];
    return summarizeProviderQuota(activeProvider, anchorMs);
  }, [activeProvider]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls highlighted wave header into view when targeted from the timeline
  useEffect(() => {
    if (!highlightedWaveId) return;
    const headerEl = waveHeaderRefs.current.get(highlightedWaveId);
    if (headerEl && typeof headerEl.scrollIntoView === "function") {
      headerEl.scrollIntoView({ block: "nearest" });
    }
  }, [highlightedWaveId]);

  const handleInspect = (agent: FleetAgentEntry) => {
    inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
  };

  const handleReview = (childKey: string, requestId: string | null) => {
    if (readViewportWidth() <= RIGHT_PANEL_OVERLAY_BREAKPOINT_PX) {
      setFleetRailOpen(threadId, false);
    }
    requestFocusNeedsYou({ childKey, requestId });
  };

  const handleTogglePin = (key: string) => {
    togglePinForCompare(threadId, key);
  };

  const handleOpenCompare = () => {
    if (compareCandidateKeys.length < 2) return;
    setCompareOpen(true);
  };

  const handleOpenWorkspace = () => {
    if (!cwd) return;
    const editor = resolvePreferredEditor(availableEditors);
    void openInEditor({ editor, cwd }).catch(() => undefined);
  };

  const handleStopWave = async (waveId: string) => {
    if (stoppingWaveIds[waveId]) return;
    const activeIds = allAgents
      .filter((agent) => agent.waveId === waveId && agent.isActive)
      .map((agent) => agent.subagentId);
    if (activeIds.length === 0) return;

    setStoppingWaveIds((prev) => ({ ...prev, [waveId]: true }));
    try {
      const result = await stopSubagentWave(threadId, activeIds);
      if (result.failed.length > 0) {
        setWaveFailuresById((prev) => ({
          ...prev,
          [waveId]: {
            stoppedCount: result.stopped.length,
            totalCount: activeIds.length,
            failed: result.failed,
          },
        }));
      } else {
        setWaveFailuresById((prev) => {
          if (!(waveId in prev)) return prev;
          const { [waveId]: _removed, ...rest } = prev;
          return rest;
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWaveFailuresById((prev) => ({
        ...prev,
        [waveId]: {
          stoppedCount: 0,
          totalCount: activeIds.length,
          failed: activeIds.map((subagentId) => ({ subagentId, error: message })),
        },
      }));
    } finally {
      setStoppingWaveIds((prev) => {
        const { [waveId]: _done, ...rest } = prev;
        return rest;
      });
    }
  };

  const dismissWaveFailure = (waveId: string) => {
    setWaveFailuresById((prev) => {
      if (!(waveId in prev)) return prev;
      const { [waveId]: _removed, ...rest } = prev;
      return rest;
    });
  };

  if (allAgents.length === 0) {
    const canOpenEditor = cwd !== null && (!availableEditors || availableEditors.length > 0);
    const contextWarn =
      contextUsage !== null &&
      ((contextUsage.percent !== null && contextUsage.percent >= 80) ||
        (contextUsage.autoCompactThreshold !== undefined &&
          contextUsage.usedTokens >= contextUsage.autoCompactThreshold));

    return (
      <aside
        ref={railRef}
        tabIndex={-1}
        aria-label="Fleet waves rail"
        className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)] focus:outline-none"
      >
        <div className="flex h-10 shrink-0 items-center justify-between gap-2 px-3">
          <h2 className="text-xs font-medium text-[var(--ink-muted)]">Details</h2>
          <button
            type="button"
            aria-label="Close fleet rail (Alt+3)"
            onClick={() => setFleetRailOpen(threadId, false)}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-0.5 px-2 py-1.5 text-xs">
            {canOpenEditor ? (
              <button
                type="button"
                onClick={handleOpenWorkspace}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span className="truncate">Open workspace in editor</span>
                </span>
              </button>
            ) : null}

            {thread?.branch || thread?.worktreePath ? (
              <div className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5">
                <span className="inline-flex shrink-0 items-center gap-2 text-[var(--ink-muted)]">
                  {thread.worktreePath ? (
                    <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <GitBranch className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{thread.worktreePath ? "Worktree" : "Branch"}</span>
                </span>
                <span className="min-w-0 truncate font-mono text-[11px] text-[var(--ink-secondary)]">
                  {thread.branch || "worktree"}
                </span>
              </div>
            ) : null}

            {contextUsage !== null ? (
              <div className="space-y-1.5 rounded-lg px-2 py-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--ink-muted)]">Context</span>
                  <span
                    className={`tabular-nums font-mono text-[11px] ${
                      contextWarn ? "text-[var(--status-needs-you)]" : "text-[var(--ink-secondary)]"
                    }`}
                  >
                    {formatCompactTokens(contextUsage.usedTokens)}
                    {contextUsage.maxTokens !== null
                      ? ` / ${formatCompactTokens(contextUsage.maxTokens)}`
                      : ""}
                  </span>
                </div>
                <div className="h-[3px] w-full overflow-hidden rounded-full bg-[var(--surface-active)]">
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.min(100, Math.max(4, contextUsage.percent ?? 10))}%`,
                      backgroundColor: contextWarn
                        ? "var(--status-needs-you)"
                        : "var(--ink-secondary)",
                    }}
                  />
                </div>
              </div>
            ) : null}

            {quotaWindows.length > 0 ? (
              <div className="space-y-1.5 rounded-lg px-2 py-1.5">
                <span className="block text-[var(--ink-muted)]">
                  {activeProvider?.displayName ?? "Provider"} quota
                </span>
                <div className="space-y-2">
                  {quotaWindows.map((win) => (
                    <div key={win.id} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate text-[var(--ink-secondary)]">{win.label}</span>
                        <span
                          className="tabular-nums shrink-0 font-mono text-[10.5px]"
                          style={{
                            color: win.isWarning ? QUOTA_WARNING_COLOR : "var(--ink-muted)",
                          }}
                        >
                          {Math.round(win.remainingPercent)}%
                          {win.resetCountdown ? ` · ${win.resetCountdown}` : ""}
                        </span>
                      </div>
                      <div className="relative h-[3px] w-full overflow-hidden rounded-full bg-[var(--surface-active)]">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.round(win.remainingPercent)}%`,
                            backgroundColor: win.isWarning
                              ? QUOTA_WARNING_COLOR
                              : "var(--ink-secondary)",
                          }}
                        />
                        {win.paceTickRatio !== null ? (
                          <span
                            aria-hidden="true"
                            className="absolute top-0 bottom-0 w-px bg-[var(--ink-primary)]/70"
                            style={{ left: `${Math.round(win.paceTickRatio * 100)}%` }}
                          />
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>

          <div className="mt-1 space-y-1.5 border-t border-[var(--hairline-subtle)] px-4 py-3">
            <h3 className="text-xs font-medium text-[var(--ink-muted)]">Lineage</h3>
            <p className="text-xs text-[var(--ink-muted)]">No subagents on this thread yet.</p>
          </div>
        </div>
      </aside>
    );
  }

  const filterTabs: ReadonlyArray<{
    readonly id: FleetFilterMode;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "active", label: "Active", count: activeCount },
    { id: "all", label: "All", count: allAgents.length },
    { id: "failed", label: "Failed", count: failedCount },
  ];

  const compareLabel =
    validPinnedCount >= 2 ? `Compare pinned (${validPinnedCount})` : "Compare wave";

  return (
    <aside
      ref={railRef}
      tabIndex={-1}
      aria-label="Fleet waves rail"
      className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)] focus:outline-none"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2 className="text-xs font-medium text-[var(--ink-muted)]">Lineage</h2>
          <span
            aria-label={`${activeCount} active of ${allAgents.length} total agents`}
            className="tabular-nums truncate text-[11px] text-[var(--ink-muted)]"
          >
            · {activeCount > 0 ? `${activeCount} running` : `${allAgents.length}`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {compareCandidateKeys.length >= 2 ? (
            <button
              type="button"
              aria-label={`${compareLabel} (Alt+C)`}
              onClick={handleOpenCompare}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <Columns2 className="h-3 w-3" />
              <span>{compareLabel}</span>
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Close fleet rail (Alt+3)"
            onClick={() => setFleetRailOpen(threadId, false)}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="shrink-0 px-2.5 pb-2">
        <div
          role="tablist"
          aria-label="Filter fleet agents"
          className="grid grid-cols-3 gap-0.5 rounded-lg bg-[var(--surface-subtle)] p-0.5"
        >
          {filterTabs.map((tab) => {
            const selected = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() =>
                  setFilterSelection({ mode: tab.id, forHighlightId: highlightedWaveId })
                }
                className={`flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${
                  selected
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                <span>{tab.label}</span>
                <span className="tabular-nums font-mono text-[10px] opacity-75">{tab.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {waves.length === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-[var(--ink-muted)]">
            No {filter} agents in current waves.
          </p>
        ) : (
          waves.map((wave, index) => {
            const isHighlighted = highlightedWaveId === wave.waveId;
            const override = expandedOverrides[wave.waveId];
            const isExpanded =
              isHighlighted && override?.forHighlightId !== highlightedWaveId
                ? true
                : (override?.expanded ?? index === 0);
            const failureBanner = waveFailuresById[wave.waveId] ?? null;
            const isStoppingWave = stoppingWaveIds[wave.waveId] === true;
            const waveAllAgentKeys = allAgents
              .filter((agent) => agent.waveId === wave.waveId)
              .map((agent) => agent.key);

            return (
              <section
                key={wave.waveId}
                data-wave-id={wave.waveId}
                className={`border-t border-[var(--hairline-subtle)] pt-2 pb-1 first:border-t-0 first:pt-0 ${
                  isHighlighted ? "rounded-lg bg-[var(--surface-subtle)] px-1" : ""
                }`}
              >
                <div
                  ref={(node) => {
                    if (node) {
                      waveHeaderRefs.current.set(wave.waveId, node);
                    } else {
                      waveHeaderRefs.current.delete(wave.waveId);
                    }
                  }}
                  className="group/wave flex items-center gap-1 px-1.5 py-1"
                >
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() =>
                      setExpandedOverrides((prev) => ({
                        ...prev,
                        [wave.waveId]: {
                          expanded: !isExpanded,
                          forHighlightId: highlightedWaveId,
                        },
                      }))
                    }
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left focus:outline-none"
                  >
                    {isExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                    )}
                    <span className="shrink-0 text-[11px] font-medium text-[var(--ink-secondary)]">
                      {wave.label}
                    </span>
                    <span className="tabular-nums flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--ink-muted)]">
                      {wave.activeCount > 0 ? (
                        <span className="text-[var(--status-working)]">
                          {wave.activeCount} active
                        </span>
                      ) : null}
                      {wave.completedCount > 0 ? <span>{wave.completedCount} done</span> : null}
                      {wave.failedCount > 0 ? (
                        <span className="text-[var(--status-failed)]">
                          {wave.failedCount} failed
                        </span>
                      ) : null}
                      {wave.needsYouCount > 0 ? (
                        <span className="font-medium text-[var(--status-needs-you)]">
                          {wave.needsYouCount} needs you
                        </span>
                      ) : null}
                    </span>
                  </button>

                  {wave.totalCount >= 2 ? (
                    <button
                      type="button"
                      aria-label={`Compare ${wave.label}`}
                      onClick={() => openCompareWithKeys(threadId, waveAllAgentKeys)}
                      className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] opacity-0 group-focus-within/wave:opacity-100 group-hover/wave:opacity-100 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:opacity-100"
                    >
                      <Columns2 className="h-3 w-3" />
                    </button>
                  ) : null}

                  {wave.activeCount > 0 ? (
                    <button
                      type="button"
                      disabled={isStoppingWave}
                      onClick={() => void handleStopWave(wave.waveId)}
                      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-[var(--ink-muted)] opacity-0 group-focus-within/wave:opacity-100 group-hover/wave:opacity-100 hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] focus-visible:opacity-100 disabled:opacity-40"
                    >
                      <Square className="h-2.5 w-2.5" />
                      {isStoppingWave ? "Stopping..." : "Stop Wave"}
                    </button>
                  ) : null}
                </div>

                {failureBanner ? (
                  <div
                    role="alert"
                    className="mx-1 my-1 flex items-start justify-between gap-2 rounded-lg bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-[11px] text-[var(--status-failed)]"
                  >
                    <span className="min-w-0 break-words">
                      Stopped {failureBanner.stoppedCount} of {failureBanner.totalCount} agents;
                      failed:{" "}
                      {failureBanner.failed
                        .map((entry) => `${entry.subagentId} (${entry.error})`)
                        .join(", ")}
                    </span>
                    <button
                      type="button"
                      aria-label="Dismiss wave stop failure banner"
                      onClick={() => dismissWaveFailure(wave.waveId)}
                      className="shrink-0 cursor-pointer rounded-md p-0.5 text-[var(--status-failed)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : null}

                {isExpanded ? (
                  <div className="space-y-0.5 pt-0.5">
                    {wave.agents.map((agent) => (
                      <FleetAgentRow
                        key={agent.key}
                        threadId={threadId}
                        agent={agent}
                        isInspected={inspectedKey === agent.key}
                        isPinned={pinnedSet.has(agent.key)}
                        resolvedRunId={resolveSubagentRunId(agent, projection, shellThread)}
                        pendingRequestId={resolveFirstPendingRequestId(agent, shellThreadsById)}
                        onInspect={handleInspect}
                        onReview={handleReview}
                        onTogglePin={handleTogglePin}
                      />
                    ))}
                  </div>
                ) : null}
              </section>
            );
          })
        )}
      </div>

      {subagentsCache?.nextCursor ? (
        <div className="shrink-0 border-t border-[var(--hairline-subtle)] p-2">
          <button
            type="button"
            disabled={subagentsCache.loading}
            onClick={() => void loadThreadSubagents(threadId).catch(() => undefined)}
            className="w-full cursor-pointer rounded-lg bg-[var(--surface-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
          >
            {subagentsCache.loading ? "Loading older waves..." : "Load older waves"}
          </button>
        </div>
      ) : null}
    </aside>
  );
}

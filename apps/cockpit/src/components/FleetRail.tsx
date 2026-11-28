import type {
  WireClaudeVilleFocusStatus,
  WireOrchestrationV2PlanStep,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
  WireSubagentTokenUsage,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  Columns2,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Info,
  Minus,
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

import {
  formatCompactTokens,
  formatRelativeAge,
  resolvePreferredEditor,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore, type StopWaveResult } from "../state/cockpitStore.ts";
import {
  deriveWaveDisplayLabel,
  groupFleetAgentsByWave,
  resolveCompareCandidateKeys,
  selectFleetAgentsForThread,
  type FleetAgentEntry,
  type FleetFilterMode,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import {
  QUOTA_WARNING_COLOR,
  resolveProviderVisualMeta,
  summarizeProviderQuota,
} from "../state/providerOptions.ts";
import {
  describeAgentStatus,
  detectWorkingSetCollisions,
  formatCompactModelEffort,
  resolveFirstOperatorPendingRequestId,
  summarizeFleet,
  type WorkingSetCollision,
} from "../state/subagentFormat.ts";
import {
  selectActiveRun,
  selectContextWindowUsage,
  type ThreadContextWindowUsage,
} from "../state/threadSync.ts";
import { RIGHT_PANEL_OVERLAY_BREAKPOINT_PX, readViewportWidth } from "../state/workspaceLayout.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

export interface FleetRailProps {
  readonly threadId: string;
  readonly railRef?: RefObject<HTMLElement | null> | undefined;
}

const EMPTY_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const EMPTY_COLLISIONS: ReadonlyArray<WorkingSetCollision> = [];
const CV_FEEDBACK_DURATION_MS = 2_400;

interface WaveStopFailureBanner {
  readonly stoppedCount: number;
  readonly totalCount: number;
  readonly failed: StopWaveResult["failed"];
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

function resolveAgentCwd(
  agent: FleetAgentEntry,
  telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): string | null {
  const telemetryCwd =
    telemetryByKey[agent.key]?.cwd ??
    (agent.childThreadId !== null ? telemetryByKey[agent.childThreadId]?.cwd : null) ??
    telemetryByKey[agent.subagentId]?.cwd ??
    null;
  if (telemetryCwd && telemetryCwd.trim().length > 0) return telemetryCwd.trim();
  if (agent.childThreadId !== null) {
    const childWorktree = threadsById[agent.childThreadId]?.worktreePath;
    if (childWorktree && childWorktree.trim().length > 0) return childWorktree.trim();
  }
  return null;
}

function resolveTotalTokens(usage: WireSubagentTokenUsage | null | undefined): number | null {
  if (!usage) return null;
  if (
    typeof usage.totalTokens === "number" &&
    Number.isFinite(usage.totalTokens) &&
    usage.totalTokens > 0
  ) {
    return usage.totalTokens;
  }
  const sum = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  return Number.isFinite(sum) && sum > 0 ? sum : null;
}

function resolveWaveCompletedAtMs(wave: FleetWaveGroup): number | null {
  if (wave.activeCount > 0 || wave.needsYouCount > 0 || wave.agents.length === 0) {
    return null;
  }
  let maxCompletedAt: number | null = null;
  for (const agent of wave.agents) {
    const candidate = agent.completedAtMs ?? (agent.updatedAtMs > 0 ? agent.updatedAtMs : null);
    if (candidate !== null && (maxCompletedAt === null || candidate > maxCompletedAt)) {
      maxCompletedAt = candidate;
    }
  }
  return maxCompletedAt ?? (wave.startedAtMs > 0 ? wave.startedAtMs : null);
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

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

function keyPlanSteps<T extends { readonly text: string }>(
  steps: ReadonlyArray<T>,
): ReadonlyArray<{ readonly key: string; readonly step: T }> {
  const counts = new Map<string, number>();
  return steps.map((step) => {
    const occurrence = (counts.get(step.text) ?? 0) + 1;
    counts.set(step.text, occurrence);
    return { key: `${step.text}:${occurrence}`, step };
  });
}

function PlanStepIcon({ status }: { readonly status: WireOrchestrationV2PlanStep["status"] }) {
  switch (status) {
    case "completed":
      return <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-[var(--status-success)]" />;
    case "running":
      return <CircleDot className="mt-0.5 h-3 w-3 shrink-0 text-[var(--status-working)]" />;
    case "failed":
      return <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-[var(--status-failed)]" />;
    case "skipped":
      return <Minus className="mt-0.5 h-3 w-3 shrink-0 text-[var(--ink-muted)]" />;
    case "pending":
      return <Circle className="mt-0.5 h-3 w-3 shrink-0 text-[var(--ink-faint)]" />;
  }
}

const ThreadDetailsSection = memo(function ThreadDetailsSection({
  canOpenEditor,
  branch,
  worktreePath,
  contextUsage,
  providerDisplayName,
  quotaWindows,
  onOpenWorkspace,
}: {
  readonly canOpenEditor: boolean;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly contextUsage: ThreadContextWindowUsage | null;
  readonly providerDisplayName: string;
  readonly quotaWindows: ReturnType<typeof summarizeProviderQuota>;
  readonly onOpenWorkspace: () => void;
}) {
  const contextWarn =
    contextUsage !== null &&
    ((contextUsage.percent !== null && contextUsage.percent >= 80) ||
      (contextUsage.autoCompactThreshold !== undefined &&
        contextUsage.usedTokens >= contextUsage.autoCompactThreshold));

  return (
    <div className="space-y-0.5 px-2 py-1.5 text-xs">
      {canOpenEditor ? (
        <button
          type="button"
          onClick={onOpenWorkspace}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <span className="inline-flex min-w-0 items-center gap-2">
            <ExternalLink className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            <span className="truncate">Open workspace in editor</span>
          </span>
        </button>
      ) : null}

      {branch || worktreePath ? (
        <div className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5">
          <span className="inline-flex shrink-0 items-center gap-2 text-[var(--ink-muted)]">
            {worktreePath ? (
              <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <GitBranch className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{worktreePath ? "Worktree" : "Branch"}</span>
          </span>
          <span className="min-w-0 truncate font-mono text-2xs text-[var(--ink-secondary)]">
            {branch || "worktree"}
          </span>
        </div>
      ) : null}

      {contextUsage !== null ? (
        <div className="space-y-1.5 rounded-lg px-2 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[var(--ink-muted)]">Context</span>
            <span
              className={`tabular-nums font-mono text-2xs ${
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
                backgroundColor: contextWarn ? "var(--status-needs-you)" : "var(--ink-secondary)",
              }}
            />
          </div>
        </div>
      ) : null}

      {quotaWindows.length > 0 ? (
        <div className="space-y-1.5 rounded-lg px-2 py-1.5">
          <span className="block text-[var(--ink-muted)]">{providerDisplayName} quota</span>
          <div className="space-y-2">
            {quotaWindows.map((win) => (
              <div key={win.id} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-2xs">
                  <span className="truncate text-[var(--ink-secondary)]">{win.label}</span>
                  <span
                    className="tabular-nums shrink-0 font-mono text-2xs"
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
                      backgroundColor: win.isWarning ? QUOTA_WARNING_COLOR : "var(--ink-secondary)",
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
  );
});

const FleetAgentRow = memo(function FleetAgentRow({
  threadId,
  agent,
  childShell,
  hasSeparateWorktree,
  collisions,
  isInspected,
  isPinned,
  resolvedRunId,
  pendingRequestId,
  onInspect,
  onOpenFullThread,
  onReview,
  onTogglePin,
}: {
  readonly threadId: string;
  readonly agent: FleetAgentEntry;
  readonly childShell: WireOrchestrationV2ThreadShell | null;
  readonly hasSeparateWorktree: boolean;
  readonly collisions: ReadonlyArray<WorkingSetCollision>;
  readonly isInspected: boolean;
  readonly isPinned: boolean;
  readonly resolvedRunId: string | null;
  readonly pendingRequestId: string | null;
  readonly onInspect: (agent: FleetAgentEntry) => void;
  readonly onOpenFullThread: (childThreadId: string) => void;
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
  const [stepsExpanded, setStepsExpanded] = useState(false);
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
        event.stopPropagation();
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
  const status = describeAgentStatus(agent, childShell);
  const modelEffort = formatCompactModelEffort(agent.model, agent.effort, true);
  const totalTokens = resolveTotalTokens(agent.tokenUsage);
  const planProgress = agent.planProgress;
  const planSteps = planProgress?.steps ?? [];
  const planPercent =
    planProgress && planProgress.total > 0
      ? Math.min(100, Math.max(0, Math.round((planProgress.completed / planProgress.total) * 100)))
      : 0;
  const effectiveCompletedAtMs =
    agent.completedAtMs ?? (status.isTerminal && agent.updatedAtMs > 0 ? agent.updatedAtMs : null);
  const firstOpPending = agent.operatorPendingActions[0] ?? null;
  const awaitingAge =
    firstOpPending !== null ? formatRelativeAge(firstOpPending.awaitingSinceMs) : "";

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

  const overlayBgClass = isInspected ? "bg-[var(--surface-elevated)]" : "bg-[var(--surface-panel)]";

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
        {/* Tier 1: Icon + full-width title + pin + timer with zero-width-tax overlay actions */}
        <div className="relative flex min-h-6 min-w-0 items-center gap-2">
          <button
            type="button"
            data-fleet-agent-row-trigger="true"
            data-agent-key={agent.key}
            onClick={() => onInspect(agent)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left"
          >
            <span
              className="relative inline-flex shrink-0 items-center"
              aria-label={providerMeta.label}
            >
              <ProviderIcon provider={provider} size={15} colored />
              <span
                aria-hidden="true"
                className={`absolute -right-0.5 -bottom-0.5 h-1.5 w-1.5 rounded-full ${
                  status.isActive && !status.needsOperatorAttention
                    ? "ring-2 ring-[var(--status-working)]/25"
                    : "ring-1 ring-[var(--surface-rail)]"
                }`}
                style={{ backgroundColor: status.dotColorVar }}
              />
            </span>
            <span className="min-w-0 flex-1 truncate text-ui font-medium text-[var(--ink-primary)]/90">
              {agent.title}
            </span>
            {isPinned ? (
              <Pin
                aria-label="Pinned for compare"
                className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]"
              />
            ) : null}
          </button>

          <ElapsedTimer
            startedAtMs={agent.startedAtMs}
            completedAtMs={effectiveCompletedAtMs}
            format={status.isActive ? "detailed" : "compact"}
            className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
          />

          <div
            data-fleet-row-actions-overlay="true"
            className={`absolute top-1/2 right-0 flex -translate-y-1/2 items-center gap-0.5 rounded-md pl-1.5 ${overlayBgClass} ${
              menuOpen
                ? "pointer-events-auto opacity-100"
                : "pointer-events-none opacity-0 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100"
            }`}
          >
            {agent.isActive ? (
              <button
                type="button"
                disabled={stopping}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleStop();
                }}
                aria-label={stopping ? "Stopping agent" : `Stop ${agent.title}`}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-40"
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
                className={`inline-flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)] ${
                  menuOpen
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)]"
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
                  className="absolute top-full right-0 z-30 mt-1 min-w-[188px] rounded-xl border border-[var(--hairline-strong)] bg-[var(--surface-popover)] p-1 shadow-[var(--shadow-popover)]"
                >
                  {agent.childThreadId !== null ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={(event) => {
                        event.stopPropagation();
                        setMenuOpen(false);
                        onOpenFullThread(agent.childThreadId!);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)]"
                    >
                      <ArrowUpRight className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]" />
                      <span>Open as full thread</span>
                    </button>
                  ) : null}

                  <button
                    type="button"
                    role="menuitem"
                    onClick={(event) => {
                      event.stopPropagation();
                      onTogglePin(agent.key);
                      setMenuOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)]"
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
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-2xs text-[var(--ink-primary)] hover:bg-[var(--surface-hover)] focus:bg-[var(--surface-hover)] disabled:opacity-50"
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
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-2xs text-[var(--status-failed)] hover:bg-[var(--status-failed-surface)] focus:bg-[var(--status-failed-surface)] disabled:opacity-50"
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

        {/* Tier 2: Always-visible compact telemetry & terminal status metadata */}
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-6 font-mono text-2xs text-[var(--ink-muted)]">
          {modelEffort ? <span className="truncate">{modelEffort}</span> : null}
          {totalTokens !== null ? (
            <span className="tabular-nums shrink-0">· {formatCompactTokens(totalTokens)} tok</span>
          ) : null}
          {agent.toolCount > 0 ? (
            <span className="tabular-nums shrink-0">
              · {agent.toolCount} {agent.toolCount === 1 ? "tool" : "tools"}
            </span>
          ) : null}
          {agent.origin === "provider_native" ? (
            <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 text-[var(--ink-muted)]">
              Native
            </span>
          ) : null}
          {hasSeparateWorktree ? (
            <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 text-[var(--ink-secondary)]">
              WT
            </span>
          ) : null}
          {status.isTerminal ? (
            <span
              className={`shrink-0 font-medium ${
                status.kind === "failed"
                  ? "text-[var(--status-failed)]"
                  : status.kind === "done"
                    ? "text-[var(--status-success)]"
                    : "text-[var(--ink-muted)]"
              }`}
            >
              {status.kind === "done" ? "✓" : status.label}
            </span>
          ) : null}
        </div>

        {/* Tier 3: Plan progress bar + clickable W4 checklist preview */}
        {planProgress ? (
          <div className="space-y-1 pl-6">
            <div className="flex min-w-0 items-center gap-2 text-2xs">
              <div className="h-[2px] w-14 shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)]">
                <div
                  className="h-full rounded-full bg-[var(--status-working)]"
                  style={{ width: `${planPercent}%` }}
                />
              </div>
              {planSteps.length > 0 ? (
                <button
                  type="button"
                  aria-expanded={stepsExpanded}
                  onClick={(event) => {
                    event.stopPropagation();
                    setStepsExpanded((prev) => !prev);
                  }}
                  className="tabular-nums inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[var(--radius-chip)] px-1 py-0.5 font-mono text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  <span>
                    {planProgress.completed}/{planProgress.total}
                  </span>
                  {stepsExpanded ? (
                    <ChevronDown className="h-2.5 w-2.5 opacity-70" />
                  ) : (
                    <ChevronRight className="h-2.5 w-2.5 opacity-70" />
                  )}
                </button>
              ) : (
                <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-secondary)]">
                  {planProgress.completed}/{planProgress.total}
                </span>
              )}
              {planProgress.currentStep ? (
                <span className="min-w-0 truncate text-[var(--ink-muted)]">
                  · {planProgress.currentStep}
                </span>
              ) : null}
            </div>

            {stepsExpanded && planSteps.length > 0 ? (
              <ul
                data-plan-steps-preview="true"
                className="space-y-1 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-2xs"
              >
                {keyPlanSteps(planSteps).map(({ key, step }) => (
                  <li key={key} className="flex items-start gap-1.5">
                    <PlanStepIcon status={step.status} />
                    <span
                      className={
                        step.status === "completed"
                          ? "text-[var(--ink-muted)] line-through"
                          : step.status === "running"
                            ? "font-medium text-[var(--ink-primary)]"
                            : step.status === "failed"
                              ? "text-[var(--status-failed)]"
                              : "text-[var(--ink-secondary)]"
                      }
                    >
                      {step.text}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {/* Tier 4: Live detail / Operator Needs You / Failure / Completed preview / Collisions */}
        <div className="space-y-1 pl-6">
          {status.needsOperatorAttention ? (
            <div
              className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-2xs ${
                status.tone === "input"
                  ? "bg-[var(--status-input-surface)] text-[var(--status-input)]"
                  : "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]"
              }`}
            >
              <span className="min-w-0 flex-1 truncate">
                {status.detail ?? status.label}
                {awaitingAge ? (
                  <span className="tabular-nums ml-1 font-mono opacity-80">· {awaitingAge}</span>
                ) : null}
              </span>
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onReview(agent.key, pendingRequestId);
                }}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-[var(--surface-canvas)]/70 px-1.5 py-0.5 text-2xs font-medium text-current hover:bg-[var(--surface-canvas)]"
              >
                <AlertTriangle className="h-2.5 w-2.5" />
                Review
              </button>
            </div>
          ) : status.isActive ? (
            <div className="flex min-w-0 items-center gap-1.5">
              <p className="min-w-0 flex-1 truncate text-xs text-[var(--ink-secondary)]">
                {status.detail ?? status.label}
              </p>
              {status.kind !== "asked_parent" && status.kind !== "waiting_children" ? (
                <ElapsedTimer
                  startedAtMs={agent.updatedAtMs}
                  completedAtMs={null}
                  format="quiet"
                  className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-2xs text-[var(--ink-muted)]"
                />
              ) : null}
            </div>
          ) : status.kind === "failed" ? (
            <p className="line-clamp-2 text-xs text-[var(--status-failed)]">
              {status.detail ?? "Failed"}
            </p>
          ) : status.kind === "done" && status.detail ? (
            <p className="truncate text-xs text-[var(--ink-muted)]">{status.detail}</p>
          ) : null}

          {collisions.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {collisions.map((collision) => (
                <span
                  key={collision.path}
                  data-working-set-collision={collision.path}
                  className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-needs-you)]"
                >
                  <span className="truncate">
                    ⚠ {collision.path} also edited by {collision.peerTitles.join(", ")}
                  </span>
                </span>
              ))}
            </div>
          ) : null}

          {cvFeedback ? (
            <p role="status" className="font-mono text-2xs text-[var(--ink-muted)]">
              ClaudeVille: {cvFeedback}
            </p>
          ) : null}

          {stopError ? (
            <p role="alert" className="break-words text-2xs text-[var(--status-failed)]">
              {stopError}
            </p>
          ) : null}
        </div>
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
  const selectThread = useCockpitStore((state) => state.selectThread);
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
  const [detailsDrawerOpen, setDetailsDrawerOpen] = useState(false);
  const [stoppingWaveIds, setStoppingWaveIds] = useState<Readonly<Record<string, boolean>>>({});
  const [waveFailuresById, setWaveFailuresById] = useState<
    Readonly<Record<string, WaveStopFailureBanner>>
  >({});

  const waveHeaderRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const filterTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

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

  const fleetSummary = useMemo(
    () => summarizeFleet(allAgents, shellThreadsById),
    [allAgents, shellThreadsById],
  );

  const collisionsByAgentKey = useMemo(() => detectWorkingSetCollisions(allAgents), [allAgents]);

  const titleBySubagentId = useMemo(
    () => new Map(allAgents.map((agent) => [agent.subagentId, agent.title])),
    [allAgents],
  );

  const agentsByKey = useMemo(
    () => new Map(allAgents.map((agent) => [agent.key, agent])),
    [allAgents],
  );

  const attentionBannerAgents = useMemo(
    () =>
      allAgents.filter((agent) => {
        const childShell =
          agent.childThreadId !== null ? (shellThreadsById[agent.childThreadId] ?? null) : null;
        return describeAgentStatus(agent, childShell).needsOperatorAttention;
      }),
    [allAgents, shellThreadsById],
  );

  const activeCount = useMemo(
    () => allAgents.reduce((count, agent) => count + (agent.isActive ? 1 : 0), 0),
    [allAgents],
  );
  const attentionFilterCount = useMemo(
    () =>
      allAgents.reduce((count, agent) => {
        const childShell =
          agent.childThreadId !== null ? (shellThreadsById[agent.childThreadId] ?? null) : null;
        return (
          count +
          (describeAgentStatus(agent, childShell).needsOperatorAttention || agent.isFailed ? 1 : 0)
        );
      }, 0),
    [allAgents, shellThreadsById],
  );

  const [lastRevealedHighlightId, setLastRevealedHighlightId] = useState<string | null>(null);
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
  if (
    highlightedWaveId !== null &&
    highlightedExistsInAll &&
    lastRevealedHighlightId !== highlightedWaveId
  ) {
    setLastRevealedHighlightId(highlightedWaveId);
    setExpandedOverrides((prev) => {
      const existing = prev[highlightedWaveId];
      if (existing?.expanded === true && existing.forHighlightId === highlightedWaveId) {
        return prev;
      }
      return {
        ...prev,
        [highlightedWaveId]: { expanded: true, forHighlightId: highlightedWaveId },
      };
    });
    if (revealHighlightedWave) {
      setFilterSelection({ mode: "all", forHighlightId: highlightedWaveId });
    }
  }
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
  const canOpenEditor = cwd !== null && (!availableEditors || availableEditors.length > 0);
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
  const hasThreadDetails = Boolean(
    canOpenEditor ||
    thread?.branch ||
    thread?.worktreePath ||
    contextUsage !== null ||
    quotaWindows.length > 0,
  );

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

  const handleOpenFullThread = (childThreadId: string) => {
    selectThread(childThreadId);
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

  const handleRailKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isEditableElement(event.target)) return;
    if (event.target instanceof Element && event.target.closest('[role="menu"]') !== null) return;

    const asideEl = event.currentTarget;

    if (event.key === "j" || event.key === "k") {
      const triggers = Array.from(
        asideEl.querySelectorAll<HTMLButtonElement>('[data-fleet-agent-row-trigger="true"]'),
      );
      if (triggers.length === 0) return;
      event.preventDefault();
      const activeEl = globalThis.document?.activeElement;
      const currentIdx = triggers.findIndex((btn) => btn === activeEl);
      if (event.key === "j") {
        const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % triggers.length;
        triggers[nextIdx]?.focus();
      } else {
        const prevIdx =
          currentIdx === -1
            ? triggers.length - 1
            : (currentIdx - 1 + triggers.length) % triggers.length;
        triggers[prevIdx]?.focus();
      }
      return;
    }

    if (event.key === "r") {
      const activeEl = globalThis.document?.activeElement;
      if (!(activeEl instanceof HTMLElement)) return;
      const agentKey = activeEl.getAttribute("data-agent-key");
      if (!agentKey) return;
      const agent = agentsByKey.get(agentKey);
      if (!agent) return;
      const childShell =
        agent.childThreadId !== null ? (shellThreadsById[agent.childThreadId] ?? null) : null;
      if (describeAgentStatus(agent, childShell).needsOperatorAttention) {
        event.preventDefault();
        handleReview(agent.key, resolveFirstOperatorPendingRequestId(agent, shellThreadsById));
      }
    }
  };

  if (allAgents.length === 0) {
    return (
      <aside
        ref={railRef}
        tabIndex={-1}
        aria-label="Fleet waves rail"
        className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)] focus:outline-none"
      >
        <div className="flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)]/60 px-3">
          <h2 className="text-xs font-medium text-[var(--ink-primary)]">Fleet</h2>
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
          {hasThreadDetails ? (
            <div className="border-b border-[var(--hairline-subtle)] pb-1">
              <div className="px-4 pt-2.5 pb-0.5">
                <h3 className="text-2xs font-medium text-[var(--ink-muted)]">Details</h3>
              </div>
              <ThreadDetailsSection
                canOpenEditor={canOpenEditor}
                branch={thread?.branch ?? null}
                worktreePath={thread?.worktreePath ?? null}
                contextUsage={contextUsage}
                providerDisplayName={activeProvider?.displayName ?? "Provider"}
                quotaWindows={quotaWindows}
                onOpenWorkspace={handleOpenWorkspace}
              />
            </div>
          ) : null}

          <div className="space-y-1.5 px-4 py-3">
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
    { id: "attention", label: "Attention", count: attentionFilterCount },
  ];

  const handleFilterTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % filterTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + filterTabs.length) % filterTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = filterTabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = filterTabs[nextIndex];
    if (!nextTab) return;
    setFilterSelection({ mode: nextTab.id, forHighlightId: highlightedWaveId });
    filterTabRefs.current[nextIndex]?.focus();
  };

  const compareLabel =
    validPinnedCount >= 2 ? `Compare pinned (${validPinnedCount})` : "Compare wave";

  return (
    <aside
      ref={railRef}
      tabIndex={-1}
      aria-label="Fleet waves rail"
      onKeyDown={handleRailKeyDown}
      className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)] focus:outline-none"
    >
      <div className="flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)]/60 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2 className="text-xs font-medium text-[var(--ink-primary)]">Fleet</h2>
          <span
            aria-label={`${activeCount} active of ${allAgents.length} total agents`}
            className="tabular-nums truncate text-2xs text-[var(--ink-muted)]"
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
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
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

      <div className="shrink-0 px-2.5 pt-2 pb-2">
        <div
          role="tablist"
          aria-label="Filter fleet agents"
          className="grid grid-cols-3 gap-0.5 rounded-lg bg-[var(--surface-subtle)] p-0.5"
        >
          {filterTabs.map((tab, index) => {
            const selected = filter === tab.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  filterTabRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                onClick={() =>
                  setFilterSelection({ mode: tab.id, forHighlightId: highlightedWaveId })
                }
                onKeyDown={(event) => handleFilterTabKeyDown(event, index)}
                className={`flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-2xs font-medium ${
                  selected
                    ? "bg-[var(--surface-active)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
                }`}
              >
                <span>{tab.label}</span>
                <span className="tabular-nums font-mono text-2xs opacity-75">{tab.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {fleetSummary.needsYou > 0 && attentionBannerAgents.length > 0 ? (
          <div
            data-fleet-attention-banner="true"
            className="mb-2 space-y-1.5 rounded-xl border border-[var(--status-needs-you)]/30 bg-[var(--status-needs-you-surface)] px-2.5 py-2"
          >
            <div className="flex items-center gap-1.5 text-2xs font-medium text-[var(--status-needs-you)]">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span>Attention ({attentionBannerAgents.length})</span>
            </div>
            <div className="space-y-1">
              {attentionBannerAgents.map((agent) => {
                const childShell =
                  agent.childThreadId !== null
                    ? (shellThreadsById[agent.childThreadId] ?? null)
                    : null;
                const status = describeAgentStatus(agent, childShell);
                const pendingRequestId = resolveFirstOperatorPendingRequestId(
                  agent,
                  shellThreadsById,
                );
                return (
                  <div key={agent.key} className="flex items-center justify-between gap-2 text-2xs">
                    <button
                      type="button"
                      onClick={() => handleInspect(agent)}
                      className="min-w-0 flex-1 cursor-pointer truncate rounded text-left font-medium text-[var(--ink-primary)] hover:underline"
                    >
                      {agent.title}
                      {status.detail ? (
                        <span className="font-normal text-[var(--ink-secondary)]">
                          {" "}
                          · {status.detail}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleReview(agent.key, pendingRequestId)}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-[var(--surface-canvas)]/75 px-2 py-0.5 text-2xs font-medium text-[var(--status-needs-you)] hover:bg-[var(--surface-canvas)]"
                    >
                      Review
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {waves.length === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-[var(--ink-muted)]">
            No {filter} agents in current waves.
          </p>
        ) : (
          waves.map((wave, index) => {
            const isHighlighted = highlightedWaveId === wave.waveId;
            const override = expandedOverrides[wave.waveId];
            const defaultExpanded =
              filter !== "all" || index === 0 || wave.activeCount > 0 || wave.needsYouCount > 0;
            const isExpanded =
              isHighlighted && override?.forHighlightId !== highlightedWaveId
                ? true
                : (override?.expanded ?? defaultExpanded);
            const failureBanner = waveFailuresById[wave.waveId] ?? null;
            const isStoppingWave = stoppingWaveIds[wave.waveId] === true;
            const waveAllAgentKeys = allAgents
              .filter((agent) => agent.waveId === wave.waveId)
              .map((agent) => agent.key);
            const waveDisplayLabel = deriveWaveDisplayLabel(wave);
            const showTopic = waveDisplayLabel !== wave.label;
            const waveCompletedAtMs = resolveWaveCompletedAtMs(wave);

            return (
              <section
                key={wave.waveId}
                data-wave-id={wave.waveId}
                className={`border-t border-[var(--hairline-subtle)] pt-2 pb-1 first:border-t-0 first:pt-0 ${
                  isHighlighted
                    ? "rounded-r-[var(--radius-card)] border-l-2 border-l-[var(--accent-brand)] bg-[var(--surface-active)]/60 pl-1"
                    : ""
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
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left"
                  >
                    {isExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                    )}
                    <span className="shrink-0 text-2xs font-medium text-[var(--ink-secondary)]">
                      {wave.label}
                    </span>
                    {showTopic ? (
                      <span className="min-w-0 truncate text-2xs text-[var(--ink-muted)]">
                        · {waveDisplayLabel}
                      </span>
                    ) : null}
                    <span className="tabular-nums flex shrink-0 items-center gap-1.5 font-mono text-2xs text-[var(--ink-muted)]">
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

                  <ElapsedTimer
                    startedAtMs={wave.startedAtMs}
                    completedAtMs={waveCompletedAtMs}
                    format={wave.activeCount > 0 ? "detailed" : "compact"}
                    className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                  />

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
                      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-[var(--ink-muted)] opacity-0 group-focus-within/wave:opacity-100 group-hover/wave:opacity-100 hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] focus-visible:opacity-100 disabled:opacity-40"
                    >
                      <Square className="h-2.5 w-2.5" />
                      {isStoppingWave ? "Stopping..." : "Stop Wave"}
                    </button>
                  ) : null}
                </div>

                {failureBanner ? (
                  <div
                    role="alert"
                    className="mx-1 my-1 flex items-start justify-between gap-2 rounded-lg bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
                  >
                    <span className="min-w-0 break-words">
                      Stopped {failureBanner.stoppedCount} of {failureBanner.totalCount} agents;
                      failed:{" "}
                      {failureBanner.failed
                        .map(
                          (entry) =>
                            `${titleBySubagentId.get(entry.subagentId) ?? entry.subagentId} (${entry.error})`,
                        )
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
                    {wave.agents.map((agent) => {
                      const childShell =
                        agent.childThreadId !== null
                          ? (shellThreadsById[agent.childThreadId] ?? null)
                          : null;
                      const agentCwd = resolveAgentCwd(
                        agent,
                        subagentTelemetryByKey,
                        shellThreadsById,
                      );
                      const hasSeparateWorktree = Boolean(agentCwd && cwd && agentCwd !== cwd);
                      return (
                        <FleetAgentRow
                          key={agent.key}
                          threadId={threadId}
                          agent={agent}
                          childShell={childShell}
                          hasSeparateWorktree={hasSeparateWorktree}
                          collisions={collisionsByAgentKey.get(agent.key) ?? EMPTY_COLLISIONS}
                          isInspected={inspectedKey === agent.key}
                          isPinned={pinnedSet.has(agent.key)}
                          resolvedRunId={resolveSubagentRunId(agent, projection, shellThread)}
                          pendingRequestId={resolveFirstOperatorPendingRequestId(
                            agent,
                            shellThreadsById,
                          )}
                          onInspect={handleInspect}
                          onOpenFullThread={handleOpenFullThread}
                          onReview={handleReview}
                          onTogglePin={handleTogglePin}
                        />
                      );
                    })}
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

      {hasThreadDetails ? (
        <div
          data-fleet-details-drawer="true"
          className="shrink-0 border-t border-[var(--hairline-subtle)] bg-[var(--surface-panel)]/40"
        >
          <button
            type="button"
            aria-expanded={detailsDrawerOpen}
            onClick={() => setDetailsDrawerOpen((prev) => !prev)}
            className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 px-3 text-left text-2xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Info className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
              <span>Details</span>
              {!detailsDrawerOpen && thread?.branch ? (
                <span className="min-w-0 truncate font-mono text-[var(--ink-muted)]">
                  · {thread.branch}
                </span>
              ) : null}
              {!detailsDrawerOpen && contextUsage?.percent !== null && contextUsage ? (
                <span className="tabular-nums shrink-0 font-mono text-[var(--ink-muted)]">
                  · {Math.round(contextUsage.percent)}%
                </span>
              ) : null}
            </span>
            {detailsDrawerOpen ? (
              <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
            ) : (
              <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
            )}
          </button>

          {detailsDrawerOpen ? (
            <div className="max-h-56 overflow-y-auto border-t border-[var(--hairline-subtle)]/60">
              <ThreadDetailsSection
                canOpenEditor={canOpenEditor}
                branch={thread?.branch ?? null}
                worktreePath={thread?.worktreePath ?? null}
                contextUsage={contextUsage}
                providerDisplayName={activeProvider?.displayName ?? "Provider"}
                quotaWindows={quotaWindows}
                onOpenWorkspace={handleOpenWorkspace}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}

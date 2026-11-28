import type { WireOrchestrationV2PlanStep } from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { formatCompactDuration } from "../state/elapsedTimer.ts";
import {
  groupFleetAgentsByWave,
  selectFleetAgentsForThread,
  type FleetAgentEntry,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { resolveFirstOperatorPendingRequestId } from "../state/subagentDetails.ts";
import { describeAgentStatus, summarizeFleet } from "../state/subagentFormat.ts";
import {
  selectActiveRun,
  selectPendingOperatorActions,
  selectStickyTodoPlan,
  type StickyTodoPlan,
} from "../state/threadSync.ts";
import {
  FOUR_ZONE_INSPECT_BREAKPOINT_PX,
  readViewportWidth,
  resolveEffectiveFleetOpen,
} from "../state/workspaceLayout.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";

export interface RunControlBarProps {
  readonly threadId: string;
  readonly fleetAgents?: ReadonlyArray<FleetAgentEntry> | undefined;
  readonly fleetWaves?: ReadonlyArray<FleetWaveGroup> | undefined;
  readonly fleetVisible?: boolean | undefined;
}

const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<never> = [];

function PlanStateIcon({ state }: { readonly state: StickyTodoPlan["overallState"] }) {
  switch (state) {
    case "running":
      return <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />;
    case "completed":
      return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--status-success)]" />;
    case "failed":
      return <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-failed)]" />;
    case "paused":
      return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]" />;
    case "pending":
      return (
        <span
          aria-hidden="true"
          className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-[var(--ink-muted)]"
        />
      );
  }
}

function segmentColorClass(status: WireOrchestrationV2PlanStep["status"]): string {
  switch (status) {
    case "completed":
      return "bg-[var(--status-success)]";
    case "running":
      return "bg-[var(--status-working)]";
    case "failed":
      return "bg-[var(--status-failed)]";
    case "skipped":
      return "bg-[var(--ink-muted)]/35";
    case "pending":
      return "bg-[var(--surface-active)]";
  }
}

function parseOptionalIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function DrawerAgentRow({
  agent,
  dotColorVar,
  statusLabel,
  needsAttention,
  onInspect,
  onReview,
}: {
  readonly agent: FleetAgentEntry;
  readonly dotColorVar: string;
  readonly statusLabel: string;
  readonly needsAttention: boolean;
  readonly onInspect: () => void;
  readonly onReview: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-[var(--radius-control)] px-2 py-1 text-2xs hover:bg-[var(--surface-hover)]">
      <button
        type="button"
        onClick={onInspect}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
      >
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: dotColorVar }}
        />
        <span className="min-w-0 truncate font-medium text-[var(--ink-primary)]">
          {agent.title}
        </span>
        <span className="shrink-0 text-[var(--ink-muted)]">{statusLabel}</span>
      </button>
      {needsAttention ? (
        <button
          type="button"
          onClick={onReview}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 text-2xs font-medium text-[var(--status-needs-you)] hover:opacity-90"
        >
          Review
        </button>
      ) : (
        <ElapsedTimer
          startedAtMs={agent.startedAtMs}
          completedAtMs={agent.completedAtMs}
          format="compact"
          className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
        />
      )}
    </div>
  );
}

export const RunControlBar = memo(function RunControlBar({
  threadId,
  fleetAgents: providedFleetAgents,
  fleetWaves: providedFleetWaves,
  fleetVisible,
}: RunControlBarProps) {
  const projection = useCockpitStore((state) => state.activeThread.projection);
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const threadSubagentsEntries = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
  );
  const expanded = useCockpitStore(
    (state) => state.runControlBarExpandedByThreadId[threadId] ?? false,
  );
  const dismissedPlanKey = useCockpitStore(
    (state) => state.dismissedCompletedPlanKeyByThreadId[threadId] ?? null,
  );
  const fleetOpenOverride = useCockpitStore((state) => state.fleetOpenByThreadId[threadId]);
  const hasInspectedChild = useCockpitStore((state) => state.inspectedChild.target !== null);
  const halfTileMode = useCockpitStore((state) => state.halfTileMode);

  const toggleRunControlBar = useCockpitStore((state) => state.toggleRunControlBar);
  const setRunControlBarExpanded = useCockpitStore((state) => state.setRunControlBarExpanded);
  const dismissCompletedPlan = useCockpitStore((state) => state.dismissCompletedPlan);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const requestFocusNeedsYou = useCockpitStore((state) => state.requestFocusNeedsYou);
  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);

  const sectionRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const computedFleetAgents = useMemo(
    () =>
      providedFleetAgents ??
      selectFleetAgentsForThread({
        threadId,
        telemetryByKey: subagentTelemetryByKey,
        summaries: threadSubagentsEntries,
        projection,
      }),
    [providedFleetAgents, projection, subagentTelemetryByKey, threadId, threadSubagentsEntries],
  );

  const computedFleetWaves = useMemo(
    () => providedFleetWaves ?? groupFleetAgentsByWave(computedFleetAgents, "all", threadsById),
    [computedFleetAgents, providedFleetWaves, threadsById],
  );

  const stickyTodo = useMemo(() => selectStickyTodoPlan(projection), [projection]);
  const activeRun = useMemo(() => selectActiveRun(projection), [projection]);
  const parentPendingActions = useMemo(
    () => selectPendingOperatorActions(projection),
    [projection],
  );
  const fleetSummary = useMemo(
    () => summarizeFleet(computedFleetAgents, threadsById),
    [computedFleetAgents, threadsById],
  );

  const shellThread = threadsById[threadId] ?? null;
  const isDismissed =
    stickyTodo !== null &&
    dismissedPlanKey === stickyTodo.planId &&
    !stickyTodo.isFromActiveRun &&
    (stickyTodo.overallState === "completed" || stickyTodo.isFromEarlierTurn);
  const visiblePlan = isDismissed ? null : stickyTodo;
  const isFleetOnlyMode = visiblePlan === null && fleetSummary.running + fleetSummary.needsYou > 0;
  const isBarVisible = visiblePlan !== null || isFleetOnlyMode;

  const closeDrawerAndRestoreFocus = useCallback(() => {
    setRunControlBarExpanded(threadId, false);
    triggerRef.current?.focus();
  }, [setRunControlBarExpanded, threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses expanded RunControlBar overlay drawer on document-level Escape or outside click
  useEffect(() => {
    if (!isBarVisible || !expanded) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && sectionRef.current?.contains(target)) return;
      setRunControlBarExpanded(threadId, false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        event.stopPropagation();
        closeDrawerAndRestoreFocus();
      }
    };
    globalThis.document?.addEventListener("mousedown", handlePointerDown);
    globalThis.window?.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document?.removeEventListener("mousedown", handlePointerDown);
      globalThis.window?.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [closeDrawerAndRestoreFocus, expanded, isBarVisible, setRunControlBarExpanded, threadId]);

  const handleSectionKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      expanded &&
      event.key === "Escape" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      closeDrawerAndRestoreFocus();
    }
  };

  const pendingActionTarget = (() => {
    const parentRequestIds = new Set(
      parentPendingActions.map((action) =>
        action.kind === "secret" ? action.turnItemId : action.requestId,
      ),
    );
    let distinctFleetNeedsYou = 0;
    for (const agent of computedFleetAgents) {
      const childShell =
        agent.childThreadId !== null ? (threadsById[agent.childThreadId] ?? null) : null;
      const desc = describeAgentStatus(agent, childShell);
      if (!desc.needsOperatorAttention) continue;
      const reqId = resolveFirstOperatorPendingRequestId(agent, threadsById);
      if (reqId !== null && parentRequestIds.has(reqId)) continue;
      distinctFleetNeedsYou += 1;
    }
    const totalPending = parentPendingActions.length + distinctFleetNeedsYou;
    if (parentPendingActions.length > 0) {
      const first = parentPendingActions[0]!;
      const label =
        first.kind === "approval"
          ? first.item?.prompt || "Approval needed"
          : first.kind === "question"
            ? first.item?.questions[0]?.question || "Input needed"
            : first.item.label || "Secret needed";
      return {
        summary:
          totalPending > 1 ? `${totalPending} actions need you · ${label}` : `Needs you · ${label}`,
        count: totalPending,
        childKey: null as string | null,
        requestId: first.kind === "secret" ? first.turnItemId : first.requestId,
      };
    }

    for (const agent of computedFleetAgents) {
      const childShell =
        agent.childThreadId !== null ? (threadsById[agent.childThreadId] ?? null) : null;
      const desc = describeAgentStatus(agent, childShell);
      if (desc.needsOperatorAttention) {
        const detail = desc.detail
          ? `${agent.title}: ${desc.detail}`
          : `${agent.title}: ${desc.label}`;
        return {
          summary:
            totalPending > 1
              ? `${totalPending} actions need you · ${detail}`
              : `Needs you · ${detail}`,
          count: Math.max(1, totalPending),
          childKey: agent.key as string | null,
          requestId: resolveFirstOperatorPendingRequestId(agent, threadsById),
        };
      }
    }

    return null;
  })();

  const activeWave = useMemo(() => {
    return (
      computedFleetWaves.find((wave) => wave.activeCount > 0 || wave.needsYouCount > 0) ??
      computedFleetWaves[0] ??
      null
    );
  }, [computedFleetWaves]);

  const { wavesByStepId, unattributedWaves } = useMemo(() => {
    const byStep = new Map<string, FleetWaveGroup[]>();
    const unattributed: FleetWaveGroup[] = [];
    if (visiblePlan === null) {
      return { wavesByStepId: byStep, unattributedWaves: computedFleetWaves };
    }

    const runningStep = visiblePlan.activeSteps[0] ?? null;
    for (const wave of computedFleetWaves) {
      let matchedStepId: string | null = null;
      if (wave.startedAtMs > 0) {
        for (const step of visiblePlan.steps) {
          if (step.status === "pending" || step.status === "skipped") continue;
          const anchorMs = parseOptionalIsoMs(step.durationAnchorAt);
          if (anchorMs === null) continue;
          const endMs =
            step.status === "running"
              ? Number.POSITIVE_INFINITY
              : step.durationMs !== undefined
                ? anchorMs + step.durationMs
                : anchorMs;
          if (wave.startedAtMs >= anchorMs && wave.startedAtMs <= endMs) {
            matchedStepId = step.id;
            break;
          }
        }
      }
      if (
        matchedStepId === null &&
        runningStep !== null &&
        (wave.activeCount > 0 || wave.needsYouCount > 0)
      ) {
        matchedStepId = runningStep.id;
      }
      if (matchedStepId !== null) {
        const list = byStep.get(matchedStepId);
        if (list === undefined) {
          byStep.set(matchedStepId, [wave]);
        } else {
          list.push(wave);
        }
      } else {
        unattributed.push(wave);
      }
    }
    return { wavesByStepId: byStep, unattributedWaves: unattributed };
  }, [computedFleetWaves, visiblePlan]);

  if (!isBarVisible) {
    return null;
  }

  const canDismiss =
    visiblePlan !== null &&
    !visiblePlan.isFromActiveRun &&
    (visiblePlan.overallState === "completed" || visiblePlan.isFromEarlierTurn);
  const activeStep = visiblePlan?.activeSteps[0] ?? null;
  const activeStepAnchorMs = parseOptionalIsoMs(activeStep?.durationAnchorAt);
  const extraActiveStepCount =
    visiblePlan !== null && visiblePlan.activeSteps.length > 1
      ? visiblePlan.activeSteps.length - 1
      : 0;

  const isWaitingOnChildren =
    (activeRun?.status === "waiting" && fleetSummary.running > 0) ||
    shellThread?.blockedOnThreadWait === true;
  const waitingAgentCount = Math.max(
    fleetSummary.running,
    shellThread?.activeSubagentCount ?? 0,
    1,
  );

  const failedStep =
    visiblePlan?.steps.find((step) => step.status === "failed") ??
    visiblePlan?.activeSteps[0] ??
    visiblePlan?.nextPendingStep ??
    null;

  const pulseAgents = computedFleetAgents.slice(0, 4);

  const handleInspectAgent = (agent: FleetAgentEntry) => {
    inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
    setRunControlBarExpanded(threadId, false);
  };

  const handleReviewAgent = (agent: FleetAgentEntry) => {
    requestFocusNeedsYou({
      childKey: agent.key,
      requestId: resolveFirstOperatorPendingRequestId(agent, threadsById),
    });
    setRunControlBarExpanded(threadId, false);
  };

  const renderPriorityNarrative = () => {
    if (pendingActionTarget !== null) {
      return (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {visiblePlan === null || visiblePlan.overallState !== "paused" ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--status-needs-you)]" />
          ) : null}
          <span className="truncate text-xs font-medium text-[var(--status-needs-you)]">
            {pendingActionTarget.summary}
          </span>
        </span>
      );
    }

    if (visiblePlan === null) {
      const waveLabel = activeWave?.label ?? "Fleet";
      return (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
          <CircleDashed className="h-3.5 w-3.5 shrink-0 text-[var(--status-working)]" />
          <span className="shrink-0 font-medium text-[var(--ink-primary)]">{waveLabel}</span>
          <span className="tabular-nums shrink-0 text-[var(--ink-secondary)]">
            · {fleetSummary.running}/{fleetSummary.total} running
          </span>
          {activeWave !== null && activeWave.startedAtMs > 0 ? (
            <>
              <span className="shrink-0 text-[var(--ink-muted)]">·</span>
              <ElapsedTimer
                startedAtMs={activeWave.startedAtMs}
                completedAtMs={null}
                format="detailed"
                className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
              />
            </>
          ) : null}
        </span>
      );
    }

    if (visiblePlan.overallState === "failed") {
      return (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
          <span className="truncate font-medium text-[var(--status-failed)]">
            {failedStep ? `Stopped at "${failedStep.text}"` : "Stopped with error"}
          </span>
          {visiblePlan.isFromEarlierTurn ? (
            <span className="shrink-0 text-2xs text-[var(--ink-muted)]">· earlier turn</span>
          ) : null}
        </span>
      );
    }

    if (isWaitingOnChildren) {
      return (
        <span className="tabular-nums min-w-0 flex-1 truncate text-xs font-medium text-[var(--ink-primary)]">
          Waiting on {waitingAgentCount} {waitingAgentCount === 1 ? "agent" : "agents"}
          {fleetSummary.done > 0 ? ` · ${fleetSummary.done} done` : ""}
        </span>
      );
    }

    if (activeStep !== null) {
      return (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-xs font-medium text-[var(--ink-primary)]">
            {activeStep.text}
          </span>
          {extraActiveStepCount > 0 ? (
            <span className="tabular-nums shrink-0 rounded-[var(--radius-chip)] bg-[var(--status-working-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-working)]">
              +{extraActiveStepCount} active
            </span>
          ) : null}
          {activeStepAnchorMs !== null ? (
            <ElapsedTimer
              startedAtMs={activeStepAnchorMs}
              completedAtMs={null}
              format="compact"
              className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
            />
          ) : null}
        </span>
      );
    }

    if (visiblePlan.isFromActiveRun && visiblePlan.nextPendingStep !== null) {
      return (
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--ink-secondary)]">
          Next: {visiblePlan.nextPendingStep.text}
        </span>
      );
    }

    if (!visiblePlan.isFromActiveRun && visiblePlan.nextPendingStep !== null) {
      return (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-xs text-[var(--ink-secondary)]">
            Paused · Next: {visiblePlan.nextPendingStep.text}
          </span>
          {visiblePlan.isFromEarlierTurn ? (
            <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)]">
              earlier turn
            </span>
          ) : null}
        </span>
      );
    }

    return (
      <span className="min-w-0 flex-1 truncate text-xs text-[var(--ink-secondary)]">
        {visiblePlan.explanation ||
          `All ${visiblePlan.total} ${visiblePlan.total === 1 ? "step" : "steps"} completed`}
      </span>
    );
  };

  const liveAnnouncement =
    visiblePlan !== null
      ? `${visiblePlan.completed} of ${visiblePlan.total} tasks completed${
          visiblePlan.currentStep ? `, running ${visiblePlan.currentStep}` : ""
        }`
      : `${fleetSummary.running} of ${fleetSummary.total} agents running`;

  const drawerCountParts: string[] = [];
  if (visiblePlan !== null) {
    drawerCountParts.push(`${visiblePlan.completed} done`);
    if (visiblePlan.running > 0) drawerCountParts.push(`${visiblePlan.running} active`);
    if (visiblePlan.failed > 0) drawerCountParts.push(`${visiblePlan.failed} failed`);
    if (visiblePlan.skipped > 0) drawerCountParts.push(`${visiblePlan.skipped} skipped`);
  }

  const renderViewportWidth = readViewportWidth();
  const effectiveFleetVisible =
    fleetVisible ??
    resolveEffectiveFleetOpen(renderViewportWidth, fleetSummary.total, fleetOpenOverride);
  const canFleetCoexistWithInspector =
    renderViewportWidth >= FOUR_ZONE_INSPECT_BREAKPOINT_PX && halfTileMode !== "inspect";
  const willReplaceInspector = hasInspectedChild && !canFleetCoexistWithInspector;
  const fleetPulseAriaLabel =
    willReplaceInspector || !effectiveFleetVisible ? "Open fleet rail" : "Close fleet rail";

  return (
    <section
      ref={sectionRef}
      aria-label="Task list"
      onKeyDown={handleSectionKeyDown}
      className="relative z-[var(--z-sticky)] shrink-0 border-b border-[var(--hairline-subtle)] bg-[var(--surface-panel)] px-4"
    >
      <span className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </span>

      <div className="mx-auto flex h-9 w-full max-w-[var(--stream-measure)] items-center gap-2.5">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => toggleRunControlBar(threadId)}
          aria-expanded={expanded}
          aria-controls="sticky-todo-drawer"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] py-1 text-left focus-visible:outline-2"
        >
          {visiblePlan !== null ? (
            <span className="flex shrink-0 items-center gap-2">
              <PlanStateIcon state={visiblePlan.overallState} />
              <span
                role="progressbar"
                aria-label="Task progress"
                aria-valuemin={0}
                aria-valuenow={visiblePlan.completed}
                aria-valuemax={visiblePlan.total}
                className="hidden h-[3.5px] w-16 shrink-0 items-center gap-[2px] sm:flex"
              >
                {visiblePlan.total <= 12 ? (
                  visiblePlan.steps.map((step) => (
                    <span
                      key={step.id}
                      className={`h-full flex-1 rounded-[1px] ${segmentColorClass(step.status)}`}
                    />
                  ))
                ) : (
                  <span className="flex h-full w-full overflow-hidden rounded-[1px] bg-[var(--surface-active)]">
                    {visiblePlan.completed > 0 ? (
                      <span
                        className="h-full bg-[var(--status-success)]"
                        style={{ width: `${(visiblePlan.completed / visiblePlan.total) * 100}%` }}
                      />
                    ) : null}
                    {visiblePlan.running > 0 ? (
                      <span
                        className="h-full bg-[var(--status-working)]"
                        style={{ width: `${(visiblePlan.running / visiblePlan.total) * 100}%` }}
                      />
                    ) : null}
                    {visiblePlan.failed > 0 ? (
                      <span
                        className="h-full bg-[var(--status-failed)]"
                        style={{ width: `${(visiblePlan.failed / visiblePlan.total) * 100}%` }}
                      />
                    ) : null}
                    {visiblePlan.skipped > 0 ? (
                      <span
                        className="h-full bg-[var(--ink-muted)]/35"
                        style={{ width: `${(visiblePlan.skipped / visiblePlan.total) * 100}%` }}
                      />
                    ) : null}
                  </span>
                )}
              </span>
              <span className="tabular-nums shrink-0 font-mono text-2xs font-medium text-[var(--ink-primary)]">
                {visiblePlan.completed}/{visiblePlan.total}
              </span>
            </span>
          ) : null}

          {renderPriorityNarrative()}
        </button>

        {pendingActionTarget !== null ? (
          <button
            type="button"
            onClick={() =>
              requestFocusNeedsYou(
                pendingActionTarget.childKey !== null
                  ? {
                      childKey: pendingActionTarget.childKey,
                      requestId: pendingActionTarget.requestId,
                    }
                  : { requestId: pendingActionTarget.requestId },
              )
            }
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--status-needs-you-surface)] px-2 py-0.5 text-2xs font-medium text-[var(--status-needs-you)] hover:opacity-90"
          >
            Review
          </button>
        ) : null}

        <div className="flex shrink-0 items-center gap-1">
          {fleetSummary.total > 0 ? (
            <button
              type="button"
              onClick={() => {
                const current = useCockpitStore.getState();
                const viewportWidth = readViewportWidth();
                const isFleetCurrentlyVisible =
                  fleetVisible ??
                  resolveEffectiveFleetOpen(
                    viewportWidth,
                    fleetSummary.total,
                    current.fleetOpenByThreadId[threadId],
                  );
                const inspectorOpen = current.inspectedChild.target !== null;
                const canCoexist =
                  viewportWidth >= FOUR_ZONE_INSPECT_BREAKPOINT_PX &&
                  current.halfTileMode !== "inspect";
                if (inspectorOpen && !canCoexist) {
                  inspectSubagent(null);
                  if (current.halfTileMode === "inspect") {
                    current.setHalfTileMode("orchestrate");
                  }
                  setFleetRailOpen(threadId, true);
                  return;
                }
                setFleetRailOpen(threadId, !isFleetCurrentlyVisible);
              }}
              aria-label={fleetPulseAriaLabel}
              aria-pressed={effectiveFleetVisible && !willReplaceInspector}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] px-1.5 py-0.5 text-2xs text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <span className="flex items-center gap-0.5" aria-hidden="true">
                {pulseAgents.map((agent) => {
                  const childShell =
                    agent.childThreadId !== null
                      ? (threadsById[agent.childThreadId] ?? null)
                      : null;
                  const desc = describeAgentStatus(agent, childShell);
                  return (
                    <span
                      key={agent.key}
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: desc.dotColorVar }}
                    />
                  );
                })}
              </span>
              <span className="tabular-nums font-mono">
                {fleetSummary.running > 0
                  ? `${fleetSummary.running}/${fleetSummary.total}`
                  : `${fleetSummary.total} ${fleetSummary.total === 1 ? "agent" : "agents"}`}
              </span>
            </button>
          ) : null}

          {canDismiss ? (
            <button
              type="button"
              onClick={() => dismissCompletedPlan(threadId, visiblePlan.planId)}
              aria-label="Dismiss completed task list"
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => toggleRunControlBar(threadId)}
            aria-label={expanded ? "Collapse task list (Alt+T)" : "Expand task list (Alt+T)"}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="pointer-events-none absolute inset-x-0 top-full z-[var(--z-popover)] px-4 pt-1">
          <div className="pointer-events-auto mx-auto w-full max-w-[var(--stream-measure)] overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-popover)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] px-3 py-2 text-2xs text-[var(--ink-muted)]">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-[var(--ink-primary)]">
                  {visiblePlan?.explanation ||
                    (visiblePlan !== null ? "Task list" : "Active agents")}
                </span>
                {drawerCountParts.length > 0 ? (
                  <span className="tabular-nums shrink-0 font-mono">
                    {drawerCountParts.join(" · ")}
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <kbd className="cockpit-kbd">Alt+T</kbd>
                <kbd className="cockpit-kbd">Esc</kbd>
              </div>
            </div>

            {visiblePlan !== null ? (
              <ol
                id="sticky-todo-drawer"
                className="max-h-[min(42vh,320px)] divide-y divide-[var(--hairline-subtle)]/50 overflow-x-hidden overflow-y-auto p-1.5"
              >
                {visiblePlan.steps.map((step) => {
                  const anchorMs = parseOptionalIsoMs(step.durationAnchorAt);
                  const stepWaves = wavesByStepId.get(step.id) ?? [];
                  const rowHighlight =
                    step.status === "running"
                      ? "border-l-2 border-l-[var(--status-working)] bg-[var(--status-working-surface)]/55"
                      : step.status === "failed"
                        ? "border-l-2 border-l-[var(--status-failed)] bg-[var(--status-failed-surface)]/55"
                        : "";
                  const textTone =
                    step.status === "completed"
                      ? "text-[var(--ink-muted)] line-through"
                      : step.status === "running"
                        ? "font-medium text-[var(--ink-primary)]"
                        : step.status === "failed"
                          ? "font-medium text-[var(--status-failed)]"
                          : step.status === "skipped"
                            ? "text-[var(--ink-muted)]"
                            : "text-[var(--ink-secondary)]";

                  return (
                    <li
                      key={step.id}
                      className={`rounded-[var(--radius-control)] px-2 py-1.5 text-xs ${rowHighlight}`}
                    >
                      <div className="flex items-start gap-2">
                        <PlanStepIcon status={step.status} className="mt-0.5" />
                        <span className={`min-w-0 flex-1 break-words ${textTone}`}>
                          {step.text}
                        </span>
                        {step.status === "running" && anchorMs !== null ? (
                          <ElapsedTimer
                            startedAtMs={anchorMs}
                            completedAtMs={null}
                            format="compact"
                            className="shrink-0 font-mono text-2xs text-[var(--status-working)]"
                          />
                        ) : (step.status === "completed" || step.status === "failed") &&
                          step.durationMs !== undefined &&
                          step.durationMs >= 1_000 ? (
                          <span className="tabular-nums shrink-0 font-mono text-2xs text-[var(--ink-muted)]">
                            {formatCompactDuration(step.durationMs)}
                          </span>
                        ) : null}
                      </div>

                      {stepWaves.length > 0 ? (
                        <div className="mt-1.5 ml-5 space-y-0.5 border-l border-[var(--hairline-subtle)] pl-2">
                          {stepWaves.flatMap((wave) =>
                            wave.agents.map((agent) => {
                              const childShell =
                                agent.childThreadId !== null
                                  ? (threadsById[agent.childThreadId] ?? null)
                                  : null;
                              const desc = describeAgentStatus(agent, childShell);
                              return (
                                <DrawerAgentRow
                                  key={agent.key}
                                  agent={agent}
                                  dotColorVar={desc.dotColorVar}
                                  statusLabel={desc.label}
                                  needsAttention={desc.needsOperatorAttention}
                                  onInspect={() => handleInspectAgent(agent)}
                                  onReview={() => handleReviewAgent(agent)}
                                />
                              );
                            }),
                          )}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            ) : null}

            {unattributedWaves.length > 0 ? (
              <div
                id={visiblePlan === null ? "sticky-todo-drawer" : undefined}
                className={`${
                  visiblePlan !== null ? "border-t border-[var(--hairline-subtle)]" : ""
                } max-h-48 overflow-x-hidden overflow-y-auto p-1.5`}
              >
                <p className="px-2 py-1 text-2xs font-medium text-[var(--ink-muted)]">Agents</p>
                <div className="space-y-0.5">
                  {unattributedWaves.flatMap((wave) =>
                    wave.agents.map((agent) => {
                      const childShell =
                        agent.childThreadId !== null
                          ? (threadsById[agent.childThreadId] ?? null)
                          : null;
                      const desc = describeAgentStatus(agent, childShell);
                      return (
                        <DrawerAgentRow
                          key={agent.key}
                          agent={agent}
                          dotColorVar={desc.dotColorVar}
                          statusLabel={desc.label}
                          needsAttention={desc.needsOperatorAttention}
                          onInspect={() => handleInspectAgent(agent)}
                          onReview={() => handleReviewAgent(agent)}
                        />
                      );
                    }),
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
});

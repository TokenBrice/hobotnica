import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import { rootSession } from "../state/chatWorkspace.ts";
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

import "../styles/kbd.css";
import { useT, type Translator } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { formatCompactDuration } from "../state/elapsedTimer.ts";
import {
  groupFleetAgentsByWave,
  selectFleetAgentsForThread,
  type FleetAgentEntry,
  type FleetWaveGroup,
} from "../state/fleetReducer.ts";
import { reviewFleetAgent } from "../state/attentionInbox.ts";
import { describeAgentStatus } from "../state/subagentFormat.ts";
import { selectVisibleStickyTodoPlan, type StickyTodoPlan } from "../state/threadSync.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";

export interface RunControlBarProps {
  readonly threadId: string;
  readonly fleetAgents?: ReadonlyArray<FleetAgentEntry> | undefined;
  readonly fleetWaves?: ReadonlyArray<FleetWaveGroup> | undefined;
}

const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<never> = [];

const KNOWN_AGENT_STATUS_LABELS: ReadonlySet<string> = new Set([
  "Paused",
  "Failed",
  "Timed out",
  "Rolled back",
  "Stopped",
  "Interrupted",
  "Done",
  "Needs input",
  "Needs secret",
  "Needs approval",
  "Asked parent",
  "Waiting on agents",
  "Working",
  "Starting",
  "Thinking",
  "Running command",
  "Editing file",
  "Reading file",
  "Searching files",
  "Searching web",
  "Fetching web page",
  "Running tool",
  "Delegating task",
]);

function translateAgentStatusLabel(label: string, t: Translator): string {
  if (KNOWN_AGENT_STATUS_LABELS.has(label)) return t(label);
  const waitingMatch = /^Waiting on (\d+) agents?$/u.exec(label);
  if (waitingMatch) {
    const count = Number(waitingMatch[1]);
    return count === 1
      ? t("Waiting on {count} agent", { count })
      : t("Waiting on {count} agents", { count });
  }
  return label;
}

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
  const t = useT("composer");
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
          {t("Review")}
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
}: RunControlBarProps) {
  const t = useT("composer");
  const projection = useCockpitStore((state) => rootSession(state, threadId).projection);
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

  const toggleRunControlBar = useCockpitStore((state) => state.toggleRunControlBar);
  const setRunControlBarExpanded = useCockpitStore((state) => state.setRunControlBarExpanded);
  const dismissCompletedPlan = useCockpitStore((state) => state.dismissCompletedPlan);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);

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

  const visiblePlan = useMemo(
    () => selectVisibleStickyTodoPlan(projection, dismissedPlanKey),
    [dismissedPlanKey, projection],
  );
  const isBarVisible = visiblePlan !== null;

  const closeDrawerAndRestoreFocus = useCallback(() => {
    setRunControlBarExpanded(threadId, false);
    triggerRef.current?.focus();
  }, [setRunControlBarExpanded, threadId]);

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

  const wavesByStepId = useMemo(() => {
    const byStep = new Map<string, FleetWaveGroup[]>();
    if (visiblePlan === null) return byStep;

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
      }
    }
    return byStep;
  }, [computedFleetWaves, visiblePlan]);

  if (visiblePlan === null) {
    return null;
  }

  const canDismiss =
    !visiblePlan.isFromActiveRun &&
    (visiblePlan.overallState === "completed" || visiblePlan.isFromEarlierTurn);
  const activeStep = visiblePlan.activeSteps[0] ?? null;
  const activeStepAnchorMs = parseOptionalIsoMs(activeStep?.durationAnchorAt);
  const extraActiveStepCount =
    visiblePlan.activeSteps.length > 1 ? visiblePlan.activeSteps.length - 1 : 0;

  const failedStep =
    visiblePlan.steps.find((step) => step.status === "failed") ??
    visiblePlan.activeSteps[0] ??
    visiblePlan.nextPendingStep ??
    null;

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
    reviewFleetAgent(useCockpitStore.getState(), agent);
    setRunControlBarExpanded(threadId, false);
  };

  const renderPriorityNarrative = () => {
    if (visiblePlan.overallState === "failed") {
      return (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
          <span className="truncate font-medium text-[var(--status-failed)]">
            {failedStep
              ? t('Stopped at "{step}"', { step: failedStep.text })
              : t("Stopped with error")}
          </span>
          {visiblePlan.isFromEarlierTurn ? (
            <span className="shrink-0 text-2xs text-[var(--ink-muted)]">{t("· earlier turn")}</span>
          ) : null}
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
              {t("+{count} active", { count: extraActiveStepCount })}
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
          {t("Next: {step}", { step: visiblePlan.nextPendingStep.text })}
        </span>
      );
    }

    if (!visiblePlan.isFromActiveRun && visiblePlan.nextPendingStep !== null) {
      return (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-xs text-[var(--ink-secondary)]">
            {t("Paused · Next: {step}", { step: visiblePlan.nextPendingStep.text })}
          </span>
          {visiblePlan.isFromEarlierTurn ? (
            <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-2xs text-[var(--ink-muted)]">
              {t("earlier turn")}
            </span>
          ) : null}
        </span>
      );
    }

    return (
      <span className="min-w-0 flex-1 truncate text-xs text-[var(--ink-secondary)]">
        {visiblePlan.explanation ||
          (visiblePlan.total === 1
            ? t("All {count} step completed", { count: visiblePlan.total })
            : t("All {count} steps completed", { count: visiblePlan.total }))}
      </span>
    );
  };

  const liveAnnouncement = visiblePlan.currentStep
    ? t("{completed} of {total} tasks completed, running {step}", {
        completed: visiblePlan.completed,
        total: visiblePlan.total,
        step: visiblePlan.currentStep,
      })
    : t("{completed} of {total} tasks completed", {
        completed: visiblePlan.completed,
        total: visiblePlan.total,
      });

  const drawerCountParts = [t("{count} done", { count: visiblePlan.completed })];
  if (visiblePlan.running > 0) {
    drawerCountParts.push(t("{count} active", { count: visiblePlan.running }));
  }
  if (visiblePlan.failed > 0) {
    drawerCountParts.push(t("{count} failed", { count: visiblePlan.failed }));
  }
  if (visiblePlan.skipped > 0) {
    drawerCountParts.push(t("{count} skipped", { count: visiblePlan.skipped }));
  }

  return (
    <section
      ref={sectionRef}
      aria-label={t("Task list")}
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
          <span className="flex shrink-0 items-center gap-2">
            <PlanStateIcon state={visiblePlan.overallState} />
            <span
              role="progressbar"
              aria-label={t("Task progress")}
              aria-valuemin={0}
              aria-valuenow={visiblePlan.completed}
              aria-valuemax={visiblePlan.total}
              className="flex h-[3.5px] w-16 shrink-0 items-center gap-[2px]"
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

          {renderPriorityNarrative()}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {canDismiss ? (
            <button
              type="button"
              onClick={() => dismissCompletedPlan(threadId, visiblePlan.planId)}
              aria-label={t("Dismiss completed task list")}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => toggleRunControlBar(threadId)}
            aria-label={
              expanded
                ? t("Collapse task list ({keys})", { keys: SHORTCUT.plan })
                : t("Expand task list ({keys})", { keys: SHORTCUT.plan })
            }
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
                  {visiblePlan.explanation || t("Task list")}
                </span>
                <span className="tabular-nums shrink-0 font-mono">
                  {drawerCountParts.join(" · ")}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <kbd className="cockpit-kbd">{SHORTCUT.plan}</kbd>
                <kbd className="cockpit-kbd">Esc</kbd>
              </div>
            </div>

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
                      <span className={`min-w-0 flex-1 break-words ${textTone}`}>{step.text}</span>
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
                                statusLabel={translateAgentStatusLabel(desc.label, t)}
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
          </div>
        </div>
      ) : null}
    </section>
  );
});

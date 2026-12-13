import { rootSession } from "../../state/chatWorkspace.ts";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { memo, useId, useMemo, useRef, type KeyboardEvent } from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-plan.css";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { selectVisibleStickyTodoPlan, type StickyTodoPlan } from "../../state/threadSync.ts";
import { PlanStepIcon } from "../PlanStepIcon.tsx";

export interface SynapticPlanStripProps {
  readonly threadId: string;
}

// Above twelve steps per-step cells crowd a 440px StreamColumn, so cells start aggregating steps.
const MAX_PLAN_CELLS = 12;
const CELL_W = 8;
const CELL_H = 8;
const CELL_SKEW = 3;
const CELL_PITCH = CELL_W + 2;
const TICK_PAD = 3;

type PlanCellStatus = "completed" | "running" | "failed" | "pending" | "skipped";

function describeActiveStep(plan: StickyTodoPlan): string {
  if (plan.currentStep !== null) {
    const extra = plan.activeSteps.length - 1;
    return extra > 0 ? `${plan.currentStep} (+${extra} running)` : plan.currentStep;
  }
  if (plan.overallState === "completed") return "All steps complete";
  if (plan.failed > 0) return `${plan.failed} failed`;
  if (plan.nextPendingStep !== null) return `Next: ${plan.nextPendingStep.text}`;
  return plan.explanation ?? "Mission plan";
}

/** Splits `cells` LED cells across the plan buckets; any non-empty bucket keeps at least one cell. */
function aggregatePlanCells(
  counts: {
    readonly completed: number;
    readonly running: number;
    readonly failed: number;
    readonly total: number;
  },
  cells: number = MAX_PLAN_CELLS,
): ReadonlyArray<PlanCellStatus> {
  const total = Math.max(1, counts.total);
  const result: PlanCellStatus[] = [];
  let cursor = 0;
  let consumed = 0;
  for (const [status, count] of [
    ["completed", counts.completed],
    ["running", counts.running],
    ["failed", counts.failed],
  ] as const) {
    if (count <= 0) continue;
    consumed += count;
    const edge = Math.min(cells, Math.max(cursor + 1, Math.round((consumed / total) * cells)));
    for (; cursor < edge; cursor += 1) result.push(status);
  }
  for (; cursor < cells; cursor += 1) result.push("pending");
  return result;
}

function cellPoints(index: number): string {
  const x = index * CELL_PITCH;
  const top = TICK_PAD;
  const bottom = TICK_PAD + CELL_H;
  return `${x + CELL_SKEW},${top} ${x + CELL_SKEW + CELL_W},${top} ${x + CELL_W},${bottom} ${x},${bottom}`;
}

function PlanLedCells({
  statuses,
  attribute,
}: {
  readonly statuses: ReadonlyArray<{ readonly key: string; readonly status: PlanCellStatus }>;
  readonly attribute: "data-plan-dot" | "data-segment";
}) {
  const width = statuses.length * CELL_PITCH + CELL_SKEW;
  const height = CELL_H + TICK_PAD * 2;
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
      className="syn-plan-leds"
    >
      {statuses.map(({ key, status }, index) => {
        const cellAttr = { [attribute]: status };
        const x = index * CELL_PITCH + CELL_SKEW / 2;
        return (
          <g key={key} data-status={status} className="syn-plan-led" {...cellAttr}>
            <polygon points={cellPoints(index)} />
            {status === "running" ? (
              <>
                <rect className="syn-plan-led-tick" x={x + 1} y={0} width={CELL_W - 2} height={1} />
                <rect
                  className="syn-plan-led-tick"
                  x={x + 1}
                  y={height - 1}
                  width={CELL_W - 2}
                  height={1}
                />
              </>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function PlanProgress({ plan }: { readonly plan: StickyTodoPlan }) {
  const common = {
    role: "progressbar",
    "aria-label": "Mission plan progress",
    "aria-valuemin": 0,
    "aria-valuenow": plan.completed,
    "aria-valuemax": plan.total,
  } as const;
  if (plan.total <= MAX_PLAN_CELLS) {
    return (
      <span {...common} className="syn-plan-dots">
        <PlanLedCells
          attribute="data-plan-dot"
          statuses={plan.steps.map((step) => ({ key: step.id, status: step.status }))}
        />
      </span>
    );
  }
  const cells = aggregatePlanCells(plan);
  return (
    <span {...common} className="syn-plan-bar">
      <PlanLedCells
        attribute="data-segment"
        statuses={cells.map((status, index) => ({ key: String(index), status }))}
      />
    </span>
  );
}

export const SynapticPlanStrip = memo(function SynapticPlanStrip({
  threadId,
}: SynapticPlanStripProps) {
  const projection = useCockpitStore((state) =>
    rootSession(state, threadId).projection?.thread.id === threadId
      ? rootSession(state, threadId).projection
      : null,
  );
  const dismissedPlanKey = useCockpitStore(
    (state) => state.dismissedCompletedPlanKeyByThreadId[threadId] ?? null,
  );
  // Shares Alt+T expansion with the classic task bar so the shortcut drives both views.
  const expanded = useCockpitStore(
    (state) => state.runControlBarExpandedByThreadId[threadId] ?? false,
  );
  const toggleRunControlBar = useCockpitStore((state) => state.toggleRunControlBar);
  const setRunControlBarExpanded = useCockpitStore((state) => state.setRunControlBarExpanded);
  const dismissCompletedPlan = useCockpitStore((state) => state.dismissCompletedPlan);

  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const plan = useMemo(
    () => selectVisibleStickyTodoPlan(projection, dismissedPlanKey),
    [dismissedPlanKey, projection],
  );

  if (plan === null) return null;

  const canDismiss =
    !plan.isFromActiveRun && (plan.overallState === "completed" || plan.isFromEarlierTurn);
  const activeLabel = describeActiveStep(plan);

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !expanded) return;
    event.preventDefault();
    event.stopPropagation();
    setRunControlBarExpanded(threadId, false);
    toggleRef.current?.focus();
  };

  return (
    <section
      aria-label="Mission plan"
      data-synaptic-plan-strip=""
      data-state={plan.overallState}
      onKeyDown={handleKeyDown}
      className="syn-surface-rim syn-plan"
    >
      <div className="syn-plan-row">
        <span aria-hidden="true" className="syn-plan-eyebrow">
          Mission plan
        </span>
        <PlanProgress plan={plan} />
        <span data-plan-count="" className="syn-plan-count">
          {plan.completed}/{plan.total} steps
        </span>
        <span data-plan-active="" title={activeLabel} className="syn-plan-active">
          {activeLabel}
        </span>
        {canDismiss ? (
          <button
            type="button"
            data-icon-only="true"
            aria-label="Dismiss completed mission plan"
            title="Dismiss"
            onClick={() => dismissCompletedPlan(threadId, plan.planId)}
            className="syn-plan-btn"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
        <button
          ref={toggleRef}
          type="button"
          data-icon-only="true"
          aria-expanded={expanded}
          aria-controls={listId}
          aria-label={expanded ? "Collapse mission plan (Alt+T)" : "Expand mission plan (Alt+T)"}
          title="Steps (Alt+T)"
          onClick={() => toggleRunControlBar(threadId)}
          className="syn-plan-btn"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </button>
      </div>

      {expanded ? (
        <ol id={listId} aria-label="Mission plan steps" className="syn-plan-list">
          {plan.steps.map((step) => (
            <li
              key={step.id}
              data-plan-step={step.id}
              data-status={step.status}
              className="syn-plan-step"
            >
              <PlanStepIcon status={step.status} />
              <span>{step.text}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
});

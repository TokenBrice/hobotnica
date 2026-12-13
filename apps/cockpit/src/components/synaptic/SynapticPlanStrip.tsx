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

// Above eight steps dots crowd a 440px StreamColumn, so progress switches to a segmented bar.
const MAX_PLAN_DOTS = 8;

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

function PlanProgress({ plan }: { readonly plan: StickyTodoPlan }) {
  const common = {
    role: "progressbar",
    "aria-label": "Mission plan progress",
    "aria-valuemin": 0,
    "aria-valuenow": plan.completed,
    "aria-valuemax": plan.total,
  } as const;
  if (plan.total <= MAX_PLAN_DOTS) {
    return (
      <span {...common} className="syn-plan-dots">
        {plan.steps.map((step) => (
          <span
            key={step.id}
            data-plan-dot={step.status}
            data-status={step.status}
            className="syn-plan-dot"
          />
        ))}
      </span>
    );
  }
  const segments = [
    ["completed", plan.completed],
    ["running", plan.running],
    ["failed", plan.failed],
  ] as const;
  return (
    <span {...common} className="syn-plan-bar">
      {segments.map(([segment, count]) =>
        count > 0 ? (
          <span
            key={segment}
            data-segment={segment}
            style={{ width: `${(count / plan.total) * 100}%` }}
          />
        ) : null,
      )}
    </span>
  );
}

export const SynapticPlanStrip = memo(function SynapticPlanStrip({
  threadId,
}: SynapticPlanStripProps) {
  const projection = useCockpitStore((state) =>
    state.activeThread.projection?.thread.id === threadId ? state.activeThread.projection : null,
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

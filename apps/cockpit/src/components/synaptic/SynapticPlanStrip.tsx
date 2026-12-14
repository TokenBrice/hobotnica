import { SHORTCUT } from "../../state/workspaceShortcuts.ts";
import type { WireOrchestrationV2PlanStep } from "@hobotnica/contracts/cockpitWireTypes";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { memo, useId, useMemo, useRef, type KeyboardEvent } from "react";

import "../../styles/cyber-hud.css";
import "../../styles/kbd.css";
import "../../styles/synaptic-plan.css";
import { getT, useT, type Translator } from "../../i18n/index.ts";
import { rootSession } from "../../state/chatWorkspace.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { formatCompactDuration } from "../../state/elapsedTimer.ts";
import { selectVisibleStickyTodoPlan, type StickyTodoPlan } from "../../state/threadSync.ts";
import { ElapsedTimer } from "../ElapsedTimer.tsx";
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

type PlanCellStatus = WireOrchestrationV2PlanStep["status"];
type TraceTone = "completed" | "running" | "failed" | "skipped" | "pending";

interface FeaturedObjective {
  readonly kind: "running" | "failed" | "paused" | "pending";
  readonly label: string;
  readonly step: WireOrchestrationV2PlanStep;
  readonly ordinal: number;
  readonly extraRunning: number;
}

function overallStateLabel(state: StickyTodoPlan["overallState"], t: Translator): string {
  switch (state) {
    case "running":
      return t("Active");
    case "completed":
      return t("Complete");
    case "failed":
      return t("Failed");
    case "paused":
      return t("Paused");
    case "pending":
      return t("Queued");
  }
}

function stepStatusSr(status: PlanCellStatus, t: Translator): string {
  switch (status) {
    case "completed":
      return t("completed");
    case "running":
      return t("active");
    case "failed":
      return t("failed");
    case "skipped":
      return t("skipped");
    case "pending":
      return t("pending");
  }
}

function stepBadgeLabel(status: PlanCellStatus, t: Translator): string | undefined {
  switch (status) {
    case "running":
      return t("Active");
    case "failed":
      return t("Failed");
    case "skipped":
      return t("Skipped");
    default:
      return undefined;
  }
}

function parseOptionalIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatStepIndex(ordinal: number, total: number): string {
  return String(ordinal).padStart(total >= 100 ? 3 : 2, "0");
}

function describeActiveStep(plan: StickyTodoPlan, t: Translator): string {
  if (plan.currentStep !== null) {
    const extra = plan.activeSteps.length - 1;
    return extra > 0
      ? t("{step} (+{count} running)", { step: plan.currentStep, count: extra })
      : plan.currentStep;
  }
  if (plan.overallState === "completed") return t("All steps complete");
  if (plan.failed > 0) return t("{count} failed", { count: plan.failed });
  if (plan.nextPendingStep !== null) return t("Next: {step}", { step: plan.nextPendingStep.text });
  return plan.explanation ?? t("Mission plan");
}

function selectFeaturedObjective(plan: StickyTodoPlan): FeaturedObjective | null {
  const t = getT("fleet");
  const firstActive = plan.activeSteps[0];
  if (firstActive !== undefined) {
    const index = plan.steps.findIndex((step) => step.id === firstActive.id);
    return {
      kind: "running",
      label: t("Current objective"),
      step: firstActive,
      ordinal: index >= 0 ? index + 1 : 1,
      extraRunning: Math.max(0, plan.activeSteps.length - 1),
    };
  }
  if (plan.failed > 0) {
    const index = plan.steps.findIndex((step) => step.status === "failed");
    const failedStep = index >= 0 ? plan.steps[index] : undefined;
    if (failedStep !== undefined) {
      return {
        kind: "failed",
        label: t("Failed step"),
        step: failedStep,
        ordinal: index + 1,
        extraRunning: 0,
      };
    }
  }
  if (plan.overallState !== "completed" && plan.nextPendingStep !== null) {
    const nextStep = plan.nextPendingStep;
    const index = plan.steps.findIndex((step) => step.id === nextStep.id);
    const paused = plan.overallState === "paused";
    return {
      kind: paused ? "paused" : "pending",
      label: paused ? t("Paused before step") : t("Next objective"),
      step: nextStep,
      ordinal: index >= 0 ? index + 1 : 1,
      extraRunning: 0,
    };
  }
  return null;
}

function traceSegmentTone(from: PlanCellStatus, to: PlanCellStatus): TraceTone {
  if (from === "failed" || to === "failed") return "failed";
  if (from === "skipped" || to === "skipped") return "skipped";
  if (from === "completed" && to === "running") return "running";
  if (from === "completed" && to === "completed") return "completed";
  return "pending";
}

function buildPlanSummaryParts(
  plan: StickyTodoPlan,
  t: Translator,
): ReadonlyArray<{ readonly key: string; readonly tone: TraceTone; readonly text: string }> {
  const pending = Math.max(
    0,
    plan.total - plan.completed - plan.running - plan.failed - plan.skipped,
  );
  const parts: Array<{ readonly key: string; readonly tone: TraceTone; readonly text: string }> =
    [];
  if (plan.completed > 0) {
    parts.push({
      key: "completed",
      tone: "completed",
      text: t("{count} done", { count: plan.completed }),
    });
  }
  if (plan.running > 0) {
    parts.push({
      key: "running",
      tone: "running",
      text: t("{count} active", { count: plan.running }),
    });
  }
  if (plan.failed > 0) {
    parts.push({
      key: "failed",
      tone: "failed",
      text: t("{count} failed", { count: plan.failed }),
    });
  }
  if (plan.skipped > 0) {
    parts.push({
      key: "skipped",
      tone: "skipped",
      text: t("{count} skipped", { count: plan.skipped }),
    });
  }
  if (pending > 0) {
    parts.push({ key: "pending", tone: "pending", text: t("{count} queued", { count: pending }) });
  }
  return parts;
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
  const t = useT("fleet");
  const common = {
    role: "progressbar",
    "aria-label": t("Mission plan progress"),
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

function StepTiming({ step }: { readonly step: WireOrchestrationV2PlanStep }) {
  const anchorMs = parseOptionalIsoMs(step.durationAnchorAt);
  if (step.status === "running" && anchorMs !== null) {
    return (
      <ElapsedTimer
        startedAtMs={anchorMs}
        completedAtMs={null}
        format="compact"
        className="syn-plan-step-time"
      />
    );
  }
  if (
    (step.status === "completed" || step.status === "failed") &&
    step.durationMs !== undefined &&
    step.durationMs >= 1_000
  ) {
    return <span className="syn-plan-step-time">{formatCompactDuration(step.durationMs)}</span>;
  }
  return null;
}

export const SynapticPlanStrip = memo(function SynapticPlanStrip({
  threadId,
}: SynapticPlanStripProps) {
  const t = useT("fleet");
  const projection = useCockpitStore((state) =>
    rootSession(state, threadId).projection?.thread.id === threadId
      ? rootSession(state, threadId).projection
      : null,
  );
  const dismissedPlanKey = useCockpitStore(
    (state) => state.dismissedCompletedPlanKeyByThreadId[threadId] ?? null,
  );
  // Shares Ctrl+T expansion with the classic task bar so the shortcut drives both views.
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
  const activeLabel = describeActiveStep(plan, t);
  const explanation = plan.explanation?.trim() ?? "";
  const objective = expanded ? selectFeaturedObjective(plan) : null;
  const summaryParts = expanded ? buildPlanSummaryParts(plan, t) : [];
  const toggleValues = {
    keys: SHORTCUT.plan,
    done: plan.completed,
    count: plan.total,
    active: activeLabel,
  };
  const toggleAriaLabel = expanded
    ? t("Collapse mission plan, {done} of {count} steps, {active} ({keys})", toggleValues)
    : t("Expand mission plan, {done} of {count} steps, {active} ({keys})", toggleValues);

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
    setRunControlBarExpanded(threadId, false);
    toggleRef.current?.focus();
  };

  return (
    <section
      aria-label={t("Mission plan")}
      data-synaptic-plan-strip=""
      data-state={plan.overallState}
      data-expanded={expanded ? "true" : "false"}
      onKeyDown={handleKeyDown}
      className="syn-surface-rim syn-plan"
    >
      <div className="syn-plan-row">
        <button
          ref={toggleRef}
          type="button"
          data-plan-toggle=""
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-label={toggleAriaLabel}
          title={
            expanded
              ? t("Collapse mission plan ({keys})", { keys: SHORTCUT.plan })
              : t("Expand mission plan ({keys})", { keys: SHORTCUT.plan })
          }
          onClick={() => toggleRunControlBar(threadId)}
          className="syn-plan-toggle"
        >
          <span aria-hidden="true" className="syn-plan-eyebrow">
            {t("Mission plan")}
          </span>
          <PlanProgress plan={plan} />
          <span data-plan-count="" className="syn-plan-count">
            {t("{done}/{count} steps", { done: plan.completed, count: plan.total })}
          </span>
          <span data-plan-active="" title={activeLabel} className="syn-plan-active">
            {activeLabel}
          </span>
          <span aria-hidden="true" className="syn-plan-chevron">
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </span>
        </button>

        {canDismiss ? (
          <button
            type="button"
            data-icon-only="true"
            data-plan-dismiss=""
            aria-label={t("Dismiss completed mission plan")}
            title={t("Dismiss")}
            onClick={() => dismissCompletedPlan(threadId, plan.planId)}
            className="syn-plan-dismiss"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div data-plan-drawer="" className="syn-plan-drawer">
          <div className="syn-plan-log-head">
            <div className="syn-plan-log-meta">
              <span data-plan-status-stamp={plan.overallState} className="syn-plan-status-stamp">
                {overallStateLabel(plan.overallState, t)}
              </span>
              <span data-plan-summary="" className="syn-plan-summary">
                {summaryParts.map((part, index) => (
                  <span key={part.key} className="syn-plan-summary-item">
                    {index > 0 ? (
                      <span aria-hidden="true" className="syn-plan-summary-sep">
                        ·
                      </span>
                    ) : null}
                    <span data-tone={part.tone}>{part.text}</span>
                  </span>
                ))}
              </span>
            </div>
            <div aria-hidden="true" className="syn-plan-kbd-hints">
              <kbd className="cockpit-kbd">{SHORTCUT.plan}</kbd>
              <kbd className="cockpit-kbd">Esc</kbd>
            </div>
          </div>

          {explanation.length > 0 ? (
            <p data-plan-explanation="" className="syn-plan-note">
              {explanation}
            </p>
          ) : null}

          {objective !== null ? (
            <div data-plan-objective="" data-tone={objective.kind} className="syn-plan-objective">
              <div className="syn-plan-objective-head">
                <span className="syn-plan-objective-kicker">{objective.label}</span>
                <span className="syn-plan-objective-index">
                  {t("Step {index}/{total}", {
                    index: formatStepIndex(objective.ordinal, plan.total),
                    total: formatStepIndex(plan.total, plan.total),
                  })}
                </span>
                {objective.extraRunning > 0 ? (
                  <span className="syn-plan-objective-extra">
                    {t("+{count} running", { count: objective.extraRunning })}
                  </span>
                ) : null}
                <StepTiming step={objective.step} />
              </div>
              <p className="syn-plan-objective-text">{objective.step.text}</p>
            </div>
          ) : null}

          <ol
            id={listId}
            tabIndex={0}
            aria-label={t("Mission plan steps")}
            className="syn-plan-list"
          >
            {plan.steps.map((step, index) => {
              const prevStep = index > 0 ? plan.steps[index - 1] : undefined;
              const nextStep = index < plan.steps.length - 1 ? plan.steps[index + 1] : undefined;
              const traceIn =
                prevStep !== undefined ? traceSegmentTone(prevStep.status, step.status) : undefined;
              const traceOut =
                nextStep !== undefined ? traceSegmentTone(step.status, nextStep.status) : undefined;
              const badgeLabel = stepBadgeLabel(step.status, t);

              return (
                <li
                  key={step.id}
                  data-plan-step={step.id}
                  data-status={step.status}
                  data-trace-in={traceIn}
                  data-trace-out={traceOut}
                  className="syn-plan-step"
                >
                  <span aria-hidden="true" className="syn-plan-rail">
                    <span className="syn-plan-node">
                      <PlanStepIcon status={step.status} className="syn-plan-node-icon" />
                    </span>
                  </span>
                  <span aria-hidden="true" data-plan-step-index="" className="syn-plan-step-index">
                    {formatStepIndex(index + 1, plan.total)}
                  </span>
                  <span data-plan-step-text="" className="syn-plan-step-text">
                    {step.text}
                    <span className="sr-only"> ({stepStatusSr(step.status, t)})</span>
                  </span>
                  <span className="syn-plan-step-meta">
                    <StepTiming step={step} />
                    {badgeLabel !== undefined ? (
                      <span data-plan-step-badge={step.status} className="syn-plan-badge">
                        {badgeLabel}
                      </span>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}
    </section>
  );
});

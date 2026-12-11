import { ChevronDown, ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";

import type { FleetAgentEntry } from "../state/fleetReducer.ts";
import {
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
} from "../state/providerOptions.ts";
import { deriveAgentPortraitMood, type AgentStatusDescription } from "../state/subagentFormat.ts";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";

/** Fleet rail rows sit on the rail surface; wave-card rows sit inside a panel card. */
type AgentRowVariant = "fleet" | "wave";

const VARIANT_STYLES = {
  fleet: {
    frame: "group/row relative",
    portraitIcon: 15,
    portraitRing: "ring-[var(--surface-rail)]",
    planBar: "w-14",
  },
  wave: {
    frame: "wave-agent",
    portraitIcon: 13,
    portraitRing: "ring-[var(--surface-panel)]",
    planBar: "w-12",
  },
} as const;

/** Terminal and paused agents freeze their timer at the last update when no completion is known. */
export function resolveAgentCompletedAtMs(
  agent: FleetAgentEntry,
  status: AgentStatusDescription,
): number | null {
  return (
    agent.completedAtMs ??
    ((status.isTerminal || agent.isPaused) && agent.updatedAtMs > 0 ? agent.updatedAtMs : null)
  );
}

/** Row chrome shared by the fleet rail and wave cards: frame, provider bar, and plan progress. */
export function AgentRow({
  variant,
  agent,
  isInspected,
  rowAttributes,
  children,
  footer,
}: {
  readonly variant: AgentRowVariant;
  readonly agent: FleetAgentEntry;
  readonly isInspected: boolean;
  readonly rowAttributes: Readonly<Record<`data-${string}`, string>>;
  /** Header rows rendered above the plan progress. */
  readonly children: ReactNode;
  /** Detail rows rendered below the plan progress. */
  readonly footer?: ReactNode;
}) {
  const styles = VARIANT_STYLES[variant];
  const providerMeta = resolveProviderIdentityMeta(agent.providerDriver, agent.providerInstanceId);
  return (
    <div
      {...rowAttributes}
      className={`${styles.frame} flex items-stretch gap-2 rounded-[var(--radius-card)] px-2 py-1.5 ${
        isInspected ? "bg-[var(--surface-active)]" : "hover:bg-[var(--surface-hover)]"
      }`}
    >
      {variant === "fleet" ? (
        <span
          aria-hidden="true"
          data-provider-bar={providerMeta.key}
          className="my-1 w-[2px] shrink-0 rounded-full opacity-50"
          style={{ backgroundColor: providerMeta.colorVar }}
        />
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {children}
        {agent.planProgress ? (
          <AgentPlanProgress planProgress={agent.planProgress} barWidthClass={styles.planBar} />
        ) : null}
        {footer}
      </div>
    </div>
  );
}

export function AgentRowPortrait({
  variant,
  agent,
  status,
}: {
  readonly variant: AgentRowVariant;
  readonly agent: FleetAgentEntry;
  readonly status: AgentStatusDescription;
}) {
  const styles = VARIANT_STYLES[variant];
  return (
    <AgentPortrait
      provider={resolveProviderIdentityKey(agent.providerDriver, agent.providerInstanceId)}
      model={agent.model}
      effort={agent.effort}
      threadId={agent.childThreadId ?? agent.owningThreadId}
      nativeSessionId={agent.nativeSessionId}
      subagentId={agent.subagentId}
      mood={deriveAgentPortraitMood(status, agent.role)}
      size={24}
      fallbackIconSize={styles.portraitIcon}
      framed={true}
      dimmed={status.isTerminal}
      statusDotColorVar={status.dotColorVar}
      statusActive={status.isActive && !status.needsOperatorAttention}
      statusRingClass={styles.portraitRing}
    />
  );
}

/** Stable React keys for plan steps whose text may repeat. */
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

function AgentPlanProgress({
  planProgress,
  barWidthClass,
}: {
  readonly planProgress: NonNullable<FleetAgentEntry["planProgress"]>;
  readonly barWidthClass: string;
}) {
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const planSteps = planProgress.steps ?? [];
  const planPercent =
    planProgress.total > 0
      ? Math.min(100, Math.max(0, Math.round((planProgress.completed / planProgress.total) * 100)))
      : 0;

  return (
    <div className="space-y-1 pl-1">
      <div className="flex min-w-0 items-center gap-2 text-2xs">
        <div
          className={`h-[2px] ${barWidthClass} shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)]`}
        >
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
          <span className="line-clamp-2 min-w-0 wrap-anywhere text-[var(--ink-muted)]">
            · {planProgress.currentStep}
          </span>
        ) : null}
      </div>

      {stepsExpanded && planSteps.length > 0 ? (
        <ul
          data-plan-steps-preview="true"
          className="space-y-1 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-2xs"
        >
          {keyPlanSteps(planSteps).map(({ key, step }) => (
            <li key={key} className="flex items-start gap-1.5">
              <PlanStepIcon status={step.status} className="mt-0.5" />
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
  );
}

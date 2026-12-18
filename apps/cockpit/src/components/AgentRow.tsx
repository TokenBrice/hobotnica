import { ChevronDown, ChevronRight } from "lucide-react";
import {
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";

import { useT, type Translator } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { FleetAgentEntry } from "../state/fleetReducer.ts";
import { parseWorkspaceDiffStat, type NeuralTape } from "../state/neuralTape.ts";
import {
  resolveProviderIdentityKey,
  resolveProviderIdentityMeta,
} from "../state/providerOptions.ts";
import { deriveAgentPortraitMood, type AgentStatusDescription } from "../state/subagentFormat.ts";
import type { SeatWaitState } from "../state/triageBlastRadius.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";
import { DiffTapeBar, NeuralTapeSpark } from "./synaptic/SynapticMeters.tsx";

/** Fleet rail rows sit on the rail surface; wave-card rows sit inside a panel card. */
type AgentRowVariant = "fleet" | "wave";

const VARIANT_STYLES = {
  fleet: {
    frame: "group/row relative",
    portraitIcon: 15,
    portraitRing: "ring-[var(--surface-rail)]",
  },
  wave: {
    frame: "wave-agent",
    portraitIcon: 13,
    portraitRing: "ring-[var(--surface-panel)]",
  },
} as const;

/** A working seat that reported no turn activity for this long reads as flatlined. */
const SEAT_FLATLINE_AFTER_MS = 120_000;

type AgentStampTone = "cyan" | "brand" | "success" | "warn" | "input" | "fail" | "muted";

interface AgentStamp {
  readonly code: string;
  readonly tone: AgentStampTone;
}

/** Mono status code for a seat: TOOL_RUN, THINKING, APPROVAL, DONE, FAIL, FLATLINE. */
export function resolveAgentStamp(status: AgentStatusDescription, flatlined: boolean): AgentStamp {
  switch (status.kind) {
    case "paused":
      return { code: "Paused", tone: "warn" };
    case "failed":
      return { code: "FAIL", tone: "fail" };
    case "stopped":
    case "interrupted":
      return { code: status.code, tone: "muted" };
    case "done":
      return { code: "DONE", tone: "success" };
    case "needs_you":
      return {
        code: status.code.replace(/^NEEDS_/u, ""),
        tone: status.tone === "input" ? "input" : "warn",
      };
    case "asked_parent":
      return { code: "ASKED_PARENT", tone: "input" };
    default:
      break;
  }
  if (flatlined) return { code: "FLATLINE", tone: "fail" };
  if (status.kind === "tool") return { code: "TOOL_RUN", tone: "cyan" };
  if (status.kind === "thinking") return { code: "THINKING", tone: "brand" };
  if (status.kind === "waiting_children") return { code: "WAITING", tone: "cyan" };
  if (status.kind === "queued") return { code: "QUEUED", tone: "muted" };
  return { code: "STARTING", tone: "muted" };
}

function stampText(code: string, t: Translator): string {
  switch (code) {
    case "Paused":
      return t("Paused");
    case "FAIL":
      return t("FAIL");
    case "DONE":
      return t("DONE");
    case "TIMED_OUT":
      return t("TIMED_OUT");
    case "ROLLED_BACK":
      return t("ROLLED_BACK");
    case "STOPPED":
      return t("STOPPED");
    case "INTERRUPTED":
      return t("INTERRUPTED");
    case "INPUT":
      return t("INPUT");
    case "SECRET":
      return t("SECRET");
    case "APPROVAL":
      return t("APPROVAL");
    case "ASKED_PARENT":
      return t("ASKED_PARENT");
    case "FLATLINE":
      return t("FLATLINE");
    case "TOOL_RUN":
      return t("TOOL_RUN");
    case "THINKING":
      return t("THINKING");
    case "WAITING":
      return t("WAITING");
    case "QUEUED":
      return t("QUEUED");
    case "STARTING":
      return t("STARTING");
    default:
      return code;
  }
}

export function AgentStampTag({
  stamp,
  children,
}: {
  readonly stamp: AgentStamp;
  readonly children?: ReactNode;
}) {
  const t = useT("fleet");
  return (
    <span data-agent-stamp={stamp.code} data-tone={stamp.tone} className="hud-stamp hud-tag">
      {children ?? stampText(stamp.code, t)}
    </span>
  );
}

/**
 * True once an active seat has been silent for SEAT_FLATLINE_AFTER_MS. One timer per row fires
 * at the crossing instead of a ticking clock, and new activity re-arms it.
 */
function createFlatlineStore() {
  let flatlinedAt: number | null = null;
  return {
    mark(at: number): boolean {
      if (flatlinedAt === at) return false;
      flatlinedAt = at;
      return true;
    },
    matches: (at: number) => flatlinedAt === at,
  };
}

export function useSeatFlatline(
  lastTurnActivityAtMs: number | null | undefined,
  active: boolean,
): boolean {
  const armed = active && typeof lastTurnActivityAtMs === "number" && lastTurnActivityAtMs > 0;
  const store = useMemo(() => createFlatlineStore(), []);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!armed) return () => undefined;
      const delay = Math.max(0, lastTurnActivityAtMs + SEAT_FLATLINE_AFTER_MS - Date.now());
      const timer = setTimeout(() => {
        if (store.mark(lastTurnActivityAtMs)) onStoreChange();
      }, delay);
      return () => clearTimeout(timer);
    },
    [armed, lastTurnActivityAtMs, store],
  );
  const getSnapshot = useCallback(
    () => armed && store.matches(lastTurnActivityAtMs),
    [armed, lastTurnActivityAtMs, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const EMPTY_TAPE: NeuralTape = [];

function selectSeatTape(
  tapes: Readonly<Record<string, NeuralTape>>,
  agent: FleetAgentEntry,
): NeuralTape {
  return (
    tapes[agent.key] ??
    (agent.childThreadId !== null ? tapes[agent.childThreadId] : undefined) ??
    tapes[agent.subagentId] ??
    EMPTY_TAPE
  );
}

type LaserTone = "default" | "done" | "warn" | "fail";

function resolveLaserTone(
  agent: FleetAgentEntry,
  status: AgentStatusDescription | undefined,
  flatlined: boolean,
): LaserTone {
  if (status === undefined) return agent.isActive ? "default" : "done";
  if (status.kind === "failed" || flatlined) return "fail";
  if (status.needsOperatorAttention || status.kind === "paused") return "warn";
  if (status.kind === "done") return "done";
  return "default";
}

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
  status,
  flatlined = false,
  waitState = null,
  hideTelemetry = false,
  hideLaser = false,
  laserStart,
  children,
  footer,
}: {
  readonly variant: AgentRowVariant;
  readonly agent: FleetAgentEntry;
  readonly isInspected: boolean;
  readonly rowAttributes: Readonly<Record<`data-${string}`, string>>;
  /** Tints the bottom laser; rows without it fall back to the agent's active flag. */
  readonly status?: AgentStatusDescription | undefined;
  readonly flatlined?: boolean | undefined;
  /** Why an active seat is quiet; a flatline turns the laser to its failure tone. */
  readonly waitState?: SeatWaitState | null | undefined;
  /** Hosts that draw their own seat telemetry (the fleet rail) skip the row's tape and diff bar. */
  readonly hideTelemetry?: boolean | undefined;
  /** Suppress the bottom laser when the host renders its own SeatUnderBars stack. */
  readonly hideLaser?: boolean | undefined;
  /** CSS offset where an active seat's elapsed laser starts, such as its wave-relative start. */
  readonly laserStart?: string | undefined;
  /** Header rows rendered above the plan progress. */
  readonly children: ReactNode;
  /** Detail rows rendered below the plan progress. */
  readonly footer?: ReactNode;
}) {
  const t = useT("fleet");
  const styles = VARIANT_STYLES[variant];
  const providerMeta = resolveProviderIdentityMeta(agent.providerDriver, agent.providerInstanceId);
  const tape = useCockpitStore((state) => selectSeatTape(state.neuralTapeBySeatKey, agent));
  const diffStat =
    agent.workspace?.status === "ready" ? parseWorkspaceDiffStat(agent.workspace.diffStat) : null;
  const plan = agent.planProgress;
  const active = (status?.isActive ?? agent.isActive) && status?.kind !== "queued";
  const stalled = flatlined || waitState?.kind === "flatline";
  const laser = hideLaser
    ? null
    : plan && plan.total > 0
      ? {
          mode: "plan",
          start: "0%",
          size: `${Math.min(100, Math.max(0, (plan.completed / plan.total) * 100))}%`,
        }
      : active
        ? {
            mode: "elapsed",
            start: laserStart ?? "0%",
            size: `calc(100% - ${laserStart ?? "0%"})`,
          }
        : null;
  return (
    <div
      {...rowAttributes}
      className={`${styles.frame} hud-agent-row flex items-stretch gap-2 rounded-[var(--radius-card)] px-2 py-1.5 ${
        isInspected ? "bg-[var(--surface-active)]" : "hover:bg-[var(--surface-hover)]"
      }`}
    >
      <span
        aria-hidden="true"
        data-provider-bar={providerMeta.key}
        className="hud-provider-rail"
        style={{ "--hud-rail-c": providerMeta.colorVar } as CSSProperties}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {children}
        {!hideTelemetry && (tape.length > 0 || diffStat !== null) ? (
          <div className="hud-agent-telemetry pl-8" data-agent-telemetry="">
            {tape.length > 0 ? (
              <NeuralTapeSpark
                samples={tape}
                stalled={stalled}
                ariaLabel={t("{title} activity", { title: agent.title })}
              />
            ) : null}
            {diffStat !== null && agent.workspace?.status === "ready" ? (
              <DiffTapeBar
                stat={diffStat}
                commitCount={agent.workspace.commitCount}
                dirtyFileCount={agent.workspace.dirtyFileCount}
              />
            ) : null}
          </div>
        ) : null}
        {plan ? <AgentPlanProgress planProgress={plan} /> : null}
        {footer}
      </div>
      {laser === null ? null : (
        <span
          aria-hidden="true"
          data-agent-laser={laser.mode}
          data-laser={laser.mode}
          data-laser-wait={waitState?.kind}
          data-tone={resolveLaserTone(agent, status, stalled)}
          className="hud-laser-track hud-agent-laser"
        >
          <span
            className="hud-laser-seg"
            style={
              { "--hud-seg-start": laser.start, "--hud-seg-size": laser.size } as CSSProperties
            }
          />
        </span>
      )}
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
      statusActive={status.isActive && !status.needsOperatorAttention && status.kind !== "queued"}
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
}: {
  readonly planProgress: NonNullable<FleetAgentEntry["planProgress"]>;
}) {
  const [stepsExpanded, setStepsExpanded] = useState(false);
  const planSteps = planProgress.steps ?? [];

  return (
    <div className="space-y-1 pl-8" data-agent-plan-progress="">
      <div className="flex min-w-0 items-center gap-2 text-2xs">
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

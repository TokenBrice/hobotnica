import { usePinnedSeatKeys } from "../../state/usePinnedSeatKeys.ts";
import { HudSelect } from "../HudSelect.tsx";
import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";
import { ArrowRight, Pin, Square, X } from "lucide-react";
import { memo, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

import { create } from "zustand";

import { getT, useT, type Translator } from "../../i18n/index.ts";
import { formatCompactTokens } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { useSharedClock } from "../../state/elapsedTimer.ts";
import {
  cubicBezierPoint,
  diamondPoints,
  fiberCurvePath,
  fiberPacketOffsets,
  fiberStrokeWidth,
  resolveFiberPhase,
  type FiberCurve,
  type FiberPhase,
} from "../../state/constellationSelectors.ts";
import {
  doesFleetAgentNeedAttention,
  type FleetAgentEntry,
  type FleetWaveGroup,
} from "../../state/fleetReducer.ts";
import { deriveWaveDisplayLabel, formatWaveLabel } from "../../state/fleetWaveLabel.ts";
import { resolveProviderVisualMeta } from "../../state/providerOptions.ts";
import { formatCompactModelEffort } from "../../state/subagentDetails.ts";
import { parseWorkspaceDiffStat, type NeuralTape } from "../../state/neuralTape.ts";
import { registerSessionTeardown } from "../../state/store/sessionTeardown.ts";
import { useFleetChildShells } from "../../state/useFleetChildShells.ts";
import {
  formatSeatWaitState,
  resolveSeatWaitState,
  type SeatWaitState,
} from "../../state/seatWaitState.ts";
import {
  describeAgentStatus,
  resolveTotalTokens,
  seatColorStyle,
  sumWaveTokens,
  type AgentStatusDescription,
} from "../../state/subagentFormat.ts";
export { seatColorStyle };
import { ProviderIcon } from "../ProviderIcons.tsx";
import { SeatExceptionGlyph } from "./SeatExceptionGlyph.tsx";
import { DiffTapeBar, NeuralTapeSpark } from "./SynapticMeters.tsx";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";
import {
  collectWaveBlockers,
  exceptionDataValue,
  formatBlockerJumpAriaLabel,
  formatSeatReference,
  matchesInspectedSeat,
  resolveAgentChildShell,
  resolveNextBlocker,
  resolveSeatException,
  resolveSeatIdentity,
  stableSeatId,
  windowWaveSeats,
  type SeatExceptionKind,
} from "./waveSeatHelpers.ts";

type SynapticGraphFilter = "all" | "active" | "attention";

/**
 * Seat the last blocker jump landed on. The graph and the report take turns on screen, so the
 * cursor lives outside both; seat IDs carry their thread and wave, so one slot serves every wave.
 */
export const useBlockerCursor = create<{ readonly seatId: string | null }>(() => ({
  seatId: null,
}));

registerSessionTeardown(() => useBlockerCursor.setState({ seatId: null }));

export interface SynapticWaveGraphProps {
  readonly threadId: string;
  /** Every wave of the thread, grouped with the `"all"` filter, newest first. */
  readonly waves: ReadonlyArray<FleetWaveGroup>;
  readonly selectedWaveId: string | null;
  readonly inspectedKey: string | null;
  /** Collision-free seat identity for exact inspection matching across follow-ups. */
  readonly inspectedSeatId?: string | null | undefined;
  readonly onSelectWave: (waveId: string) => void;
  readonly onSelectSeat: (agent: FleetAgentEntry) => void;
}

const EMPTY_KEYS: ReadonlyArray<string> = [];
const NO_AGENTS: ReadonlyArray<FleetAgentEntry> = [];
const EMPTY_TAPE: NeuralTape = [];
const GRAPH_SEAT_WINDOW = 12;
// Fiber geometry in px at a 16px rem; the SVG stretches to the CSS seat stack, so ratios hold.
const SEAT_H = 68;
const SEAT_GAP = 6;
const FIBER_W = 56;
const PHASE_PIPS = ["INIT", "THINK", "TOOL", "GATE", "DONE"] as const;
const TOOL_NAME_MAX = 16;
/** Flatline verdicts move in minutes, so a coarse tick is plenty. */
const SEAT_CLOCK_TICK_MS = 15_000;

type PhaseTone = "tool" | "thinking" | "gate" | "failed" | "blocking" | "done" | "idle";

interface PhaseStamp {
  readonly label: string;
  readonly tone: PhaseTone;
}

const FILTER_TABS: ReadonlyArray<SynapticGraphFilter> = ["all", "active", "attention"];

function filterTabLabel(filter: SynapticGraphFilter, t: Translator): string {
  return filter === "all" ? t("All") : filter === "active" ? t("Active") : t("Needs You");
}

function phasePipLabel(pip: string, t: Translator): string {
  switch (pip) {
    case "INIT":
      return t("INIT");
    case "THINK":
      return t("THINK");
    case "TOOL":
      return t("TOOL");
    case "GATE":
      return t("GATE");
    case "DONE":
      return t("DONE");
    case "FAULT":
      return t("FAULT");
    case "IDLE":
      return t("IDLE");
    default:
      return pip;
  }
}

export function resolveSeatColorVar(agent: FleetAgentEntry): string {
  return resolveProviderVisualMeta(agent.providerDriver ?? agent.providerInstanceId).colorVar;
}

function matchesFilter(
  agent: FleetAgentEntry,
  filter: SynapticGraphFilter,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): boolean {
  if (filter === "active") return agent.isActive;
  if (filter === "attention") {
    return doesFleetAgentNeedAttention(agent, resolveAgentChildShell(agent, threadsById));
  }
  return true;
}

function fiberCurve(index: number, count: number): FiberCurve {
  const total = count * SEAT_H + (count - 1) * SEAT_GAP;
  const hubY = total / 2;
  const seatY = index * (SEAT_H + SEAT_GAP) + SEAT_H / 2;
  const bend = FIBER_W * 0.55;
  return [
    { x: 0, y: hubY },
    { x: bend, y: hubY },
    { x: FIBER_W - bend, y: seatY },
    { x: FIBER_W, y: seatY },
  ];
}

/** Packets for a running tool, a dotted core while thinking, an amber gate or a rose fault glyph. */
export function FiberTelemetryMarks({
  phase,
  toolCount,
  curve,
  scale = 1,
}: {
  readonly phase: FiberPhase;
  readonly toolCount: number;
  readonly curve: FiberCurve;
  readonly scale?: number;
}) {
  if (phase === "tool") {
    return (
      <g data-fiber-packets="" fill="currentColor">
        {fiberPacketOffsets(toolCount).map((t) => (
          <polygon key={t} points={diamondPoints(cubicBezierPoint(t, curve), 2.2 * scale)} />
        ))}
      </g>
    );
  }
  if (phase !== "gate" && phase !== "failed") return null;
  const mark = cubicBezierPoint(0.5, curve);
  if (phase === "gate") {
    return (
      <polygon
        data-fiber-gate=""
        points={diamondPoints(mark, 3.4 * scale)}
        fill="var(--surface-canvas)"
        stroke="var(--status-needs-you)"
        strokeWidth={1.25}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  const r = 3 * scale;
  return (
    <g
      data-fiber-fault=""
      stroke="var(--status-failed)"
      strokeWidth={1.6}
      strokeLinecap="square"
      vectorEffect="non-scaling-stroke"
    >
      <line x1={mark.x - r} y1={mark.y - r} x2={mark.x + r} y2={mark.y + r} />
      <line x1={mark.x - r} y1={mark.y + r} x2={mark.x + r} y2={mark.y - r} />
    </g>
  );
}

function WaveFibers({
  seats,
  threadsById,
  inspectedKey,
  inspectedSeatId,
}: {
  readonly seats: ReadonlyArray<FleetAgentEntry>;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly inspectedKey: string | null;
  readonly inspectedSeatId: string | null | undefined;
}) {
  const count = seats.length;
  const total = count * SEAT_H + (count - 1) * SEAT_GAP;
  const maxTokens = Math.max(0, ...seats.map((agent) => resolveTotalTokens(agent.tokenUsage) ?? 0));
  return (
    <svg
      aria-hidden="true"
      data-wave-fibers=""
      viewBox={`0 0 ${FIBER_W} ${total}`}
      preserveAspectRatio="none"
      className="syn-graph-fibers"
      style={{
        height: `calc(${count} * var(--syn-seat-h) + ${count - 1} * var(--syn-seat-gap))`,
      }}
    >
      {seats.map((agent, index) => {
        const identity = resolveSeatIdentity(agent);
        const curve = fiberCurve(index, count);
        const d = fiberCurvePath(curve);
        const live = agent.isActive || agent.isPaused;
        const phase = live || agent.isFailed ? resolveFiberPhase(agent) : "idle";
        const status = describeAgentStatus(agent, resolveAgentChildShell(agent, threadsById));
        const exception = resolveSeatException(agent, status);
        const width = fiberStrokeWidth(resolveTotalTokens(agent.tokenUsage), maxTokens);
        const selected = matchesInspectedSeat(agent, inspectedSeatId, inspectedKey);
        const blockerMark = exception === "blocking_verdict" ? cubicBezierPoint(0.5, curve) : null;
        return (
          <g
            key={identity.id}
            data-fiber={agent.key}
            data-seat-identity={identity.id}
            data-seat-index={identity.seatIndex !== null ? String(identity.seatIndex) : undefined}
            data-selected={selected ? "true" : undefined}
            data-state={live ? "live" : "idle"}
            data-phase={phase}
            data-exception={exceptionDataValue(exception)}
            data-stroke-width={width}
            className="syn-fiber"
            style={
              {
                color: resolveSeatColorVar(agent),
                "--syn-fiber-w": `${width}px`,
              } as CSSProperties
            }
          >
            <path d={d} vectorEffect="non-scaling-stroke" className="syn-fiber-glow" />
            <path d={d} vectorEffect="non-scaling-stroke" className="syn-fiber-core" />
            <FiberTelemetryMarks phase={phase} toolCount={agent.toolCount} curve={curve} />
            {blockerMark !== null ? (
              <polygon
                data-fiber-blocker=""
                points={`${blockerMark.x - 3.6},${blockerMark.y + 3} ${blockerMark.x},${blockerMark.y - 3.2} ${blockerMark.x + 3.6},${blockerMark.y + 3} ${blockerMark.x},${blockerMark.y + 0.8}`}
                fill="var(--surface-canvas)"
                stroke="var(--status-failed)"
                strokeWidth={1.3}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function shortToolName(tool: string | null): string | null {
  if (tool === null) return null;
  const tail = tool.split(/__|[.:/]/u).findLast((part) => part.trim().length > 0) ?? tool;
  const name = tail.trim().toLowerCase();
  return name.length > TOOL_NAME_MAX ? `${name.slice(0, TOOL_NAME_MAX - 1)}…` : name;
}

/** Same gate as the inspector and triage deck: only a running, ungated seat can flatline. */
function resolveGraphSeatWaitState(
  agent: FleetAgentEntry,
  status: AgentStatusDescription,
  nowMs: number,
): SeatWaitState | null {
  const running =
    agent.isActive &&
    !agent.isPaused &&
    !status.needsOperatorAttention &&
    status.kind !== "asked_parent" &&
    agent.phase !== "awaiting_approval" &&
    agent.pendingActions.length === 0;
  return resolveSeatWaitState(agent, running, nowMs);
}

function resolvePhaseStamp(
  agent: FleetAgentEntry,
  status: AgentStatusDescription,
  waitState: SeatWaitState | null,
  exception: SeatExceptionKind | null,
): PhaseStamp {
  const t = getT("fleet");
  // FLATLINE means silent past the shared threshold; a failed seat is a FAULT.
  if (agent.isFailed || status.kind === "failed") return { label: t("FAULT"), tone: "failed" };
  if (agent.isPaused || status.kind === "paused") return { label: t("PAUSED"), tone: "gate" };
  if (agent.phase === "awaiting_approval" || status.needsOperatorAttention) {
    return { label: status.tone === "input" ? t("GATE · input") : t("GATE"), tone: "gate" };
  }
  if (exception === "blocking_verdict") return { label: t("BLOCKING"), tone: "blocking" };
  if (waitState?.kind === "flatline") {
    return { label: formatSeatWaitState(waitState), tone: "failed" };
  }
  if (agent.phase === "tool_running") {
    const tool = shortToolName(agent.activeToolName);
    return { label: tool ? t("TOOL · {tool}", { tool }) : t("TOOL"), tone: "tool" };
  }
  if (agent.phase === "thinking") return { label: t("THINKING"), tone: "thinking" };
  if (agent.phase === "starting") {
    return agent.awaitingAdmission === true
      ? { label: t("QUEUED"), tone: "idle" }
      : { label: t("INIT"), tone: "tool" };
  }
  if (agent.isStopped || agent.phase === "interrupted") return { label: t("HALTED"), tone: "idle" };
  if (status.isTerminal) return { label: t("DONE"), tone: "done" };
  return { label: status.label.toUpperCase(), tone: "idle" };
}

function phasePipIndex(agent: FleetAgentEntry, tone: PhaseTone): number {
  if (tone === "gate") return 3;
  switch (agent.phase) {
    case "starting":
      return 0;
    case "thinking":
      return 1;
    case "tool_running":
      return 2;
    case "awaiting_approval":
      return 3;
    case "completed":
      return 4;
    default:
      return -1;
  }
}

function PhasePipSpark({ index, tone }: { readonly index: number; readonly tone: PhaseTone }) {
  const t = useT("fleet");
  const label = index >= 0 ? PHASE_PIPS[index] : tone === "failed" ? "FAULT" : "IDLE";
  return (
    <svg
      role="img"
      aria-label={t("Phase {phase}", { phase: phasePipLabel(label ?? "IDLE", t) })}
      data-phase-pips={label}
      width={29}
      height={6}
      viewBox="0 0 29 6"
      shapeRendering="crispEdges"
      className="syn-seat-pips"
      data-tone={tone}
    >
      {PHASE_PIPS.map((pip, pipIndex) => (
        <rect
          key={pip}
          data-pip={pip}
          data-lit={pipIndex === index ? "current" : pipIndex < index ? "passed" : undefined}
          x={pipIndex * 6}
          y={0}
          width={5}
          height={6}
        />
      ))}
    </svg>
  );
}

const SeatCard = memo(function SeatCard({
  agent,
  childShell,
  nowMs,
  selected,
  pinned,
  onSelect,
  onFocusSeat,
  onTogglePin,
}: {
  readonly agent: FleetAgentEntry;
  readonly childShell: WireOrchestrationV2ThreadShell | null;
  readonly nowMs: number;
  readonly selected: boolean;
  readonly pinned: boolean;
  readonly onSelect: (agent: FleetAgentEntry) => void;
  readonly onFocusSeat: (seatId: string) => void;
  readonly onTogglePin: (key: string) => void;
}) {
  const t = useT("fleet");
  const tape = useCockpitStore((state) => state.neuralTapeBySeatKey[agent.key] ?? EMPTY_TAPE);
  const identity = resolveSeatIdentity(agent);
  const status = describeAgentStatus(agent, childShell);
  const exception = resolveSeatException(agent, status);
  const waitState = resolveGraphSeatWaitState(agent, status, nowMs);
  const stamp = resolvePhaseStamp(agent, status, waitState, exception);
  const waitLabel = waitState === null ? null : formatSeatWaitState(waitState);
  const provider = resolveProviderVisualMeta(agent.providerDriver ?? agent.providerInstanceId);
  const modelEffort = formatCompactModelEffort(agent.model, agent.effort, true);
  const tokens = resolveTotalTokens(agent.tokenUsage);
  const role = agent.role && agent.role !== agent.title ? agent.role : null;
  const workspace = agent.workspace?.status === "ready" ? agent.workspace : null;
  const diffStat = workspace === null ? null : parseWorkspaceDiffStat(workspace.diffStat);
  const statusAria =
    exception === "blocking_verdict"
      ? t("Blocking verdict")
      : waitLabel === null
        ? status.label
        : `${status.label}, ${waitLabel}`;

  return (
    <li
      data-seat-key={agent.key}
      data-seat-identity={identity.id}
      data-seat-index={identity.seatIndex !== null ? String(identity.seatIndex) : undefined}
      data-selected={selected ? "true" : undefined}
      data-attention={status.needsOperatorAttention ? "true" : undefined}
      data-exception={exceptionDataValue(exception)}
      data-phase-tone={stamp.tone}
      data-seat-wait={waitState?.kind}
      className="syn-seat"
      style={seatColorStyle(provider.colorVar)}
    >
      <button
        type="button"
        data-seat-select={agent.key}
        aria-current={selected ? "true" : undefined}
        title={[
          formatSeatReference(agent, t),
          provider.label,
          modelEffort,
          exception === "blocking_verdict" ? t("Blocking verdict") : status.label,
        ]
          .filter(Boolean)
          .join(" · ")}
        onFocus={() => onFocusSeat(identity.id)}
        onClick={() => onSelect(agent)}
        className="syn-seat-main"
      >
        <span className="syn-seat-row">
          <span title={provider.label} data-provider-badge={provider.key} className="inline-flex">
            <ProviderIcon provider={agent.providerDriver ?? agent.providerInstanceId} size={12} />
          </span>
          {identity.numberLabel !== null ? (
            <span data-seat-badge="" className="syn-seat-index">
              {identity.numberLabel}
            </span>
          ) : null}
          <span className="syn-seat-title">{agent.title}</span>
          <span
            data-seat-status={status.kind}
            aria-label={statusAria}
            title={
              exception === "blocking_verdict"
                ? t("Blocking verdict")
                : waitLabel === null
                  ? status.label
                  : `${status.label} · ${waitLabel}`
            }
            className="syn-seat-stamp"
            data-tone={stamp.tone}
          >
            {exception !== null ? <SeatExceptionGlyph kind={exception} size={9} /> : null}
            {stamp.label}
          </span>
        </span>
        <span className="syn-seat-meta">
          <span>{[role, modelEffort ?? provider.label].filter(Boolean).join(" · ")}</span>
          {tokens !== null ? (
            <span data-seat-tokens="" className="shrink-0">
              {t("{tokens} tok", { tokens: formatCompactTokens(tokens) })}
            </span>
          ) : null}
        </span>
        <span className="syn-seat-telemetry">
          <PhasePipSpark index={phasePipIndex(agent, stamp.tone)} tone={stamp.tone} />
          <NeuralTapeSpark
            samples={tape}
            stalled={waitState?.kind === "flatline"}
            width={48}
            height={12}
            ariaLabel={t("{title} activity", { title: agent.title })}
            className="syn-seat-tape"
          />
          {workspace !== null && (diffStat !== null || workspace.commitCount > 0) ? (
            <DiffTapeBar
              stat={diffStat}
              commitCount={workspace.commitCount}
              dirtyFileCount={workspace.dirtyFileCount}
              className="syn-seat-diff"
            />
          ) : null}
        </span>
      </button>
      <button
        type="button"
        aria-pressed={pinned}
        aria-label={
          pinned
            ? t("Unpin {title} from compare", { title: agent.title })
            : t("Pin {title} for compare", { title: agent.title })
        }
        title={pinned ? t("Unpin from compare") : t("Pin for compare")}
        onClick={() => onTogglePin(agent.key)}
        className="syn-seat-pin"
      >
        <Pin className="h-3 w-3" />
      </button>
    </li>
  );
});

export const SynapticWaveGraph = memo(function SynapticWaveGraph({
  threadId,
  waves,
  selectedWaveId,
  inspectedKey,
  inspectedSeatId,
  onSelectWave,
  onSelectSeat,
}: SynapticWaveGraphProps) {
  const t = useT("fleet");
  const blockerCursorId = useBlockerCursor((state) => state.seatId);
  const pinnedKeys = usePinnedSeatKeys(threadId);
  const togglePinForCompare = useCockpitStore((state) => state.togglePinForCompare);
  const stopSubagentWave = useCockpitStore((state) => state.stopSubagentWave);

  const [filter, setFilter] = useState<SynapticGraphFilter>("all");
  const [showAll, setShowAll] = useState(false);
  const [revealedIdsByWave, setRevealedIdsByWave] = useState<
    Readonly<Record<string, ReadonlyArray<string>>>
  >({});
  const [focusedSeatId, setFocusedSeatId] = useState<string | null>(null);
  const [confirmWaveId, setConfirmWaveId] = useState<string | null>(null);
  const [stoppingWaveId, setStoppingWaveId] = useState<string | null>(null);
  const [stopError, setStopError] = useState<{
    waveId: string;
    message: string;
    partial: { readonly stopped: number; readonly count: number } | null;
  } | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stopButtonRef = useRef<HTMLButtonElement | null>(null);

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const wave = waves.find((entry) => entry.waveId === selectedWaveId) ?? waves[0] ?? null;
  const threadsById = useFleetChildShells(wave?.agents ?? NO_AGENTS);
  const nowMs = useSharedClock((wave?.activeCount ?? 0) > 0, SEAT_CLOCK_TICK_MS);
  if (wave === null) {
    return (
      <section aria-label={t("Wave graph")} data-synaptic-wave-graph="" className="syn-graph">
        <span className="syn-section-title">{t("Wave graph")}</span>
        <p className="syn-graph-empty">{t("No subagent waves on this thread yet.")}</p>
      </section>
    );
  }

  const filterCounts: Readonly<Record<SynapticGraphFilter, number>> = {
    all: wave.agents.length,
    active: wave.agents.filter((agent) => matchesFilter(agent, "active", threadsById)).length,
    attention: wave.agents.filter((agent) => matchesFilter(agent, "attention", threadsById)).length,
  };
  const filtered = wave.agents.filter((agent) => matchesFilter(agent, filter, threadsById));
  const revealedIds = new Set(revealedIdsByWave[wave.waveId] ?? EMPTY_KEYS);
  if (focusedSeatId !== null) revealedIds.add(focusedSeatId);
  const seats = showAll
    ? filtered
    : windowWaveSeats({
        agents: filtered,
        limit: GRAPH_SEAT_WINDOW,
        threadsById,
        pinnedSeatIds: revealedIds,
        isPinned: (agent) => matchesInspectedSeat(agent, inspectedSeatId, inspectedKey),
        activeFirst: true,
      });
  const hiddenSeats = filtered.length - seats.length;
  const waveBlockers = collectWaveBlockers(wave.agents, threadsById);
  const activeInspectedAgent =
    wave.agents.find((agent) => matchesInspectedSeat(agent, inspectedSeatId, inspectedKey)) ?? null;
  const nextBlocker = resolveNextBlocker(
    waveBlockers,
    activeInspectedAgent === null ? blockerCursorId : stableSeatId(activeInspectedAgent),
  );
  const nextBlockerException =
    nextBlocker === null
      ? null
      : resolveSeatException(
          nextBlocker.target,
          describeAgentStatus(
            nextBlocker.target,
            resolveAgentChildShell(nextBlocker.target, threadsById),
          ),
        );
  const displayLabel = deriveWaveDisplayLabel(wave);
  const waveLabel = formatWaveLabel(wave);
  const waveTokens = sumWaveTokens(wave.agents);
  const stopCount = wave.activeCount + wave.pausedCount;
  const confirming = confirmWaveId === wave.waveId && stopCount > 0;
  const handleTogglePin = (key: string) => togglePinForCompare(threadId, key);

  const handleJumpBlocker = () => {
    if (nextBlocker === null) return;
    const targetId = stableSeatId(nextBlocker.target);
    if (filter !== "all" && !matchesFilter(nextBlocker.target, filter, threadsById)) {
      setFilter("all");
    }
    setRevealedIdsByWave((prev) => {
      const current = prev[wave.waveId] ?? EMPTY_KEYS;
      if (current.includes(targetId)) return prev;
      return { ...prev, [wave.waveId]: [...current, targetId] };
    });
    useBlockerCursor.setState({ seatId: targetId });
    onSelectSeat(nextBlocker.target);
  };

  const cancelStop = () => {
    setConfirmWaveId(null);
    stopButtonRef.current?.focus();
  };

  const handleStopWave = async () => {
    setConfirmWaveId(null);
    if (stoppingWaveId !== null) return;
    const activeIds = wave.agents
      .filter((agent) => agent.isActive || agent.isPaused)
      .map((agent) => agent.subagentId);
    if (activeIds.length === 0) return;
    const durable = wave.agents.some((agent) => agent.seatIndex !== undefined);
    setStoppingWaveId(wave.waveId);
    setStopError(null);
    try {
      const result = durable
        ? await stopSubagentWave(threadId, activeIds, wave.waveId)
        : await stopSubagentWave(threadId, activeIds);
      if (result.failed.length > 0) {
        setStopError({
          waveId: wave.waveId,
          message: result.failed.map((entry) => entry.error).join(", "),
          partial: { stopped: result.stopped.length, count: activeIds.length },
        });
      }
    } catch (error) {
      setStopError({
        waveId: wave.waveId,
        message: error instanceof Error ? error.message : String(error),
        partial: null,
      });
    } finally {
      setStoppingWaveId(null);
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = FILTER_TABS.length - 1;
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % FILTER_TABS.length
        : event.key === "ArrowLeft"
          ? (index - 1 + FILTER_TABS.length) % FILTER_TABS.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    setFilter(FILTER_TABS[next]!);
    tabRefs.current[next]?.focus();
  };

  return (
    <section
      aria-label={t("Wave graph")}
      data-synaptic-wave-graph=""
      data-wave-id={wave.waveId}
      className="syn-graph"
    >
      <div className="syn-graph-toolbar">
        <span className="syn-section-title">{t("Wave graph")}</span>
        {waves.length > 1 ? (
          <HudSelect
            density="compact"
            aria-label={t("Select wave")}
            value={wave.waveId}
            onChange={(event) => {
              setConfirmWaveId(null);
              setShowAll(false);
              onSelectWave(event.target.value);
            }}
            className="syn-graph-select"
          >
            {waves.map((entry) => {
              const label = deriveWaveDisplayLabel(entry);
              const entryLabel = formatWaveLabel(entry);
              return (
                <option key={entry.waveId} value={entry.waveId}>
                  {entryLabel}
                  {label !== entryLabel ? ` · ${label}` : ""}
                  {entry.activeCount > 0
                    ? ` · ${t("{count} live", { count: entry.activeCount })}`
                    : ""}
                </option>
              );
            })}
          </HudSelect>
        ) : (
          <span
            title={displayLabel}
            className="min-w-0 truncate text-xs text-[var(--ink-secondary)]"
          >
            {waveLabel}
            {displayLabel !== waveLabel ? ` · ${displayLabel}` : ""}
          </span>
        )}
        <span
          data-wave-total-tokens={waveTokens}
          title={
            wave.totalCount === 1
              ? t("{tokens} tokens across {count} seat", {
                  tokens: waveTokens.toLocaleString("en-US"),
                  count: wave.totalCount,
                })
              : t("{tokens} tokens across {count} seats", {
                  tokens: waveTokens.toLocaleString("en-US"),
                  count: wave.totalCount,
                })
          }
          className="syn-graph-sigma"
        >
          Σ {t("{tokens} tok", { tokens: formatCompactTokens(waveTokens) })}
        </span>
        <div role="tablist" aria-label={t("Filter wave seats")} className="syn-graph-tabs">
          {FILTER_TABS.map((id) => ({ id, label: filterTabLabel(id, t) })).map((tab, index) => (
            <button
              key={tab.id}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              aria-selected={filter === tab.id}
              tabIndex={filter === tab.id ? 0 : -1}
              onClick={() => setFilter(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className="syn-graph-tab"
            >
              <span>{tab.label}</span>
              <span className="syn-graph-tab-count">{filterCounts[tab.id]}</span>
            </button>
          ))}
        </div>
        <span className="flex-1" />
        {nextBlocker !== null ? (
          <button
            type="button"
            data-graph-next-blocker=""
            aria-label={formatBlockerJumpAriaLabel(nextBlocker, t)}
            onClick={handleJumpBlocker}
            className="wave-blocker-jump"
          >
            <SeatExceptionGlyph kind={nextBlockerException ?? "blocking_verdict"} size={10} />
            <span>{nextBlocker.isFirst ? t("First blocker") : t("Next blocker")}</span>
            <span className="wave-blocker-jump-count">
              {nextBlocker.isFirst
                ? String(nextBlocker.total)
                : `${nextBlocker.index + 1}/${nextBlocker.total}`}
            </span>
            <ArrowRight className="h-3 w-3" aria-hidden="true" />
          </button>
        ) : null}
        {stopCount > 0 ? (
          <button
            ref={stopButtonRef}
            type="button"
            data-tone="danger"
            data-graph-stop-wave=""
            disabled={stoppingWaveId !== null}
            aria-expanded={confirming}
            onClick={() => setConfirmWaveId(confirming ? null : wave.waveId)}
            className="syn-stage-btn"
          >
            <Square className="h-3 w-3" />
            <span>{stoppingWaveId !== null ? t("Stopping...") : t("Stop Wave")}</span>
          </button>
        ) : null}
      </div>

      {confirming ? (
        <div
          role="group"
          aria-label={t("Confirm stop wave")}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancelStop();
          }}
          className="syn-graph-confirm"
        >
          <span className="font-medium">
            {stopCount === 1
              ? t("Stop {count} live seat in {wave}?", { count: stopCount, wave: waveLabel })
              : t("Stop {count} live seats in {wave}?", { count: stopCount, wave: waveLabel })}
          </span>
          <span className="flex items-center gap-1">
            <button type="button" onClick={cancelStop} className="syn-stage-btn">
              {t("Cancel")}
            </button>
            <button
              type="button"
              data-tone="danger"
              onClick={() => void handleStopWave()}
              className="syn-stage-btn"
            >
              {stopCount === 1
                ? t("Stop {count} agent", { count: stopCount })
                : t("Stop {count} agents", { count: stopCount })}
            </button>
          </span>
        </div>
      ) : null}

      {stopError !== null && stopError.waveId === wave.waveId ? (
        <div role="alert" className="syn-graph-confirm text-[var(--status-failed)]">
          <span className="min-w-0 break-words">
            {stopError.partial === null
              ? stopError.message
              : t("Stopped {stopped} of {count}; {errors}", {
                  stopped: stopError.partial.stopped,
                  count: stopError.partial.count,
                  errors: stopError.message,
                })}
          </span>
          <button
            type="button"
            data-icon-only="true"
            aria-label={t("Dismiss stop error")}
            onClick={() => setStopError(null)}
            className="syn-stage-btn"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {seats.length === 0 ? (
        <p className="syn-graph-empty">
          {filter === "active"
            ? t("No live seats in this wave.")
            : t("No seats need you in this wave.")}
        </p>
      ) : (
        <div
          data-graph-frame={wave.activeCount > 0 ? "live" : "idle"}
          className={
            wave.activeCount > 0 ? "syn-graph-body hud-chamfer-sm hud-rim-dual" : "syn-graph-body"
          }
        >
          <div data-graph-hub="" className="syn-graph-hub">
            <SynapticOctopusMark className="h-7 w-7" />
            <span className="syn-graph-hub-label">{t("Orchestrator")}</span>
            <span className="syn-graph-hub-meta">
              {wave.totalCount === 1
                ? t("{count} seat", { count: wave.totalCount })
                : t("{count} seats", { count: wave.totalCount })}
            </span>
          </div>
          <WaveFibers
            seats={seats}
            threadsById={threadsById}
            inspectedKey={inspectedKey}
            inspectedSeatId={inspectedSeatId}
          />
          <ol aria-label={t("{wave} seats", { wave: waveLabel })} className="syn-graph-seats">
            {seats.map((agent) => {
              const seatId = stableSeatId(agent);
              return (
                <SeatCard
                  key={seatId}
                  agent={agent}
                  childShell={resolveAgentChildShell(agent, threadsById)}
                  nowMs={nowMs}
                  selected={matchesInspectedSeat(agent, inspectedSeatId, inspectedKey)}
                  pinned={pinnedSet.has(agent.key)}
                  onSelect={onSelectSeat}
                  onFocusSeat={setFocusedSeatId}
                  onTogglePin={handleTogglePin}
                />
              );
            })}
          </ol>
        </div>
      )}

      {filtered.length > GRAPH_SEAT_WINDOW ? (
        <button
          type="button"
          aria-expanded={showAll}
          onClick={() => setShowAll((current) => !current)}
          className="syn-graph-more"
        >
          {showAll ? t("Show fewer") : t("+{count} more seats", { count: hiddenSeats })}
        </button>
      ) : null}
    </section>
  );
});

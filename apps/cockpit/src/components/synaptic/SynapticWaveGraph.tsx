import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";
import { Columns2, Pin, Square, X } from "lucide-react";
import { memo, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

import { formatCompactTokens } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  doesFleetAgentNeedAttention,
  resolveCompareCandidateKeys,
  type FleetAgentEntry,
  type FleetWaveGroup,
} from "../../state/fleetReducer.ts";
import { deriveWaveDisplayLabel } from "../../state/fleetWaveLabel.ts";
import { resolveProviderVisualMeta } from "../../state/providerOptions.ts";
import { formatCompactModelEffort } from "../../state/subagentDetails.ts";
import { describeAgentStatus, resolveTotalTokens } from "../../state/subagentFormat.ts";
import { ProviderIcon } from "../ProviderIcons.tsx";
import { SynapticOctopusMark } from "./SynapticOctopusMark.tsx";

type SynapticGraphFilter = "all" | "active" | "attention";

export interface SynapticWaveGraphProps {
  readonly threadId: string;
  /** Every wave of the thread, grouped with the `"all"` filter, newest first. */
  readonly waves: ReadonlyArray<FleetWaveGroup>;
  readonly selectedWaveId: string | null;
  readonly inspectedKey: string | null;
  readonly onSelectWave: (waveId: string) => void;
  readonly onSelectSeat: (agent: FleetAgentEntry) => void;
}

const EMPTY_KEYS: ReadonlyArray<string> = [];
const GRAPH_SEAT_WINDOW = 12;
// Fiber geometry in px at a 16px rem; the SVG stretches to the CSS seat stack, so ratios hold.
const SEAT_H = 52;
const SEAT_GAP = 6;
const FIBER_W = 56;

const FILTER_TABS: ReadonlyArray<{ readonly id: SynapticGraphFilter; readonly label: string }> = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "attention", label: "Needs You" },
];

export function resolveSeatColorVar(agent: FleetAgentEntry): string {
  return resolveProviderVisualMeta(agent.providerDriver ?? agent.providerInstanceId).colorVar;
}

export function seatColorStyle(colorVar: string): CSSProperties {
  return { "--syn-seat-color": colorVar } as CSSProperties;
}

function childShellOf(
  agent: FleetAgentEntry,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): WireOrchestrationV2ThreadShell | null {
  return agent.childThreadId !== null ? (threadsById[agent.childThreadId] ?? null) : null;
}

function matchesFilter(
  agent: FleetAgentEntry,
  filter: SynapticGraphFilter,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): boolean {
  if (filter === "active") return agent.isActive;
  if (filter === "attention") {
    return doesFleetAgentNeedAttention(agent, childShellOf(agent, threadsById));
  }
  return true;
}

function windowSeats(
  agents: ReadonlyArray<FleetAgentEntry>,
  inspectedKey: string | null,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): ReadonlyArray<FleetAgentEntry> {
  if (agents.length <= GRAPH_SEAT_WINDOW) return agents;
  const priority = new Set([
    ...agents.filter((agent) => agent.key === inspectedKey),
    ...agents.filter((agent) => matchesFilter(agent, "attention", threadsById)),
    ...agents.filter((agent) => agent.isActive),
    ...agents,
  ]);
  const kept = new Set([...priority].slice(0, GRAPH_SEAT_WINDOW));
  return agents.filter((agent) => kept.has(agent));
}

function fiberPath(index: number, count: number): string {
  const total = count * SEAT_H + (count - 1) * SEAT_GAP;
  const hubY = total / 2;
  const seatY = index * (SEAT_H + SEAT_GAP) + SEAT_H / 2;
  const bend = FIBER_W * 0.55;
  return `M 0 ${hubY} C ${bend} ${hubY}, ${FIBER_W - bend} ${seatY}, ${FIBER_W} ${seatY}`;
}

function WaveFibers({
  seats,
  inspectedKey,
}: {
  readonly seats: ReadonlyArray<FleetAgentEntry>;
  readonly inspectedKey: string | null;
}) {
  const count = seats.length;
  const total = count * SEAT_H + (count - 1) * SEAT_GAP;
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
        const d = fiberPath(index, count);
        return (
          <g
            key={agent.key}
            data-fiber={agent.key}
            data-selected={agent.key === inspectedKey ? "true" : undefined}
            data-state={agent.isActive || agent.isPaused ? "live" : "idle"}
            className="syn-fiber"
            style={{ color: resolveSeatColorVar(agent) }}
          >
            <path d={d} vectorEffect="non-scaling-stroke" className="syn-fiber-glow" />
            <path d={d} vectorEffect="non-scaling-stroke" className="syn-fiber-core" />
          </g>
        );
      })}
    </svg>
  );
}

const SeatCard = memo(function SeatCard({
  agent,
  childShell,
  selected,
  pinned,
  onSelect,
  onTogglePin,
}: {
  readonly agent: FleetAgentEntry;
  readonly childShell: WireOrchestrationV2ThreadShell | null;
  readonly selected: boolean;
  readonly pinned: boolean;
  readonly onSelect: (agent: FleetAgentEntry) => void;
  readonly onTogglePin: (key: string) => void;
}) {
  const status = describeAgentStatus(agent, childShell);
  const provider = resolveProviderVisualMeta(agent.providerDriver ?? agent.providerInstanceId);
  const modelEffort = formatCompactModelEffort(agent.model, agent.effort, true);
  const tokens = resolveTotalTokens(agent.tokenUsage);
  const role = agent.role && agent.role !== agent.title ? agent.role : null;

  return (
    <li
      data-seat-key={agent.key}
      data-selected={selected ? "true" : undefined}
      data-attention={status.needsOperatorAttention ? "true" : undefined}
      className="syn-seat"
      style={seatColorStyle(provider.colorVar)}
    >
      <button
        type="button"
        data-seat-select={agent.key}
        aria-current={selected ? "true" : undefined}
        title={[agent.title, provider.label, modelEffort].filter(Boolean).join(" · ")}
        onClick={() => onSelect(agent)}
        className="syn-seat-main"
      >
        <span className="syn-seat-row">
          <span title={provider.label} data-provider-badge={provider.key} className="inline-flex">
            <ProviderIcon provider={agent.providerDriver ?? agent.providerInstanceId} size={12} />
          </span>
          <span className="syn-seat-title">{agent.title}</span>
          <span
            data-seat-status={status.kind}
            className="syn-status-pill"
            style={{ "--syn-pill-color": status.dotColorVar } as CSSProperties}
          >
            <span>{status.label}</span>
          </span>
        </span>
        <span className="syn-seat-meta">
          <span>{[role, modelEffort ?? provider.label].filter(Boolean).join(" · ")}</span>
          {tokens !== null ? (
            <span data-seat-tokens="" className="shrink-0">
              {formatCompactTokens(tokens)} tok
            </span>
          ) : null}
        </span>
      </button>
      <button
        type="button"
        aria-pressed={pinned}
        aria-label={pinned ? `Unpin ${agent.title} from compare` : `Pin ${agent.title} for compare`}
        title={pinned ? "Unpin from compare" : "Pin for compare"}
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
  onSelectWave,
  onSelectSeat,
}: SynapticWaveGraphProps) {
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const pinnedKeys = useCockpitStore(
    (state) => state.pinnedCompareKeysByThreadId[threadId] ?? EMPTY_KEYS,
  );
  const togglePinForCompare = useCockpitStore((state) => state.togglePinForCompare);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const stopSubagentWave = useCockpitStore((state) => state.stopSubagentWave);

  const [filter, setFilter] = useState<SynapticGraphFilter>("all");
  const [showAll, setShowAll] = useState(false);
  const [confirmWaveId, setConfirmWaveId] = useState<string | null>(null);
  const [stoppingWaveId, setStoppingWaveId] = useState<string | null>(null);
  const [stopError, setStopError] = useState<{ waveId: string; message: string } | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const stopButtonRef = useRef<HTMLButtonElement | null>(null);

  const allAgents = useMemo(() => waves.flatMap((wave) => wave.agents), [waves]);
  const compareCandidateKeys = useMemo(
    () => resolveCompareCandidateKeys(allAgents, pinnedKeys),
    [allAgents, pinnedKeys],
  );
  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const wave = waves.find((entry) => entry.waveId === selectedWaveId) ?? waves[0] ?? null;
  if (wave === null) {
    return (
      <section aria-label="Wave graph" data-synaptic-wave-graph="" className="syn-graph">
        <span className="syn-section-title">Wave graph</span>
        <p className="syn-graph-empty">No subagent waves on this thread yet.</p>
      </section>
    );
  }

  const filterCounts: Readonly<Record<SynapticGraphFilter, number>> = {
    all: wave.agents.length,
    active: wave.agents.filter((agent) => matchesFilter(agent, "active", threadsById)).length,
    attention: wave.agents.filter((agent) => matchesFilter(agent, "attention", threadsById)).length,
  };
  const filtered = wave.agents.filter((agent) => matchesFilter(agent, filter, threadsById));
  const seats = showAll ? filtered : windowSeats(filtered, inspectedKey, threadsById);
  const hiddenSeats = filtered.length - seats.length;
  const displayLabel = deriveWaveDisplayLabel(wave);
  const stopCount = wave.activeCount + wave.pausedCount;
  const confirming = confirmWaveId === wave.waveId && stopCount > 0;
  const validPinnedCount = allAgents.filter((agent) => pinnedSet.has(agent.key)).length;
  const canCompare =
    validPinnedCount >= 2 || wave.agents.length >= 2 || compareCandidateKeys.length >= 2;
  const compareLabel = validPinnedCount >= 2 ? `Compare pinned (${validPinnedCount})` : "Compare";

  const handleCompare = () => {
    if (validPinnedCount < 2 && wave.agents.length >= 2) {
      openCompareWithKeys(
        threadId,
        wave.agents.map((agent) => agent.key),
      );
      return;
    }
    if (compareCandidateKeys.length >= 2) setCompareOpen(true);
  };

  const handleTogglePin = (key: string) => togglePinForCompare(threadId, key);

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
          message: `Stopped ${result.stopped.length} of ${activeIds.length}; ${result.failed
            .map((entry) => entry.error)
            .join(", ")}`,
        });
      }
    } catch (error) {
      setStopError({
        waveId: wave.waveId,
        message: error instanceof Error ? error.message : String(error),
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
    setFilter(FILTER_TABS[next]!.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <section
      aria-label="Wave graph"
      data-synaptic-wave-graph=""
      data-wave-id={wave.waveId}
      className="syn-graph"
    >
      <div className="syn-graph-toolbar">
        <span className="syn-section-title">Wave graph</span>
        {waves.length > 1 ? (
          <select
            aria-label="Select wave"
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
              return (
                <option key={entry.waveId} value={entry.waveId}>
                  {entry.label}
                  {label !== entry.label ? ` · ${label}` : ""}
                  {entry.activeCount > 0 ? ` · ${entry.activeCount} live` : ""}
                </option>
              );
            })}
          </select>
        ) : (
          <span
            title={displayLabel}
            className="min-w-0 truncate text-xs text-[var(--ink-secondary)]"
          >
            {wave.label}
            {displayLabel !== wave.label ? ` · ${displayLabel}` : ""}
          </span>
        )}
        <div role="tablist" aria-label="Filter wave seats" className="syn-graph-tabs">
          {FILTER_TABS.map((tab, index) => (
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
        {canCompare ? (
          <button
            type="button"
            data-graph-compare=""
            title={compareLabel}
            onClick={handleCompare}
            className="syn-stage-btn"
          >
            <Columns2 className="h-3 w-3" />
            <span>{compareLabel}</span>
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
            <span>{stoppingWaveId !== null ? "Stopping..." : "Stop Wave"}</span>
          </button>
        ) : null}
      </div>

      {confirming ? (
        <div
          role="group"
          aria-label="Confirm stop wave"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancelStop();
          }}
          className="syn-graph-confirm"
        >
          <span className="font-medium">
            Stop {stopCount} live {stopCount === 1 ? "seat" : "seats"} in {wave.label}?
          </span>
          <span className="flex items-center gap-1">
            <button type="button" onClick={cancelStop} className="syn-stage-btn">
              Cancel
            </button>
            <button
              type="button"
              data-tone="danger"
              onClick={() => void handleStopWave()}
              className="syn-stage-btn"
            >
              Stop {stopCount} {stopCount === 1 ? "agent" : "agents"}
            </button>
          </span>
        </div>
      ) : null}

      {stopError !== null && stopError.waveId === wave.waveId ? (
        <div role="alert" className="syn-graph-confirm text-[var(--status-failed)]">
          <span className="min-w-0 break-words">{stopError.message}</span>
          <button
            type="button"
            data-icon-only="true"
            aria-label="Dismiss stop error"
            onClick={() => setStopError(null)}
            className="syn-stage-btn"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {seats.length === 0 ? (
        <p className="syn-graph-empty">
          {filter === "active" ? "No live seats in this wave." : "No seats need you in this wave."}
        </p>
      ) : (
        <div className="syn-graph-body">
          <div data-graph-hub="" className="syn-graph-hub">
            <SynapticOctopusMark className="h-7 w-7" />
            <span className="syn-graph-hub-label">Orchestrator</span>
            <span className="syn-graph-hub-meta">
              {wave.totalCount} {wave.totalCount === 1 ? "seat" : "seats"}
            </span>
          </div>
          <WaveFibers seats={seats} inspectedKey={inspectedKey} />
          <ol aria-label={`${wave.label} seats`} className="syn-graph-seats">
            {seats.map((agent) => (
              <SeatCard
                key={agent.key}
                agent={agent}
                childShell={childShellOf(agent, threadsById)}
                selected={agent.key === inspectedKey}
                pinned={pinnedSet.has(agent.key)}
                onSelect={onSelectSeat}
                onTogglePin={handleTogglePin}
              />
            ))}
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
          {showAll ? "Show fewer" : `+${hiddenSeats} more seats`}
        </button>
      ) : null}
    </section>
  );
});

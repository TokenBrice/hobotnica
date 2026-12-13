import { Columns2, Radar, X } from "lucide-react";
import { Suspense, useMemo, useState, type RefObject } from "react";

import "../../styles/synaptic.css";
import "../../styles/synaptic-stage.css";
import type { ForwardedShortcutEvent, LightboxImage } from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  groupFleetAgentsByWave,
  resolveCompareCandidateKeys,
  selectThreadFleet,
  type FleetAgentEntry,
} from "../../state/fleetReducer.ts";
import { summarizeFleet } from "../../state/subagentFormat.ts";
import { PanelErrorBoundary, retryableLazy } from "../PanelErrorBoundary.tsx";
import { SynapticWaveGraph } from "./SynapticWaveGraph.tsx";
import { WorkingSetMatrix } from "./WorkingSetMatrix.tsx";

const LiveChildInspector = retryableLazy(() =>
  import("../LiveChildInspector.tsx").then((mod) => ({ default: mod.LiveChildInspector })),
);

export interface SynapseExecutionStageProps {
  readonly threadId: string;
  readonly stageRef?: RefObject<HTMLElement | null> | undefined;
  readonly inspectorRef?: RefObject<HTMLElement | null> | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
  readonly onClose: () => void;
}

const EMPTY_KEYS: ReadonlyArray<string> = [];
const DECK_FALLBACK = <div className="syn-stage-deck-empty">Loading live inspector...</div>;

export function SynapseExecutionStage(props: SynapseExecutionStageProps) {
  return <ThreadSynapseExecutionStage key={props.threadId} {...props} />;
}

function ThreadSynapseExecutionStage({
  threadId,
  stageRef,
  inspectorRef,
  onOpenImage,
  onForwardedShortcut,
  onClose,
}: SynapseExecutionStageProps) {
  const allAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const inspectedTarget = useCockpitStore((state) => state.inspectedChild.target);
  const pinnedKeys = useCockpitStore(
    (state) => state.pinnedCompareKeysByThreadId[threadId] ?? EMPTY_KEYS,
  );
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const setCompareOpen = useCockpitStore((state) => state.setCompareOpen);

  const inspectedKey = inspectedTarget?.key ?? null;
  const [selectedWaveId, setSelectedWaveId] = useState<string | null>(null);
  const [followedKey, setFollowedKey] = useState(inspectedKey);
  if (followedKey !== inspectedKey) {
    setFollowedKey(inspectedKey);
    if (inspectedKey !== null) setSelectedWaveId(null);
  }

  const waves = useMemo(
    () => groupFleetAgentsByWave(allAgents, "all", threadsById),
    [allAgents, threadsById],
  );
  const compareCandidateKeys = useMemo(
    () => resolveCompareCandidateKeys(allAgents, pinnedKeys),
    [allAgents, pinnedKeys],
  );
  const inspectedWaveId =
    inspectedKey === null
      ? null
      : (allAgents.find((agent) => agent.key === inspectedKey)?.waveId ?? null);
  const wave =
    waves.find((entry) => entry.waveId === selectedWaveId) ??
    waves.find((entry) => entry.waveId === inspectedWaveId) ??
    waves[0] ??
    null;
  const waveAgents = wave?.agents ?? allAgents;
  const counts = useMemo(() => summarizeFleet(waveAgents, threadsById), [threadsById, waveAgents]);

  const handleSelectSeat = (agent: FleetAgentEntry) => {
    setSelectedWaveId(agent.waveId);
    if (agent.key === inspectedKey) return;
    inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
  };

  const canCompare = compareCandidateKeys.length >= 2;
  const suggestedSeat = waveAgents.find((agent) => agent.isActive) ?? waveAgents[0] ?? null;

  return (
    <section
      ref={stageRef}
      tabIndex={-1}
      aria-label="Live execution stage"
      data-synapse-execution-stage=""
      className="syn-stage syn-topo-canvas focus:outline-none"
    >
      <header className="syn-stage-header">
        <Radar aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--syn-cyan)]" />
        <h2 className="syn-stage-eyebrow">Live Execution Stage</h2>
        <span
          data-stage-counts=""
          aria-label={`${counts.running} running, ${counts.needsYou} need you, ${counts.failed} failed, ${counts.done} done of ${counts.total} seats`}
          className="syn-stage-counts"
        >
          {wave !== null ? <span className="truncate">{wave.label}</span> : null}
          <span>{counts.total} seats</span>
          {counts.running > 0 ? (
            <span className="text-[var(--status-working)]">{counts.running} running</span>
          ) : null}
          {counts.needsYou > 0 ? (
            <span className="text-[var(--status-needs-you)]">{counts.needsYou} needs you</span>
          ) : null}
          {counts.failed > 0 ? (
            <span className="text-[var(--status-failed)]">{counts.failed} failed</span>
          ) : null}
          {counts.done > 0 ? (
            <span className="text-[var(--status-success)]">{counts.done} done</span>
          ) : null}
        </span>
        <button
          type="button"
          data-stage-compare=""
          disabled={!canCompare}
          aria-label="Compare seats (Alt+C)"
          title="Compare seats (Alt+C)"
          onClick={() => setCompareOpen(true)}
          className="syn-stage-btn"
        >
          <Columns2 className="h-3 w-3" />
          <span>Compare</span>
          <kbd className="syn-stage-kbd">Alt+C</kbd>
        </button>
        <button
          type="button"
          data-icon-only="true"
          aria-label="Close execution stage"
          title="Close"
          onClick={onClose}
          className="syn-stage-btn"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </header>

      {waves.length === 0 ? (
        <div className="syn-stage-deck-empty">
          <p className="text-xs">No subagents on this thread yet.</p>
          <p className="text-2xs">Delegated seats appear here live as soon as a wave launches.</p>
        </div>
      ) : (
        <div className="syn-stage-body">
          <div data-stage-top-layer="" className="syn-stage-top syn-surface-rim">
            <div className="syn-stage-top-grid">
              <SynapticWaveGraph
                threadId={threadId}
                waves={waves}
                selectedWaveId={wave?.waveId ?? null}
                inspectedKey={inspectedKey}
                onSelectWave={setSelectedWaveId}
                onSelectSeat={handleSelectSeat}
              />
              <WorkingSetMatrix
                agents={waveAgents}
                inspectedKey={inspectedKey}
                onSelectSeat={handleSelectSeat}
              />
            </div>
          </div>

          <div data-stage-inspector-deck="" className="syn-stage-deck syn-surface">
            {inspectedTarget !== null ? (
              <PanelErrorBoundary
                panelName="Live Child Inspector"
                placement="rail"
                onDismiss={() => inspectSubagent(null)}
              >
                <Suspense fallback={DECK_FALLBACK}>
                  <LiveChildInspector
                    inspectorRef={inspectorRef}
                    showNavToggle={false}
                    backLabel="Stage"
                    onBack={() => inspectSubagent(null)}
                    onOpenImage={onOpenImage}
                    onForwardedShortcut={onForwardedShortcut}
                  />
                </Suspense>
              </PanelErrorBoundary>
            ) : (
              <div data-stage-seat-picker="" className="syn-stage-deck-empty">
                <span className="syn-section-title">Live child inspector</span>
                <p className="text-xs">
                  Select a seat in the wave graph or working set to stream it here.
                </p>
                {suggestedSeat !== null ? (
                  <button
                    type="button"
                    onClick={() => handleSelectSeat(suggestedSeat)}
                    className="syn-stage-cta"
                  >
                    <span className="truncate">Inspect {suggestedSeat.title}</span>
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

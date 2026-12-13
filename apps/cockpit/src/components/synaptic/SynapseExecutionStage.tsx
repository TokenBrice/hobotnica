import { ChevronsDownUp, ChevronsUpDown, Columns2, Radar, X } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import "../../styles/cyber-hud.css";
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
import { LiveChildInspector } from "../LiveChildInspector.tsx";
import { PanelErrorBoundary } from "../PanelErrorBoundary.tsx";
import { SynapticWaveGraph } from "./SynapticWaveGraph.tsx";
import { WorkingSetMatrix, countWorkingSetCollisionFiles } from "./WorkingSetMatrix.tsx";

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
// Below this top-layer width the graph and matrix columns stop fitting side by side.
const NARROW_TOP_WIDTH_PX = 680;

type TopDensity = "compact" | "expanded";
type TopPane = "graph" | "files";

const TOP_PANES: ReadonlyArray<{ readonly id: TopPane; readonly label: string }> = [
  { id: "graph", label: "Wave Graph" },
  { id: "files", label: "Files" },
];

function useNarrowTopLayer(ref: RefObject<HTMLElement | null>, mounted: boolean): boolean {
  const [narrow, setNarrow] = useState(false);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- mirrors the top layer's DOM width from a ResizeObserver to pick columns or tabs before paint
  useLayoutEffect(() => {
    const el = ref.current;
    if (!mounted || el === null) return;
    const sync = (width: number) => {
      if (width > 0) setNarrow(width < NARROW_TOP_WIDTH_PX);
    };
    sync(el.getBoundingClientRect().width);
    if (typeof globalThis.ResizeObserver === "undefined") return;
    const observer = new globalThis.ResizeObserver((entries) => {
      sync(entries[0]?.contentRect.width ?? el.getBoundingClientRect().width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [mounted, ref]);
  return mounted && narrow;
}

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
    if (inspectedKey !== null) {
      setSelectedWaveId(null);
    } else if (selectedWaveId === null && followedKey !== null) {
      // Closing the inspector keeps the wave it was showing instead of snapping back to wave 0.
      setSelectedWaveId(allAgents.find((agent) => agent.key === followedKey)?.waveId ?? null);
    }
  }
  const [densityOverride, setDensityOverride] = useState<TopDensity | null>(null);
  const [topPane, setTopPane] = useState<TopPane>("graph");
  const topRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const paneIdBase = useId();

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
  const narrow = useNarrowTopLayer(topRef, waves.length > 0);
  const collisionCount = useMemo(() => countWorkingSetCollisionFiles(waveAgents), [waveAgents]);
  const inspecting = inspectedTarget !== null;
  const compact = densityOverride === null ? inspecting : densityOverride === "compact";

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
  const tabId = (pane: TopPane) => `${paneIdBase}-tab-${pane}`;
  const panelId = (pane: TopPane) => `${paneIdBase}-panel-${pane}`;
  const paneProps = (pane: TopPane) =>
    narrow
      ? {
          role: "tabpanel",
          id: panelId(pane),
          "aria-labelledby": tabId(pane),
          hidden: topPane !== pane,
          "data-stage-pane": pane,
        }
      : { "data-stage-pane": pane };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = TOP_PANES.length - 1;
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % TOP_PANES.length
        : event.key === "ArrowLeft"
          ? (index - 1 + TOP_PANES.length) % TOP_PANES.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    setTopPane(TOP_PANES[next]!.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <section
      ref={stageRef}
      tabIndex={-1}
      aria-label="Live execution stage"
      data-synapse-execution-stage=""
      data-inspecting={inspecting ? "true" : undefined}
      data-top-density={densityOverride ?? undefined}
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

      {waves.length === 0 && inspectedTarget === null ? (
        <div className="syn-stage-deck-empty">
          <p className="text-xs">No subagents on this thread yet.</p>
          <p className="text-2xs">Delegated seats appear here live as soon as a wave launches.</p>
        </div>
      ) : (
        <div className="syn-stage-body">
          {waves.length > 0 ? (
            <div
              ref={topRef}
              data-stage-top-layer=""
              data-compact={compact ? "true" : undefined}
              className="syn-stage-top syn-surface-rim"
            >
              <div className="syn-stage-top-bar">
                {narrow ? (
                  <div role="tablist" aria-label="Stage top layer" className="syn-stage-tabs">
                    {TOP_PANES.map((pane, index) => {
                      const badge = pane.id === "files" && collisionCount > 0;
                      return (
                        <button
                          key={pane.id}
                          ref={(node) => {
                            tabRefs.current[index] = node;
                          }}
                          type="button"
                          role="tab"
                          id={tabId(pane.id)}
                          data-stage-tab={pane.id}
                          aria-selected={topPane === pane.id}
                          aria-controls={panelId(pane.id)}
                          aria-label={
                            badge
                              ? `${pane.label}, ${collisionCount} ${collisionCount === 1 ? "collision" : "collisions"}`
                              : undefined
                          }
                          tabIndex={topPane === pane.id ? 0 : -1}
                          onClick={() => setTopPane(pane.id)}
                          onKeyDown={(event) => handleTabKeyDown(event, index)}
                          className="syn-stage-tab"
                        >
                          <span>{pane.label}</span>
                          {badge ? (
                            <span data-stage-collision-badge="" className="syn-stage-tab-badge">
                              {collisionCount}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <span className="syn-section-title">Wave topology</span>
                )}
                <span className="flex-1" />
                <button
                  type="button"
                  data-stage-density-toggle=""
                  aria-label={compact ? "Expand wave topology" : "Compact wave topology"}
                  title={compact ? "Expand wave topology" : "Compact wave topology"}
                  onClick={() => setDensityOverride(compact ? "expanded" : "compact")}
                  className="syn-stage-btn"
                >
                  {compact ? (
                    <ChevronsUpDown className="h-3 w-3" />
                  ) : (
                    <ChevronsDownUp className="h-3 w-3" />
                  )}
                  <span>{compact ? "Expand" : "Compact"}</span>
                </button>
              </div>
              <div className="syn-stage-top-scroll">
                <div className="syn-stage-top-grid" data-layout={narrow ? "tabs" : "columns"}>
                  <div {...paneProps("graph")}>
                    <SynapticWaveGraph
                      threadId={threadId}
                      waves={waves}
                      selectedWaveId={wave?.waveId ?? null}
                      inspectedKey={inspectedKey}
                      onSelectWave={setSelectedWaveId}
                      onSelectSeat={handleSelectSeat}
                    />
                  </div>
                  <div {...paneProps("files")}>
                    <WorkingSetMatrix
                      agents={waveAgents}
                      inspectedKey={inspectedKey}
                      onSelectSeat={handleSelectSeat}
                    />
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          <div data-stage-inspector-deck="" className="syn-stage-deck syn-surface">
            {inspectedTarget !== null ? (
              <PanelErrorBoundary
                panelName="Live Child Inspector"
                placement="rail"
                onDismiss={() => inspectSubagent(null)}
              >
                <LiveChildInspector
                  inspectorRef={inspectorRef}
                  showNavToggle={false}
                  backLabel="Stage"
                  onBack={() => inspectSubagent(null)}
                  onOpenImage={onOpenImage}
                  onForwardedShortcut={onForwardedShortcut}
                />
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

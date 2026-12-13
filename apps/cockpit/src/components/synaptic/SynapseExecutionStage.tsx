import { ChevronsDownUp, ChevronsUpDown, Columns2, CornerDownLeft, Radar, X } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";

import "../../styles/cyber-hud.css";
import "../../styles/synaptic-stage.css";
import {
  buildMessageDispatch,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../../state/cockpitHelpers.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  groupFleetAgentsByWave,
  selectThreadFleet,
  type FleetAgentEntry,
  type FleetWaveGroup,
} from "../../state/fleetReducer.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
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

// Below this top-layer width the graph and matrix columns stop fitting side by side.
const NARROW_TOP_WIDTH_PX = 680;

type TopDensity = "compact" | "expanded";
type TopPane = "graph" | "files";

const TOP_PANES: ReadonlyArray<{ readonly id: TopPane; readonly label: string }> = [
  { id: "graph", label: "Wave Graph" },
  { id: "files", label: "Files" },
];

interface SteerOutcome {
  readonly waveId: string;
  readonly tone: "ok" | "partial" | "fail";
  readonly message: string;
}

/** Live app-owned seats a wave-wide steer reaches; provider-native seats have no child thread. */
function steerableSeats(wave: FleetWaveGroup | null): ReadonlyArray<FleetAgentEntry> {
  return (wave?.agents ?? []).filter(
    (agent) => agent.isActive && agent.origin === "app_owned" && agent.childThreadId !== null,
  );
}

function WaveSteerBar({ wave }: { readonly wave: FleetWaveGroup }) {
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const inputId = useId();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<SteerOutcome | null>(null);
  const seats = steerableSeats(wave);
  const nativeCount = wave.agents.filter(
    (agent) => agent.isActive && !seats.includes(agent),
  ).length;
  const trimmed = text.trim();

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending || trimmed.length === 0 || seats.length === 0) return;
    setSending(true);
    setOutcome(null);
    const threadsById = useCockpitStore.getState().shell.threadsById;
    const settled = await Promise.allSettled(
      seats.map((agent) => {
        const childThreadId = agent.childThreadId!;
        return dispatchCommand(
          buildMessageDispatch(childThreadId, threadsById[childThreadId]?.activeRunId ?? null, {
            text: trimmed,
            attachments: [],
            modelSelection: null,
            freshContext: false,
            intent: "steer",
          }),
        );
      }),
    );
    const failures = settled.flatMap((result) =>
      result.status === "rejected" ? [errorMessageOf(result.reason)] : [],
    );
    const delivered = seats.length - failures.length;
    setSending(false);
    if (failures.length === 0) setText("");
    setOutcome({
      waveId: wave.waveId,
      tone: failures.length === 0 ? "ok" : delivered > 0 ? "partial" : "fail",
      message:
        failures.length === 0
          ? `Steered ${delivered} ${delivered === 1 ? "seat" : "seats"}`
          : `Steered ${delivered} of ${seats.length} · ${failures[0]}`,
    });
  };

  return (
    <form
      data-stage-wave-steer={wave.waveId}
      aria-label={`Steer every live seat in ${wave.label}`}
      onSubmit={(event) => void handleSubmit(event)}
      className="syn-stage-steer hud-chamfer-sm"
    >
      <label className="syn-stage-steer-label" htmlFor={inputId}>
        STEER WAVE ▸
      </label>
      <input
        id={inputId}
        type="text"
        value={text}
        disabled={sending || seats.length === 0}
        onChange={(event) => setText(event.target.value)}
        placeholder={
          seats.length === 0
            ? "No live app-owned seats to steer"
            : `Steer ${seats.length} live ${seats.length === 1 ? "seat" : "seats"} at once`
        }
        aria-label="Wave steer message"
        className="syn-stage-steer-input"
      />
      {outcome !== null && outcome.waveId === wave.waveId ? (
        <span
          role={outcome.tone === "ok" ? "status" : "alert"}
          data-steer-outcome={outcome.tone}
          className="syn-stage-steer-outcome"
        >
          {outcome.message}
        </span>
      ) : nativeCount > 0 ? (
        <span
          className="syn-stage-steer-outcome"
          title="Provider-native seats have no child thread"
        >
          {nativeCount} native skipped
        </span>
      ) : null}
      <button
        type="submit"
        data-stage-wave-steer-send=""
        disabled={sending || trimmed.length === 0 || seats.length === 0}
        aria-label={`Steer ${seats.length} live ${seats.length === 1 ? "seat" : "seats"}`}
        className="syn-stage-btn"
      >
        <CornerDownLeft className="h-3 w-3" aria-hidden="true" />
        <span>{sending ? "Steering" : `Steer ${seats.length}`}</span>
      </button>
    </form>
  );
}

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
  const selectedWaveId = useCockpitStore(
    (state) => state.selectedWaveIdByThreadId[threadId] ?? null,
  );
  const setSelectedWaveIdForThread = useCockpitStore((state) => state.setSelectedWaveIdForThread);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);

  const inspectedKey = inspectedTarget?.key ?? null;
  const setSelectedWaveId = (waveId: string | null) => setSelectedWaveIdForThread(threadId, waveId);
  const [densityOverride, setDensityOverride] = useState<TopDensity | null>(null);
  const [topPane, setTopPane] = useState<TopPane>("graph");
  const topRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const paneIdBase = useId();

  const waves = useMemo(
    () => groupFleetAgentsByWave(allAgents, "all", threadsById),
    [allAgents, threadsById],
  );
  const inspectedWaveId =
    inspectedKey === null
      ? null
      : (allAgents.find((agent) => agent.key === inspectedKey)?.waveId ?? null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- an inspect from any lens (Constellation, Fleet rail) moves the persisted wave selection to that seat's wave before paint, and closing the inspector keeps it
  useLayoutEffect(() => {
    if (inspectedWaveId !== null) setSelectedWaveIdForThread(threadId, inspectedWaveId);
  }, [inspectedWaveId, setSelectedWaveIdForThread, threadId]);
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

  const waveSeatKeys = (wave?.agents ?? []).map((agent) => agent.key);
  const canCompare = waveSeatKeys.length >= 2;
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
          aria-label={
            wave === null ? "Compare seats (Alt+C)" : `Compare ${wave.label} seats (Alt+C)`
          }
          title={wave === null ? "Compare seats (Alt+C)" : `Compare ${wave.label} seats (Alt+C)`}
          onClick={() => openCompareWithKeys(threadId, waveSeatKeys)}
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
              {wave !== null && wave.activeCount > 0 ? (
                <WaveSteerBar key={wave.waveId} wave={wave} />
              ) : null}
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

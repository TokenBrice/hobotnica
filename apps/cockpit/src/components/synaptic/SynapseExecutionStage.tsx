import { isCouncilInspection } from "../../state/store/attentionSlice.ts";
import { SHORTCUT } from "../../state/workspaceShortcuts.ts";
import { rosterTargetForWave } from "../../state/teamRosters.ts";
import type { WirePublicMessageDispatchCommand } from "@hobotnica/contracts/cockpitWireTypes";
import {
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  CornerDownLeft,
  Pin,
  PinOff,
  Radar,
  X,
} from "lucide-react";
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
import "../../styles/wave-seat.css";
import {
  buildMessageDispatch,
  type ForwardedShortcutEvent,
  type LightboxImage,
} from "../../state/cockpitHelpers.ts";
import { useT, type Translator } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  groupFleetAgentsByWave,
  selectThreadFleet,
  type FleetAgentEntry,
  type FleetWaveGroup,
} from "../../state/fleetReducer.ts";
import { formatWaveLabel } from "../../state/fleetWaveLabel.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { summarizeFleet } from "../../state/subagentFormat.ts";
import { CockpitRpcError } from "../../wire/rpcClient.ts";
import { LiveChildInspector } from "../LiveChildInspector.tsx";
import { PanelErrorBoundary } from "../PanelErrorBoundary.tsx";
import { StageWaveReport, buildWaveReport } from "./StageWaveReport.tsx";
import { SynapticWaveGraph } from "./SynapticWaveGraph.tsx";
import { WorkingSetMatrix, countWorkingSetCollisionFiles } from "./WorkingSetMatrix.tsx";
import { matchesInspectedTarget, stableSeatId } from "./waveSeatHelpers.ts";

export interface SynapseExecutionStageProps {
  readonly threadId: string;
  readonly stageRef?: RefObject<HTMLElement | null> | undefined;
  readonly inspectorRef?: RefObject<HTMLElement | null> | undefined;
  readonly onOpenImage?:
    | ((images: ReadonlyArray<LightboxImage>, index: number) => void)
    | undefined;
  readonly onForwardedShortcut?: ((shortcut: ForwardedShortcutEvent) => void) | undefined;
  readonly onClose: () => void;
  readonly onTogglePin?: (() => void) | undefined;
  readonly pinned?: boolean;
  /** Opens the named wave in Constellation; the Stage hides Locate when absent. */
  readonly onLocateWave?: ((threadId: string, waveId: string) => void) | undefined;
}

const EMPTY_KEYS: ReadonlyArray<string> = [];

// Below this top-layer width the graph and matrix columns stop fitting side by side.
const NARROW_TOP_WIDTH_PX = 680;

type TopDensity = "compact" | "expanded";
type TopPane = "graph" | "files";

const TOP_PANES: ReadonlyArray<TopPane> = ["graph", "files"];

function topPaneLabel(pane: TopPane, t: Translator): string {
  return pane === "graph" ? t("Wave Graph") : t("Files");
}

type SeatDeliveryStatus = "steered" | "skipped" | "failed";

interface SeatDelivery {
  /** `[childThreadId, targetRunId, commandId]`: one steer aimed at one live run. */
  readonly key: string;
  readonly seatKey: string;
  readonly label: string;
  readonly childThreadId: string;
  readonly targetRunId: string | null;
  readonly commandId: string | null;
  readonly messageId: string | null;
  readonly status: SeatDeliveryStatus;
  /** The server may hold this command, so a retry resends the same ids and it dedupes. */
  readonly uncertain: boolean;
  readonly error: string | null;
}

interface SteerBatch {
  readonly text: string;
  readonly deliveries: ReadonlyArray<SeatDelivery>;
}

interface SteerTarget {
  readonly seatKey: string;
  readonly label: string;
  readonly childThreadId: string;
  /** A retry stays on the run it first targeted; null accepts whichever run is live now. */
  readonly expectedRunId: string | null;
  readonly reuse: { readonly commandId: string; readonly messageId: string } | null;
}

type DispatchCommand = (command: WirePublicMessageDispatchCommand) => Promise<unknown>;

const STEER_PAYLOAD = {
  attachments: [],
  modelSelection: null,
  freshContext: false,
  intent: "steer",
} as const;

/** Live app-owned seats a wave-wide steer reaches; provider-native seats have no child thread. */
function steerableSeats(wave: FleetWaveGroup | null): ReadonlyArray<FleetAgentEntry> {
  return (wave?.agents ?? []).filter(
    (agent) => agent.isActive && agent.origin === "app_owned" && agent.childThreadId !== null,
  );
}

/**
 * Only a typed server rejection is definitive, and its receipt replays that rejection for the
 * same command id. Anything else may have landed, so the retry must reuse the id to dedupe.
 */
function isUncertainDelivery(error: unknown): boolean {
  return !(error instanceof CockpitRpcError && error.kind === "fail");
}

/**
 * Steer-only fan-out. A seat with no live run, or whose run moved on from the one a retry
 * targets, is skipped: a dispatch without a run id would start a fresh run instead.
 */
async function deliverSteer(
  dispatchCommand: DispatchCommand,
  targets: ReadonlyArray<SteerTarget>,
  text: string,
): Promise<ReadonlyArray<SeatDelivery>> {
  const threadsById = useCockpitStore.getState().shell.threadsById;
  return Promise.all(
    targets.map(async (target): Promise<SeatDelivery> => {
      const liveRunId = threadsById[target.childThreadId]?.activeRunId ?? null;
      const seat = {
        seatKey: target.seatKey,
        label: target.label,
        childThreadId: target.childThreadId,
      };
      const skip = (targetRunId: string | null, reason: string): SeatDelivery => ({
        ...seat,
        key: JSON.stringify([target.childThreadId, targetRunId, null]),
        targetRunId,
        commandId: null,
        messageId: null,
        status: "skipped",
        uncertain: false,
        error: reason,
      });
      if (liveRunId === null) return skip(target.expectedRunId, "settled");
      if (target.expectedRunId !== null && liveRunId !== target.expectedRunId) {
        return skip(target.expectedRunId, "run changed");
      }
      const built = buildMessageDispatch(target.childThreadId, liveRunId, {
        ...STEER_PAYLOAD,
        text,
      });
      if (built.dispatchMode.type !== "steer_active") return skip(liveRunId, "not steerable");
      const command =
        target.reuse === null
          ? built
          : { ...built, commandId: target.reuse.commandId, messageId: target.reuse.messageId };
      const sent = {
        ...seat,
        key: JSON.stringify([target.childThreadId, liveRunId, command.commandId]),
        targetRunId: liveRunId,
        commandId: command.commandId,
        messageId: command.messageId,
      };
      try {
        await dispatchCommand(command);
        return { ...sent, status: "steered", uncertain: false, error: null };
      } catch (error) {
        return {
          ...sent,
          status: "failed",
          uncertain: isUncertainDelivery(error),
          error: errorMessageOf(error),
        };
      }
    }),
  );
}

function skipReasonLabel(reason: string, t: Translator): string {
  switch (reason) {
    case "settled":
      return t("settled");
    case "run changed":
      return t("run changed");
    case "not steerable":
      return t("not steerable");
    default:
      return reason;
  }
}

function describeSteerBatch(
  batch: SteerBatch,
  t: Translator,
): {
  readonly tone: "ok" | "partial" | "fail";
  readonly message: string;
} {
  const { deliveries } = batch;
  const steered = deliveries.filter((delivery) => delivery.status === "steered").length;
  const skipped = deliveries.filter((delivery) => delivery.status === "skipped");
  const failed = deliveries.filter((delivery) => delivery.status === "failed");
  const total = deliveries.length;
  const parts = [
    steered === total
      ? steered === 1
        ? t("Steered {count} seat", { count: steered })
        : t("Steered {count} seats", { count: steered })
      : t("Steered {steered} of {count}", { steered, count: total }),
  ];
  if (skipped.length > 0) {
    const reasons = [...new Set(skipped.map((delivery) => delivery.error ?? "settled"))];
    parts.push(
      t("skipped {seats} ({reasons})", {
        seats: skipped.map((delivery) => delivery.label).join(", "),
        reasons: reasons.map((reason) => skipReasonLabel(reason, t)).join(", "),
      }),
    );
  }
  if (failed.length > 0) {
    parts.push(
      t("failed {seats} ({error})", {
        seats: failed.map((delivery) => delivery.label).join(", "),
        error: failed[0]!.error ?? t("unknown error"),
      }),
    );
  }
  return {
    tone: steered === total ? "ok" : steered === 0 ? "fail" : "partial",
    message: parts.join(" · "),
  };
}

function WaveSteerBar({ wave }: { readonly wave: FleetWaveGroup }) {
  const t = useT("fleet");
  const dispatchCommand = useCockpitStore((state) => state.dispatchCommand);
  const inputId = useId();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [batch, setBatch] = useState<SteerBatch | null>(null);
  const seats = steerableSeats(wave);
  const nativeCount = wave.agents.filter(
    (agent) => agent.isActive && !seats.includes(agent),
  ).length;
  const failed = batch?.deliveries.filter((delivery) => delivery.status === "failed") ?? [];
  // A partial delivery pins the message so a retry sends exactly what the others received.
  const locked = batch !== null && failed.length > 0;
  const trimmed = text.trim();
  const outcome = batch === null ? null : describeSteerBatch(batch, t);

  const settle = (next: SteerBatch) => {
    setSending(false);
    setBatch(next);
    if (!next.deliveries.some((delivery) => delivery.status === "failed")) setText("");
  };

  const retryFailed = async (current: SteerBatch) => {
    const retried = await deliverSteer(
      dispatchCommand,
      current.deliveries
        .filter((delivery) => delivery.status === "failed")
        .map((delivery) => ({
          seatKey: delivery.seatKey,
          label: delivery.label,
          childThreadId: delivery.childThreadId,
          expectedRunId: delivery.targetRunId,
          reuse:
            delivery.uncertain && delivery.commandId !== null && delivery.messageId !== null
              ? { commandId: delivery.commandId, messageId: delivery.messageId }
              : null,
        })),
      current.text,
    );
    const bySeat = new Map(retried.map((delivery) => [delivery.seatKey, delivery]));
    settle({
      text: current.text,
      deliveries: current.deliveries.map((delivery) => bySeat.get(delivery.seatKey) ?? delivery),
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending) return;
    if (locked) {
      setSending(true);
      await retryFailed(batch);
      return;
    }
    if (trimmed.length === 0 || seats.length === 0) return;
    setSending(true);
    setBatch(null);
    const deliveries = await deliverSteer(
      dispatchCommand,
      seats.map((agent) => ({
        seatKey: agent.key,
        label: agent.title,
        childThreadId: agent.childThreadId!,
        expectedRunId: null,
        reuse: null,
      })),
      trimmed,
    );
    settle({ text: trimmed, deliveries });
  };

  return (
    <form
      data-stage-wave-steer={wave.waveId}
      data-steer-locked={locked ? "true" : undefined}
      aria-label={t("Steer every live seat in {wave}", { wave: formatWaveLabel(wave) })}
      onSubmit={(event) => void handleSubmit(event)}
      className="syn-stage-steer hud-chamfer-sm"
    >
      <label className="syn-stage-steer-label" htmlFor={inputId}>
        {t("STEER WAVE ▸")}
      </label>
      <input
        id={inputId}
        type="text"
        value={locked ? batch.text : text}
        readOnly={locked}
        disabled={sending || (seats.length === 0 && !locked)}
        onChange={(event) => setText(event.target.value)}
        placeholder={
          seats.length === 0
            ? t("No live app-owned seats to steer")
            : seats.length === 1
              ? t("Steer {count} live seat at once", { count: 1 })
              : t("Steer {count} live seats at once", { count: seats.length })
        }
        aria-label={t("Wave steer message")}
        className="syn-stage-steer-input"
      />
      {outcome !== null ? (
        <span
          role={locked ? "alert" : "status"}
          data-steer-outcome={outcome.tone}
          title={outcome.message}
          className="syn-stage-steer-outcome"
        >
          {outcome.message}
        </span>
      ) : nativeCount > 0 ? (
        <span
          className="syn-stage-steer-outcome"
          title={t("Provider-native seats have no child thread")}
        >
          {t("{count} native skipped", { count: nativeCount })}
        </span>
      ) : null}
      {locked ? (
        <>
          <button
            type="submit"
            data-stage-wave-steer-retry={failed.length}
            disabled={sending}
            aria-label={t("Retry the steer on {seats}", {
              seats: failed.map((delivery) => delivery.label).join(", "),
            })}
            className="syn-stage-btn"
          >
            <CornerDownLeft className="h-3 w-3" aria-hidden="true" />
            <span>
              {sending ? t("Retrying") : t("Retry failed ({count})", { count: failed.length })}
            </span>
          </button>
          <button
            type="button"
            data-icon-only="true"
            data-stage-wave-steer-discard=""
            disabled={sending}
            aria-label={t("Discard the failed steer")}
            title={t("Discard")}
            onClick={() => setBatch(null)}
            className="syn-stage-btn"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </>
      ) : (
        <button
          type="submit"
          data-stage-wave-steer-send=""
          disabled={sending || trimmed.length === 0 || seats.length === 0}
          aria-label={
            seats.length === 1
              ? t("Steer {count} live seat", { count: 1 })
              : t("Steer {count} live seats", { count: seats.length })
          }
          className="syn-stage-btn"
        >
          <CornerDownLeft className="h-3 w-3" aria-hidden="true" />
          <span>{sending ? t("Steering") : t("Steer {count}", { count: seats.length })}</span>
        </button>
      )}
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
  onTogglePin,
  pinned,
  onLocateWave,
}: SynapseExecutionStageProps) {
  const t = useT("fleet");
  const allAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const threadsById = useCockpitStore((state) => state.shell.threadsById);
  const focusMode = useCockpitStore((state) => state.workspace.focus);
  const inspectedTarget = useCockpitStore((state) => state.inspectedChild.target);
  const selectedWaveId = useCockpitStore(
    (state) => state.selectedWaveIdByThreadId[threadId] ?? null,
  );
  const setSelectedWaveIdForThread = useCockpitStore((state) => state.setSelectedWaveIdForThread);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const fromCouncil = useCockpitStore(isCouncilInspection);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const openSaveRosterDialog = useCockpitStore((state) => state.openSaveRosterDialog);
  const pinnedKeys = useCockpitStore(
    (state) => state.pinnedCompareKeysByThreadId[threadId] ?? EMPTY_KEYS,
  );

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
  const inspectedAgent =
    inspectedTarget === null
      ? null
      : (allAgents.find((agent) => matchesInspectedTarget(agent, inspectedTarget)) ?? null);
  const inspectedSeatId = inspectedAgent === null ? null : stableSeatId(inspectedAgent);
  const inspectedWaveId = inspectedAgent?.waveId ?? null;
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
  const report = useMemo(
    () => (wave === null ? null : buildWaveReport(wave, threadsById, t)),
    [threadsById, wave, t],
  );
  const waveLabel = wave === null ? null : formatWaveLabel(wave);
  const narrow = useNarrowTopLayer(topRef, waves.length > 0);
  const collisionCount = useMemo(() => countWorkingSetCollisionFiles(waveAgents), [waveAgents]);
  const inspecting = inspectedTarget !== null;
  const compact =
    densityOverride === null ? inspecting || focusMode : densityOverride === "compact";

  const handleSelectSeat = (agent: FleetAgentEntry) => {
    setSelectedWaveId(agent.waveId);
    if (matchesInspectedTarget(agent, inspectedTarget)) return;
    inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
  };

  const waveSeatKeys = useMemo(() => (wave?.agents ?? []).map((agent) => agent.key), [wave]);
  const canCompare = waveSeatKeys.length >= 2;
  const pinnedCompare = useMemo(() => {
    const known = new Set(allAgents.map((agent) => agent.key));
    const keys = [...new Set(pinnedKeys)].filter((key) => known.has(key));
    const stale = new Set(pinnedKeys).size - keys.length;
    const sameAsWave =
      keys.length === waveSeatKeys.length && keys.every((key) => waveSeatKeys.includes(key));
    // Pins only earn their own button when they name a different set than the wave.
    return (keys.length >= 2 || stale > 0) && !sameAsWave ? { keys, stale } : null;
  }, [allAgents, pinnedKeys, waveSeatKeys]);
  const compareLabel =
    waveLabel === null
      ? t("Compare seats ({keys})", { keys: SHORTCUT.council })
      : t("Compare {count} {wave} seats ({keys})", {
          keys: SHORTCUT.council,
          count: waveSeatKeys.length,
          wave: waveLabel,
        });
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
    setTopPane(TOP_PANES[next]!);
    tabRefs.current[next]?.focus();
  };

  return (
    <section
      ref={stageRef}
      tabIndex={-1}
      aria-label={t("Live execution stage")}
      data-synapse-execution-stage=""
      data-inspecting={inspecting ? "true" : undefined}
      data-focus-mode={focusMode ? "true" : undefined}
      data-top-density={densityOverride ?? undefined}
      className="syn-stage syn-topo-canvas focus:outline-none"
    >
      <header className="syn-stage-header">
        <Radar aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--syn-cyan)]" />
        <h2 className="syn-stage-eyebrow">{t("Live Execution Stage")}</h2>
        <span
          data-stage-counts=""
          aria-label={`${waveLabel === null ? "" : `${waveLabel}: `}${t(
            "{done} of {count} done, {running} running, {needsYou} need you, {failed} failed; {total} total in thread",
            {
              done: counts.done,
              count: counts.total,
              running: counts.running,
              needsYou: counts.needsYou,
              failed: counts.failed,
              total: allAgents.length,
            },
          )}`}
          className="syn-stage-counts"
        >
          {waveLabel !== null ? (
            <span className="truncate text-[var(--ink-primary)]">{waveLabel}</span>
          ) : null}
          <span data-stage-wave-done="">
            {t("{done} of {count} done", { done: counts.done, count: counts.total })}
          </span>
          {counts.running > 0 ? (
            <span className="text-[var(--status-working)]">
              {t("{count} running", { count: counts.running })}
            </span>
          ) : null}
          {counts.needsYou > 0 ? (
            <span className="text-[var(--status-needs-you)]">
              {t("{count} needs you", { count: counts.needsYou })}
            </span>
          ) : null}
          {counts.failed > 0 ? (
            <span className="text-[var(--status-failed)]">
              {t("{count} failed", { count: counts.failed })}
            </span>
          ) : null}
          {report !== null && report.blockingVerdicts > 0 ? (
            <span
              data-stage-blocking-verdicts={report.blockingVerdicts}
              className="text-[var(--status-failed)]"
            >
              {report.blockingVerdicts === 1
                ? t("{count} blocking verdict", { count: 1 })
                : t("{count} blocking verdicts", { count: report.blockingVerdicts })}
            </span>
          ) : null}
          <span data-stage-thread-total="" className="syn-stage-counts-total">
            {t("{count} total in thread", { count: allAgents.length })}
          </span>
        </span>
        <button
          type="button"
          data-stage-compare=""
          disabled={!canCompare}
          aria-label={compareLabel}
          title={compareLabel}
          onClick={() => openCompareWithKeys(threadId, waveSeatKeys)}
          className="syn-stage-btn"
        >
          <Columns2 className="h-3 w-3" />
          <span>
            {t("Compare")}
            {canCompare ? ` ${waveSeatKeys.length}` : ""}
          </span>
          <kbd className="syn-stage-kbd">{SHORTCUT.council}</kbd>
        </button>
        {onTogglePin ? (
          <button
            className="syn-stage-btn"
            type="button"
            data-icon-only="true"
            onClick={onTogglePin}
            aria-pressed={pinned}
            title={pinned ? t("Unpin stage") : t("Pin stage beside chats")}
            aria-label={pinned ? t("Unpin stage") : t("Pin stage beside chats")}
          >
            {pinned ? <PinOff size={14} /> : <Pin size={14} />}
          </button>
        ) : null}
        <button
          type="button"
          data-icon-only="true"
          aria-label={t("Close execution stage")}
          title={t("Close")}
          onClick={onClose}
          className="syn-stage-btn"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </header>

      {waves.length === 0 && inspectedTarget === null ? (
        <div className="syn-stage-deck-empty">
          <p className="text-xs">{t("No subagents on this thread yet.")}</p>
          <p className="text-2xs">
            {t("Delegated seats appear here live as soon as a wave launches.")}
          </p>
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
                  <div role="tablist" aria-label={t("Stage top layer")} className="syn-stage-tabs">
                    {TOP_PANES.map((paneId, index) => {
                      const pane = { id: paneId, label: topPaneLabel(paneId, t) };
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
                              ? collisionCount === 1
                                ? t("{label}, {count} collision", {
                                    label: pane.label,
                                    count: collisionCount,
                                  })
                                : t("{label}, {count} collisions", {
                                    label: pane.label,
                                    count: collisionCount,
                                  })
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
                  <span className="syn-section-title">{t("Wave topology")}</span>
                )}
                <span className="flex-1" />
                <button
                  type="button"
                  data-stage-density-toggle=""
                  aria-label={compact ? t("Expand wave topology") : t("Compact wave topology")}
                  title={compact ? t("Expand wave topology") : t("Compact wave topology")}
                  onClick={() => setDensityOverride(compact ? "expanded" : "compact")}
                  className="syn-stage-btn"
                >
                  {compact ? (
                    <ChevronsUpDown className="h-3 w-3" />
                  ) : (
                    <ChevronsDownUp className="h-3 w-3" />
                  )}
                  <span>{compact ? t("Expand") : t("Compact")}</span>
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
                      inspectedSeatId={inspectedSeatId}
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
                panelName={t("Live Child Inspector")}
                placement="rail"
                onDismiss={() => inspectSubagent(null)}
              >
                <LiveChildInspector
                  inspectorRef={inspectorRef}
                  showNavToggle={false}
                  backLabel={fromCouncil ? t("Council") : t("Stage")}
                  onBack={() =>
                    fromCouncil
                      ? useCockpitStore.getState().returnToInterruptedWork()
                      : inspectSubagent(null)
                  }
                  onOpenImage={onOpenImage}
                  onForwardedShortcut={onForwardedShortcut}
                />
              </PanelErrorBoundary>
            ) : wave !== null && report !== null ? (
              <StageWaveReport
                key={wave.waveId}
                wave={wave}
                report={report}
                focusMode={focusMode}
                threadsById={threadsById}
                pinnedCompare={pinnedCompare}
                onInspect={handleSelectSeat}
                onComparePinned={(keys) => openCompareWithKeys(threadId, keys)}
                onLocateWave={
                  onLocateWave === undefined ? null : () => onLocateWave(threadId, wave.waveId)
                }
                onSaveRoster={() => openSaveRosterDialog(rosterTargetForWave(threadId, wave))}
              />
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

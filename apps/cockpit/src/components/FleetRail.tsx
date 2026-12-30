import { usePinnedSeatKeys } from "../state/usePinnedSeatKeys.ts";
import { SHORTCUT } from "../state/workspaceShortcuts.ts";
import type {
  WireClaudeVilleFocusStatus,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Pin,
  Square,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useShallow } from "zustand/react/shallow";

import "../styles/cyber-hud.css";
import "../styles/hud-rail.css";
import "../styles/wave-seat.css";
import { useT } from "../i18n/index.ts";
import type { ContextMenuItem } from "../state/contextMenu.ts";
import { OverflowMenuButton } from "./OverflowMenuButton.tsx";
import { reviewFleetAgent } from "../state/attentionInbox.ts";

import {
  formatCompactTokens,
  formatRelativeAge,
  isImeOrEditableKeyEvent,
} from "../state/cockpitHelpers.ts";
import { useCockpitStore, type StopWaveResult } from "../state/cockpitStore.ts";
import {
  ChildForceStopConfirmationRequiredError,
  confirmChildForceStop,
} from "../state/store/subagentsSlice.ts";
import { useSharedClock } from "../state/elapsedTimer.ts";
import { clampPercent } from "../state/formatHelpers.ts";
import {
  countFleetAttentionAgents,
  groupFleetAgentsByWave,
  resolveCompareCandidateKeys,
  selectThreadFleet,
  type FleetAgentEntry,
} from "../state/fleetReducer.ts";
import { useFleetChildShells } from "../state/useFleetChildShells.ts";
import { deriveWaveDisplayLabel, formatWaveLabel } from "../state/fleetWaveLabel.ts";
import {
  detectWorkingSetCollisions,
  formatCompactModelEffort,
  type WorkingSetCollision,
} from "../state/subagentDetails.ts";
import {
  describeAgentStatus,
  labelForClaudeVilleStatus,
  resolveAgentCwd,
  resolveTotalTokens,
  resolveWaveCompletedAtMs,
  summarizeFleet,
} from "../state/subagentFormat.ts";
import { parseWorkspaceDiffStat } from "../state/neuralTape.ts";
import { selectActiveRun } from "../state/threadSync.ts";
import { formatSeatWaitState, resolveSeatWaitState } from "../state/seatWaitState.ts";
import { AgentRow, AgentRowPortrait, resolveAgentCompletedAtMs } from "./AgentRow.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { createStopWaveBinding, sameStopBinding, type StopWaveBinding } from "./paletteModes.ts";
import { TurnProgress } from "./PausedTaskContinue.tsx";
import { RailTraces } from "./RailTraces.tsx";
import { SeatExceptionGlyph } from "./synaptic/SeatExceptionGlyph.tsx";
import { DiffTapeBar, NeuralTapeSpark } from "./synaptic/SynapticMeters.tsx";
import {
  collectWaveBlockers,
  exceptionDataValue,
  formatBlockerJumpAriaLabel,
  formatSeatReference,
  isBlockingVerdict,
  matchesInspectedTarget,
  resolveAgentChildShell,
  resolveNextBlocker,
  resolveSeatException,
  resolveSeatIdentity,
  stableSeatId,
  windowWaveSeats,
} from "./synaptic/waveSeatHelpers.ts";
import { useTimedFeedback } from "./useTimedFeedback.ts";
import type { FleetFilterMode } from "../state/workspaceTypes.ts";

export interface FleetRailProps {
  readonly threadId: string;
  readonly railRef?: RefObject<HTMLElement | null> | undefined;
}

const EMPTY_STRINGS: ReadonlyArray<string> = [];
const EMPTY_RECORD: Readonly<Record<string, string | null>> = {};
const EMPTY_COLLISIONS: ReadonlyArray<WorkingSetCollision> = [];
const CV_FEEDBACK_DURATION_MS = 2_400;
const FLEET_WAVE_ROW_WINDOW = 16;
/** Flatline and fuse readings refresh on this coarse tick while any seat runs. */
const SEAT_CLOCK_TICK_MS = 15_000;
const MAX_PLAN_TICKS = 24;

type PlanTickStatus = NonNullable<
  NonNullable<FleetAgentEntry["planProgress"]>["steps"]
>[number]["status"];

function resolvePlanTicks(agent: FleetAgentEntry): ReadonlyArray<PlanTickStatus> {
  const progress = agent.planProgress;
  if (progress === null) return [];
  if (progress.steps && progress.steps.length > 0) {
    return progress.steps.slice(0, MAX_PLAN_TICKS).map((step) => step.status);
  }
  const total = Math.min(MAX_PLAN_TICKS, Math.max(0, progress.total));
  return Array.from({ length: total }, (_, index) =>
    index < progress.completed
      ? "completed"
      : index === progress.completed && agent.isActive
        ? "running"
        : "pending",
  );
}

interface SeatUnderBarMetrics {
  readonly ticks: ReadonlyArray<PlanTickStatus>;
  readonly burn: number | null;
  readonly fuse: number | null;
}

function resolveSeatUnderBarMetrics(
  agent: FleetAgentEntry,
  totalTokens: number | null,
  waveMaxTokens: number,
  nowMs: number,
): SeatUnderBarMetrics {
  const ticks = resolvePlanTicks(agent);
  const burn =
    totalTokens !== null && totalTokens > 0 && waveMaxTokens > 0
      ? clampPercent((totalTokens / waveMaxTokens) * 100)
      : null;
  const timeoutMs = agent.executionTimeoutMs;
  const fuse =
    timeoutMs !== undefined && timeoutMs > 0 && agent.startedAtMs > 0
      ? clampPercent((((agent.completedAtMs ?? nowMs) - agent.startedAtMs) / timeoutMs) * 100)
      : null;
  return { ticks, burn, fuse };
}

/** Three 2px laser bars under a seat: plan ticks, token burn against the wave, timeout fuse. */
function SeatUnderBars({ metrics }: { readonly metrics: SeatUnderBarMetrics }) {
  const t = useT("fleet");
  const { ticks, burn, fuse } = metrics;
  if (ticks.length === 0 && burn === null && fuse === null) return null;
  const done = ticks.filter((status) => status === "completed" || status === "skipped").length;
  return (
    <div className="hud-rail-bars" data-seat-bars="">
      {ticks.length > 0 ? (
        <div
          className="hud-rail-ticks"
          data-bar="plan"
          role="img"
          aria-label={t("Plan {done} of {count} steps done", { done, count: ticks.length })}
        >
          {ticks.map((status, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- plan steps have no ids; a tick is its position
            <span key={index} className="hud-rail-tick" data-status={status} />
          ))}
        </div>
      ) : null}
      {burn !== null ? (
        <div
          className="hud-laser-track"
          data-bar="burn"
          role="meter"
          aria-label={t("Token burn against the wave peak")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(burn)}
        >
          <span
            className="hud-laser-seg"
            style={{ "--hud-seg-size": `${burn.toFixed(1)}%` } as CSSProperties}
          />
        </div>
      ) : null}
      {fuse !== null ? (
        <div
          className="hud-rail-fuse"
          data-bar="fuse"
          data-tone={fuse >= 90 ? "critical" : fuse >= 75 ? "warn" : undefined}
          role="meter"
          aria-label={t("Execution timeout runway used")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(fuse)}
        >
          <span style={{ "--hud-fill": `${fuse.toFixed(1)}%` } as CSSProperties} />
        </div>
      ) : null}
    </div>
  );
}

interface WaveStopFailureBanner {
  readonly stoppedCount: number;
  readonly totalCount: number;
  readonly failed: StopWaveResult["failed"];
}

function resolveSubagentRunId(
  agent: FleetAgentEntry,
  projectedRunId: string | null,
  shellThread: WireOrchestrationV2ThreadShell | null,
): string | null {
  if (agent.runId) return agent.runId;
  const marker = agent.waveId.indexOf(":wave-");
  if (marker > 0) return agent.waveId.slice(0, marker);
  return projectedRunId ?? shellThread?.activeRunId ?? shellThread?.latestRunId ?? null;
}

const FleetAgentRow = memo(function FleetAgentRow({
  threadId,
  agent,
  childShell,
  sharedModel,
  hasSeparateWorktree,
  collisions,
  isInspected,
  isPinned,
  resolvedRunId,
  confirmForceStopThreadId,
  waveMaxTokens,
  nowMs,
  onInspect,
  onFocusSeat,
  onOpenFullThread,
  onReview,
  onTogglePin,
  onArmForceStop,
  onClearForceStop,
  onRegisterStopButton,
}: {
  readonly threadId: string;
  readonly agent: FleetAgentEntry;
  readonly waveMaxTokens: number;
  readonly nowMs: number;
  readonly childShell: WireOrchestrationV2ThreadShell | null;
  readonly sharedModel: boolean;
  readonly hasSeparateWorktree: boolean;
  readonly collisions: ReadonlyArray<WorkingSetCollision>;
  readonly isInspected: boolean;
  readonly isPinned: boolean;
  readonly resolvedRunId: string | null;
  readonly confirmForceStopThreadId: string | null;
  readonly onInspect: (agent: FleetAgentEntry) => void;
  readonly onFocusSeat: (seatId: string) => void;
  readonly onOpenFullThread: (childThreadId: string) => void;
  readonly onReview: (agent: FleetAgentEntry) => void;
  readonly onTogglePin: (key: string) => void;
  readonly onArmForceStop: (agentKey: string, childThreadId: string) => void;
  readonly onClearForceStop: (agentKey: string) => void;
  readonly onRegisterStopButton: (agentKey: string, button: HTMLButtonElement | null) => void;
}) {
  const t = useT("fleet");
  const stopSubagent = useCockpitStore((state) => state.stopSubagent);
  const focusInClaudeVille = useCockpitStore((state) => state.focusInClaudeVille);
  const tape = useCockpitStore((state) => state.neuralTapeBySeatKey[agent.key]);

  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [cvBusy, setCvBusy] = useState(false);
  const { feedback: cvFeedback, showFeedback: showCvFeedback } =
    useTimedFeedback<WireClaudeVilleFocusStatus>(CV_FEEDBACK_DURATION_MS);

  const identity = resolveSeatIdentity(agent);
  const status = describeAgentStatus(agent, childShell);
  const exception = resolveSeatException(agent, status);
  const modelEffort = formatCompactModelEffort(agent.model, agent.effort, true);
  const totalTokens = resolveTotalTokens(agent.tokenUsage);
  const effectiveCompletedAtMs = resolveAgentCompletedAtMs(agent, status);
  const firstOpPending = agent.operatorPendingActions[0] ?? null;
  const awaitingAge =
    firstOpPending !== null ? formatRelativeAge(firstOpPending.awaitingSinceMs) : "";
  const pendingBackgroundTasks =
    agent.pendingBackgroundTasks ?? childShell?.pendingBackgroundTasks?.length ?? 0;
  const blockedOnThreadWait =
    agent.blockedOnThreadWait === true || childShell?.blockedOnThreadWait === true;
  const activeSubagentCount = agent.activeSubagentCount ?? childShell?.activeSubagentCount ?? 0;
  const waitState = resolveSeatWaitState(
    {
      awaitingAdmission: agent.awaitingAdmission,
      lastTurnActivityAtMs: agent.lastTurnActivityAtMs,
      phase: agent.phase,
      activeToolName: agent.activeToolName,
      pendingBackgroundTasks,
      blockedOnThreadWait,
      activeSubagentCount,
    },
    agent.isActive &&
      !agent.isPaused &&
      !status.needsOperatorAttention &&
      status.kind !== "asked_parent" &&
      agent.phase !== "awaiting_approval" &&
      agent.pendingActions.length === 0,
    nowMs,
  );
  const workspace = agent.workspace?.status === "ready" ? agent.workspace : null;
  const hasTape = tape !== undefined && tape.length > 0 && !status.isTerminal;

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    onClearForceStop(agent.key);
    try {
      await stopSubagent(threadId, {
        subagentId: agent.subagentId,
        childThreadId: agent.childThreadId,
        runId: resolvedRunId,
      });
    } catch (error) {
      if (error instanceof ChildForceStopConfirmationRequiredError) {
        onArmForceStop(agent.key, error.childThreadId);
      } else {
        setStopError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setStopping(false);
    }
  };

  const handleConfirmForceStop = async () => {
    if (stopping || confirmForceStopThreadId === null) return;
    const threadToStop = confirmForceStopThreadId;
    setStopping(true);
    setStopError(null);
    try {
      await confirmChildForceStop(useCockpitStore.getState(), threadId, {
        subagentId: agent.subagentId,
        childThreadId: threadToStop,
        runId: resolvedRunId,
      });
      onClearForceStop(agent.key);
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  };

  const handleFocusClaudeVille = async () => {
    if (cvBusy) return;
    setCvBusy(true);
    try {
      const result = await focusInClaudeVille({
        threadId: agent.childThreadId ?? agent.owningThreadId,
        subagentId: agent.subagentId,
        ...(agent.nativeSessionId ? { nativeSessionId: agent.nativeSessionId } : {}),
        ...(agent.providerDriver ? { provider: agent.providerDriver } : {}),
      });
      showCvFeedback(result.status);
    } catch {
      showCvFeedback("unreachable");
    } finally {
      setCvBusy(false);
    }
  };

  const menuItems: ReadonlyArray<ContextMenuItem> = [
    ...(agent.childThreadId !== null
      ? [
          {
            kind: "action" as const,
            id: "open-thread",
            label: t("Open as full thread"),
            onSelect: () => onOpenFullThread(agent.childThreadId!),
          },
        ]
      : []),
    {
      kind: "action",
      id: "toggle-pin",
      label: isPinned ? t("Unpin from compare") : t("Pin for compare"),
      onSelect: () => onTogglePin(agent.key),
    },
    {
      kind: "action",
      id: "open-claudeville",
      label: t("Open in ClaudeVille"),
      disabled: cvBusy,
      onSelect: () => void handleFocusClaudeVille(),
    },
    ...(agent.isActive || agent.isPaused
      ? [
          {
            kind: "action" as const,
            id: "stop",
            label: stopping ? t("Stopping...") : t("Stop agent"),
            danger: true,
            disabled: stopping,
            onSelect: () => void handleStop(),
          },
        ]
      : []),
  ];

  const exceptionAttr = exceptionDataValue(exception);
  const blockingVerdictSummary =
    exception === "blocking_verdict" ? (agent.structuredVerdict?.summary ?? status.detail) : null;
  const underBarMetrics = resolveSeatUnderBarMetrics(agent, totalTokens, waveMaxTokens, nowMs);
  const hasUnderBars =
    underBarMetrics.ticks.length > 0 ||
    underBarMetrics.burn !== null ||
    underBarMetrics.fuse !== null;

  return (
    <AgentRow
      variant="fleet"
      agent={agent}
      isInspected={isInspected}
      rowAttributes={{
        "data-fleet-agent-key": agent.key,
        "data-seat-identity": identity.id,
        ...(identity.seatIndex !== null ? { "data-seat-index": String(identity.seatIndex) } : {}),
        ...(exceptionAttr !== undefined ? { "data-exception": exceptionAttr } : {}),
      }}
      status={status}
      flatlined={waitState?.kind === "flatline"}
      waitState={waitState}
      hideTelemetry={true}
      hideLaser={hasUnderBars}
      footer={
        /* Tier 4: Live detail / Operator Needs You / Failure / Blocking verdict / Completed preview / Collisions */
        <>
          <div className="space-y-1 pl-8 empty:hidden">
            {status.needsOperatorAttention ? (
              <div
                className={`flex items-center justify-between gap-2 rounded-[var(--radius-card)] px-2 py-1 text-2xs ${
                  status.tone === "input"
                    ? "bg-[var(--status-input-surface)] text-[var(--status-input)]"
                    : "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]"
                }`}
              >
                <span className="min-w-0 flex-1 truncate">
                  {status.detail ?? status.label}
                  {awaitingAge ? (
                    <span className="tabular-nums ml-1 font-mono opacity-80">· {awaitingAge}</span>
                  ) : null}
                </span>
                <button
                  type="button"
                  data-fleet-focus={`review:${agent.key}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onReview(agent);
                  }}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[var(--radius-control)] bg-[var(--surface-canvas)]/70 px-1.5 py-0.5 text-2xs font-medium text-current hover:bg-[var(--surface-canvas)]"
                >
                  <AlertTriangle className="h-2.5 w-2.5" />
                  {t("Review")}
                </button>
              </div>
            ) : status.isActive ? (
              <div className="flex min-w-0 items-center gap-1.5">
                <p className="min-w-0 flex-1 truncate text-xs text-[var(--ink-secondary)]">
                  {status.detail ?? status.label}
                </p>
                {status.kind !== "asked_parent" &&
                status.kind !== "waiting_children" &&
                status.kind !== "queued" &&
                pendingBackgroundTasks === 0 ? (
                  <ElapsedTimer
                    startedAtMs={agent.updatedAtMs}
                    completedAtMs={null}
                    format="quiet"
                    className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-2xs text-[var(--ink-muted)]"
                  />
                ) : null}
              </div>
            ) : status.kind === "failed" && status.detail && status.detail !== status.label ? (
              <p className="line-clamp-2 text-xs text-[var(--status-failed)]">{status.detail}</p>
            ) : exception === "blocking_verdict" && blockingVerdictSummary ? (
              <p className="line-clamp-2 text-xs text-[var(--ink-secondary)]">
                {blockingVerdictSummary}
              </p>
            ) : status.kind === "done" && status.detail ? (
              <p className="truncate text-xs text-[var(--ink-muted)]">{status.detail}</p>
            ) : null}

            {collisions.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {collisions.map((collision) => (
                  <span
                    key={collision.path}
                    data-working-set-collision={collision.path}
                    className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-chip)] bg-[var(--status-needs-you-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-needs-you)]"
                  >
                    <span className="truncate">
                      {t("⚠ {path} also edited by {peers}", {
                        path: collision.path,
                        peers: collision.peerTitles.join(", "),
                      })}
                    </span>
                  </span>
                ))}
              </div>
            ) : null}

            {cvFeedback ? (
              <p role="status" className="font-mono text-2xs text-[var(--ink-muted)]">
                ClaudeVille: {labelForClaudeVilleStatus(cvFeedback)}
              </p>
            ) : null}

            {confirmForceStopThreadId !== null &&
            confirmForceStopThreadId === agent.childThreadId &&
            (childShell?.activeRunId ?? null) === null &&
            (agent.isActive || agent.isPaused) ? (
              <div
                role="alert"
                data-confirm-force-stop-child="true"
                className="rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
              >
                <p>{t("Active run could not be verified. Force stop the entire child thread?")}</p>
                <div className="mt-1 flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={(event) => {
                      event.stopPropagation();
                      onClearForceStop(agent.key);
                    }}
                    className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 hover:bg-[var(--surface-hover)] disabled:opacity-40"
                  >
                    {t("Cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleConfirmForceStop();
                    }}
                    className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--status-failed)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
                  >
                    {t("Force stop thread")}
                  </button>
                </div>
              </div>
            ) : null}

            {stopError ? (
              <p role="alert" className="break-words text-2xs text-[var(--status-failed)]">
                {stopError}
              </p>
            ) : null}
          </div>
          {hasTape || waitState !== null || workspace !== null ? (
            <div className="hud-rail-signal pl-8" data-seat-signal="">
              {hasTape ? (
                <NeuralTapeSpark
                  samples={tape}
                  stalled={waitState?.kind === "flatline"}
                  width={56}
                  height={12}
                  ariaLabel={t("{title} activity tape", { title: agent.title })}
                />
              ) : null}
              {waitState !== null ? (
                <span
                  className={`hud-stamp ${waitState.kind === "flatline" ? "hud-flatline-stamp" : "hud-wait-stamp"}`}
                  data-seat-wait={waitState.kind}
                >
                  {formatSeatWaitState(waitState)}
                </span>
              ) : null}
              {workspace !== null ? (
                <DiffTapeBar
                  stat={parseWorkspaceDiffStat(workspace.diffStat)}
                  commitCount={workspace.commitCount}
                  dirtyFileCount={workspace.dirtyFileCount}
                />
              ) : null}
            </div>
          ) : null}
          <SeatUnderBars metrics={underBarMetrics} />
        </>
      }
    >
      <div className="relative flex min-h-6 min-w-0 items-center gap-2">
        <button
          type="button"
          data-fleet-agent-row-trigger="true"
          data-agent-key={agent.key}
          data-seat-identity={identity.id}
          title={[formatSeatReference(agent, t), modelEffort].filter(Boolean).join(" · ")}
          data-fleet-focus={`inspect:${agent.key}`}
          onFocus={() => onFocusSeat(identity.id)}
          onClick={() => onInspect(agent)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[var(--radius-control)] text-left"
        >
          <AgentRowPortrait variant="fleet" agent={agent} status={status} />
          {identity.numberLabel !== null ? (
            <span data-seat-badge="" className="hud-seat-index">
              {identity.numberLabel}
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-ui font-medium text-[var(--ink-primary)]/90">
            {agent.title}
          </span>
          {isPinned ? (
            <Pin
              aria-label={t("Pinned for compare")}
              className="h-3 w-3 shrink-0 text-[var(--ink-secondary)]"
            />
          ) : null}
        </button>

        {exception === "blocking_verdict" ? (
          <span
            data-fleet-blocking-verdict=""
            title={t("Blocking verdict")}
            className="wave-exception-badge"
          >
            <SeatExceptionGlyph kind="blocking_verdict" size={9} />
            <span>{t("Blocking verdict")}</span>
          </span>
        ) : status.kind === "done" ? (
          <Check
            role="img"
            aria-label={t("Done")}
            className="size-3.5 shrink-0 text-[var(--status-success)]"
          />
        ) : null}
        <ElapsedTimer
          startedAtMs={agent.startedAtMs}
          completedAtMs={effectiveCompletedAtMs}
          format={status.isActive ? "detailed" : "compact"}
          className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
        />

        <div className="flex shrink-0 items-center gap-0.5">
          {agent.isActive || agent.isPaused ? (
            <button
              ref={(node) => onRegisterStopButton(agent.key, node)}
              type="button"
              disabled={stopping}
              onClick={(event) => {
                event.stopPropagation();
                void handleStop();
              }}
              aria-label={
                stopping ? t("Stopping agent") : t("Stop {title}", { title: agent.title })
              }
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-40"
            >
              <Square className="h-3 w-3" />
              <span className="sr-only">{stopping ? t("Stopping...") : t("Stop")}</span>
            </button>
          ) : null}

          <OverflowMenuButton
            label={t("Card actions for {title}", { title: agent.title })}
            menuLabel={t("{title} actions", { title: agent.title })}
            items={menuItems}
            className="size-6 hover:bg-[var(--surface-active)]"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-8 font-mono text-2xs text-[var(--ink-muted)] empty:hidden">
        {modelEffort && !sharedModel ? <span className="truncate">{modelEffort}</span> : null}
        {totalTokens !== null ? (
          <span className="tabular-nums shrink-0">
            {t("{tokens} tok", { tokens: formatCompactTokens(totalTokens) })}
          </span>
        ) : null}
        {agent.toolCount > 0 ? (
          <span className="tabular-nums shrink-0">
            {agent.toolCount === 1
              ? t("{count} tool", { count: agent.toolCount })
              : t("{count} tools", { count: agent.toolCount })}
          </span>
        ) : null}
        {agent.origin === "provider_native" ? (
          <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 text-[var(--ink-muted)]">
            {t("Native")}
          </span>
        ) : null}
        {hasSeparateWorktree ? (
          <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 text-[var(--ink-secondary)]">
            WT
          </span>
        ) : null}
        {agent.pause !== null ? (
          <span
            data-fleet-paused-badge=""
            className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--status-needs-you-surface)] px-1 py-0.5 font-medium text-[var(--status-needs-you)]"
          >
            {t("Paused")}
          </span>
        ) : null}
        {agent.pause?.reason === "execution_timeout" ? (
          <span className="shrink-0 text-[var(--status-needs-you)]">{t("Timed out")}</span>
        ) : null}
        <TurnProgress pause={agent.pause} />
        {status.isTerminal && status.kind !== "done" ? (
          <span className="shrink-0 font-medium" style={{ color: status.dotColorVar }}>
            {status.label}
          </span>
        ) : null}
      </div>
    </AgentRow>
  );
});

export function FleetRail(props: FleetRailProps) {
  return <ThreadFleetRail key={props.threadId} {...props} />;
}

function ThreadFleetRail({ threadId, railRef }: FleetRailProps) {
  const t = useT("fleet");
  const allAgents = useCockpitStore((state) => selectThreadFleet(state, threadId));
  const agentCwds = useCockpitStore(
    useShallow((state) =>
      allAgents.length === 0
        ? EMPTY_RECORD
        : Object.fromEntries(
            allAgents.map((agent) => [
              agent.key,
              resolveAgentCwd(agent, state.subagentTelemetryByKey, state.shell.threadsById),
            ]),
          ),
    ),
  );
  const subagentsCache = useCockpitStore(
    (state) => state.threadSubagentsByThreadId[threadId] ?? null,
  );
  const projectedThread = useCockpitStore((state) =>
    state.activeThread.threadId === threadId
      ? (state.activeThread.projection?.thread ?? null)
      : null,
  );
  const projectedRunId = useCockpitStore((state) => {
    const projection =
      state.activeThread.threadId === threadId ? state.activeThread.projection : null;
    return selectActiveRun(projection)?.id ?? projection?.runs.at(-1)?.id ?? null;
  });
  const childShellsById = useFleetChildShells(allAgents);
  const rootShell = useCockpitStore((state) => state.shell.threadsById[threadId] ?? null);
  const rootProjectId = projectedThread?.projectId ?? rootShell?.projectId ?? null;
  const projectWorkspaceRoot = useCockpitStore((state) =>
    rootProjectId !== null
      ? (state.shell.projectsById[rootProjectId]?.workspaceRoot ?? null)
      : null,
  );
  const focusMode = useCockpitStore((state) => state.workspace.focus);
  const shellThread = rootShell;
  const inspectedTarget = useCockpitStore((state) => state.inspectedChild.target);
  const highlightedWaveId = useCockpitStore((state) => state.highlightedWaveId);
  const pinnedKeys = usePinnedSeatKeys(threadId);

  const setFleetRailOpen = useCockpitStore((state) => state.setFleetRailOpen);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const selectThread = useCockpitStore((state) => state.selectThread);
  const togglePinForCompare = useCockpitStore((state) => state.togglePinForCompare);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const stopSubagentWave = useCockpitStore((state) => state.stopSubagentWave);
  const loadThreadSubagents = useCockpitStore((state) => state.loadThreadSubagents);

  const [savedView] = useState(() => useCockpitStore.getState().fleetViewByThreadId[threadId]);
  const [initialHighlight] = useState(highlightedWaveId);
  const [filter, setFilter] = useState<FleetFilterMode>(savedView?.filter ?? "all");
  const [expandedOverrides, setExpandedOverrides] = useState<Readonly<Record<string, boolean>>>(
    savedView?.expanded ?? {},
  );
  const [unwindowedWaveIds, setUnwindowedWaveIds] = useState<Readonly<Record<string, boolean>>>(
    savedView?.unwindowed ?? {},
  );
  const [revealedSeatIdsByWave, setRevealedSeatIdsByWave] = useState<
    Readonly<Record<string, ReadonlyArray<string>>>
  >({});
  const [focusedSeatId, setFocusedSeatId] = useState<string | null>(null);
  const [stoppingWaveIds, setStoppingWaveIds] = useState<Readonly<Record<string, boolean>>>({});
  const [confirmStopBinding, setConfirmStopBinding] = useState<StopWaveBinding | null>(null);
  const [confirmForceStop, setConfirmForceStop] = useState<{
    readonly agentKey: string;
    readonly childThreadId: string;
  } | null>(null);
  const [waveFailuresById, setWaveFailuresById] = useState<
    Readonly<Record<string, WaveStopFailureBanner>>
  >({});

  const waveHeaderRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const stopButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const filterTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleArmForceStop = useCallback((agentKey: string, childThreadId: string) => {
    setConfirmForceStop({ agentKey, childThreadId });
  }, []);

  const handleClearForceStop = useCallback((agentKey: string) => {
    setConfirmForceStop((prev) => (prev?.agentKey === agentKey ? null : prev));
  }, []);

  const handleRegisterStopButton = useCallback(
    (agentKey: string, button: HTMLButtonElement | null) => {
      if (button === null) stopButtonRefs.current.delete(agentKey);
      else stopButtonRefs.current.set(agentKey, button);
    },
    [],
  );

  // One coarse clock for every row: memoized rows re-render once per tick, not on every frame.
  const hasLiveSeat = allAgents.some((agent) => agent.isActive);
  const nowMs = useSharedClock(hasLiveSeat, SEAT_CLOCK_TICK_MS);

  const collisionsByAgentKey = useMemo(() => detectWorkingSetCollisions(allAgents), [allAgents]);

  const titleBySubagentId = useMemo(
    () => new Map(allAgents.map((agent) => [agent.subagentId, agent.title])),
    [allAgents],
  );

  const agentsByKey = useMemo(
    () => new Map(allAgents.map((agent) => [agent.key, agent])),
    [allAgents],
  );

  const summary = useMemo(
    () => summarizeFleet(allAgents, childShellsById),
    [allAgents, childShellsById],
  );
  const attentionFilterCount = useMemo(
    () => countFleetAttentionAgents(allAgents, childShellsById),
    [allAgents, childShellsById],
  );

  const allWaves = useMemo(
    () => groupFleetAgentsByWave(allAgents, "all", childShellsById),
    [allAgents, childShellsById],
  );
  const wavesById = useMemo(() => new Map(allWaves.map((wave) => [wave.waveId, wave])), [allWaves]);
  const stopBindingByWaveId = useMemo(() => {
    const map = new Map<string, StopWaveBinding>();
    for (const wave of allWaves) {
      const stoppable = wave.agents.filter((agent) => agent.isActive || agent.isPaused);
      if (stoppable.length === 0) continue;
      map.set(
        wave.waveId,
        createStopWaveBinding({
          threadId,
          waveId: wave.waveId,
          durable: wave.agents.some((agent) => agent.seatIndex !== undefined),
          subagentIds: stoppable.map((agent) => agent.subagentId),
          label: formatWaveLabel(wave),
        }),
      );
    }
    return map;
  }, [allWaves, threadId]);
  // Automatically disarm if target seat IDs, wave presence, or durability drift after arming.
  if (
    confirmStopBinding !== null &&
    !sameStopBinding(confirmStopBinding, stopBindingByWaveId.get(confirmStopBinding.waveId))
  ) {
    setConfirmStopBinding(null);
  }
  const confirmForceStopAgent =
    confirmForceStop !== null ? (agentsByKey.get(confirmForceStop.agentKey) ?? null) : null;
  const confirmForceStopChildShell =
    confirmForceStopAgent?.childThreadId != null
      ? (childShellsById[confirmForceStopAgent.childThreadId] ?? null)
      : null;
  const confirmForceStopActive =
    confirmForceStop !== null &&
    confirmForceStopAgent !== null &&
    confirmForceStopAgent.childThreadId === confirmForceStop.childThreadId &&
    (confirmForceStopChildShell?.activeRunId ?? null) === null &&
    (confirmForceStopAgent.isActive || confirmForceStopAgent.isPaused);
  // Disarm if the seat disappears, switches child thread, gains a known runId, or settles.
  if (confirmForceStop !== null && !confirmForceStopActive) {
    setConfirmForceStop(null);
  }
  const waves = useMemo(
    () =>
      filter === "all" ? allWaves : groupFleetAgentsByWave(allAgents, filter, childShellsById),
    [allAgents, allWaves, childShellsById, filter],
  );
  const highlighted =
    highlightedWaveId && wavesById.has(highlightedWaveId) ? highlightedWaveId : null;
  const [lastHighlight, setLastHighlight] = useState<string | null>(null);
  if (highlighted !== lastHighlight) {
    setLastHighlight(highlighted);
    if (highlighted) {
      setExpandedOverrides((prev) => ({ ...prev, [highlighted]: true }));
      if (!waves.some((wave) => wave.waveId === highlighted)) setFilter("all");
    }
  }

  const scrollerRef = useRef<HTMLDivElement>(null);
  const saveView = useEffectEvent((node: HTMLElement) => {
    const active = node.ownerDocument.activeElement;
    useCockpitStore.getState().saveFleetView(threadId, {
      filter,
      expanded: expandedOverrides,
      unwindowed: unwindowedWaveIds,
      scrollTop: node.scrollTop,
      focusKey:
        active instanceof HTMLElement && node.closest("aside")?.contains(active)
          ? active.dataset.fleetFocus
          : undefined,
    });
  });
  const hasWaves = allWaves.length > 0;
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- snapshot the outgoing rail before React removes its scroller and the focused row
  useLayoutEffect(() => {
    if (!hasWaves) return;
    const node = scrollerRef.current;
    if (!node) return;
    if (savedView && !initialHighlight) {
      node.scrollTop = savedView.scrollTop;
      const key = savedView.focusKey;
      if (key) {
        // The containing dialog sets its own initial focus after mount.
        queueMicrotask(() => {
          const rail = node.closest("aside");
          if (!rail?.isConnected || useCockpitStore.getState().attentionReturnPoint) return;
          const controls = Array.from(rail.querySelectorAll<HTMLElement>("[data-fleet-focus]"));
          const target =
            controls.find((el) => el.dataset.fleetFocus === key) ??
            controls.find((el) => el.dataset.fleetFocus === key.replace(/^review:/u, "inspect:")) ??
            rail.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
          target?.focus({ preventScroll: true });
        });
      }
    }
    return () => saveView(node);
  }, [hasWaves, savedView, initialHighlight]);

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);
  const validPinnedCount = useMemo(() => {
    const validKeys = new Set(allAgents.map((agent) => agent.key));
    let count = 0;
    for (const key of pinnedSet) {
      if (validKeys.has(key)) count += 1;
    }
    return count;
  }, [allAgents, pinnedSet]);
  const compareCandidateKeys = useMemo(
    () => resolveCompareCandidateKeys(allAgents, pinnedKeys),
    [allAgents, pinnedKeys],
  );

  const thread = projectedThread ?? shellThread;
  const cwd = thread?.worktreePath ?? projectWorkspaceRoot;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- scrolls highlighted wave header into view when targeted from the timeline
  useEffect(() => {
    if (!highlighted) return;
    const headerEl = waveHeaderRefs.current.get(highlighted);
    if (headerEl && typeof headerEl.scrollIntoView === "function") {
      headerEl.scrollIntoView({ block: "nearest" });
    }
  }, [highlighted]);

  const handleInspect = useCallback(
    (agent: FleetAgentEntry) => {
      inspectSubagent({
        key: agent.key,
        owningThreadId: agent.owningThreadId,
        subagentId: agent.subagentId,
        childThreadId: agent.childThreadId,
        origin: agent.origin,
      });
    },
    [inspectSubagent],
  );

  const handleOpenFullThread = useCallback(
    (childThreadId: string) => {
      selectThread(childThreadId);
    },
    [selectThread],
  );

  const handleReview = useCallback((agent: FleetAgentEntry) => {
    reviewFleetAgent(useCockpitStore.getState(), agent);
  }, []);

  const handleTogglePin = useCallback(
    (key: string) => {
      togglePinForCompare(threadId, key);
    },
    [threadId, togglePinForCompare],
  );

  // Pass the exact candidate set: a bare open would substitute the Stage's selected wave for the pins.
  const handleOpenCompare = () => {
    if (compareCandidateKeys.length < 2) return;
    openCompareWithKeys(threadId, compareCandidateKeys);
  };

  const handleStopWave = async (binding: StopWaveBinding) => {
    const waveId = binding.waveId;
    setConfirmStopBinding(null);
    if (stoppingWaveIds[waveId]) return;
    const store = useCockpitStore.getState();
    const liveAgents = selectThreadFleet(store, threadId);
    const liveWave = groupFleetAgentsByWave(liveAgents, "all", store.shell.threadsById).find(
      (candidate) => candidate.waveId === waveId,
    );
    const liveStoppable =
      liveWave?.agents.filter((agent) => agent.isActive || agent.isPaused) ?? [];
    const liveBinding =
      liveWave === undefined || liveStoppable.length === 0
        ? null
        : createStopWaveBinding({
            threadId,
            waveId,
            durable: liveWave.agents.some((agent) => agent.seatIndex !== undefined),
            subagentIds: liveStoppable.map((agent) => agent.subagentId),
            label: binding.label,
          });
    if (!sameStopBinding(binding, liveBinding)) return;
    const activeIds = binding.targetSubagentIds;
    if (activeIds.length === 0) return;

    setStoppingWaveIds((prev) => ({ ...prev, [waveId]: true }));
    try {
      const result = binding.durable
        ? await stopSubagentWave(threadId, activeIds, waveId)
        : await stopSubagentWave(threadId, activeIds);
      if (result.failed.length > 0) {
        setWaveFailuresById((prev) => ({
          ...prev,
          [waveId]: {
            stoppedCount: result.stopped.length,
            totalCount: activeIds.length,
            failed: result.failed,
          },
        }));
      } else {
        setWaveFailuresById((prev) => {
          if (!(waveId in prev)) return prev;
          const { [waveId]: _removed, ...rest } = prev;
          return rest;
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWaveFailuresById((prev) => ({
        ...prev,
        [waveId]: {
          stoppedCount: 0,
          totalCount: activeIds.length,
          failed: activeIds.map((subagentId) => ({
            subagentId,
            error: message,
          })),
        },
      }));
    } finally {
      setStoppingWaveIds((prev) => {
        const { [waveId]: _done, ...rest } = prev;
        return rest;
      });
    }
  };

  const dismissWaveFailure = (waveId: string) => {
    setWaveFailuresById((prev) => {
      if (!(waveId in prev)) return prev;
      const { [waveId]: _removed, ...rest } = prev;
      return rest;
    });
  };

  const cancelWaveStop = () => {
    if (confirmStopBinding === null) return;
    waveHeaderRefs.current
      .get(confirmStopBinding.waveId)
      ?.querySelector<HTMLButtonElement>("[data-stop-wave]")
      ?.focus();
    setConfirmStopBinding(null);
  };

  const handleRailKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isImeOrEditableKeyEvent(event)) return;

    if (event.key === "Escape" && confirmForceStop !== null && confirmForceStopActive) {
      event.preventDefault();
      event.stopPropagation();
      stopButtonRefs.current.get(confirmForceStop.agentKey)?.focus();
      setConfirmForceStop(null);
      return;
    }

    if (event.key === "Escape" && confirmStopBinding !== null) {
      event.preventDefault();
      event.stopPropagation();
      cancelWaveStop();
      return;
    }

    const asideEl = event.currentTarget;

    if (event.key === "j" || event.key === "k") {
      const triggers = Array.from(
        asideEl.querySelectorAll<HTMLButtonElement>('[data-fleet-agent-row-trigger="true"]'),
      );
      if (triggers.length === 0) return;
      event.preventDefault();
      const activeEl = globalThis.document?.activeElement;
      const currentIdx = triggers.findIndex((btn) => btn === activeEl);
      if (event.key === "j") {
        const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % triggers.length;
        triggers[nextIdx]?.focus();
      } else {
        const prevIdx =
          currentIdx === -1
            ? triggers.length - 1
            : (currentIdx - 1 + triggers.length) % triggers.length;
        triggers[prevIdx]?.focus();
      }
      return;
    }

    if (event.key === "r") {
      const activeEl = globalThis.document?.activeElement;
      if (!(activeEl instanceof HTMLElement)) return;
      const agentKey = activeEl.getAttribute("data-agent-key");
      if (!agentKey) return;
      const agent = agentsByKey.get(agentKey);
      if (!agent) return;
      const childShell =
        agent.childThreadId !== null ? (childShellsById[agent.childThreadId] ?? null) : null;
      if (describeAgentStatus(agent, childShell).needsOperatorAttention) {
        event.preventDefault();
        handleReview(agent);
      }
    }
  };

  if (allWaves.length === 0) {
    return (
      <aside
        ref={railRef}
        tabIndex={-1}
        aria-label={t("Fleet waves rail")}
        data-fleet-rail=""
        data-focus-mode={focusMode ? "true" : undefined}
        className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)] focus:outline-none"
      >
        <div className="fleet-rail-head">
          <h2 className="fleet-rail-name">{t("Fleet")}</h2>
          <RailTraces className="fleet-rail-traces" />
          <button
            type="button"
            aria-label={t("Close fleet rail ({keys})", { keys: SHORTCUT.fleet })}
            onClick={() => setFleetRailOpen(threadId, false)}
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <p className="px-4 py-3 text-xs text-[var(--ink-muted)]">
          {t("No subagents on this thread yet.")}
        </p>
      </aside>
    );
  }

  const filterTabs: ReadonlyArray<{
    readonly id: FleetFilterMode;
    readonly label: string;
    readonly count: number;
  }> = [
    {
      id: "active",
      label: t("Active"),
      count: allAgents.filter((agent) => agent.isActive).length,
    },
    { id: "all", label: t("All"), count: allAgents.length },
    { id: "attention", label: t("Attention"), count: attentionFilterCount },
  ];

  const handleFilterTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % filterTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + filterTabs.length) % filterTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = filterTabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = filterTabs[nextIndex];
    if (!nextTab) return;
    setFilter(nextTab.id);
    setConfirmStopBinding(null);
    filterTabRefs.current[nextIndex]?.focus();
  };

  const stalePinCount = pinnedSet.size - validPinnedCount;
  const compareLabel = `${
    validPinnedCount >= 2
      ? t("Compare pinned ({count})", { count: validPinnedCount })
      : t("Compare wave")
  }${
    stalePinCount > 0
      ? stalePinCount === 1
        ? t(", {count} stale pin ignored", { count: stalePinCount })
        : t(", {count} stale pins ignored", { count: stalePinCount })
      : ""
  }`;

  return (
    <aside
      ref={railRef}
      tabIndex={-1}
      aria-label={t("Fleet waves rail")}
      data-fleet-rail=""
      data-focus-mode={focusMode ? "true" : undefined}
      onKeyDown={handleRailKeyDown}
      className="flex h-full min-h-0 flex-col border-l border-[var(--hairline-subtle)] bg-[var(--surface-rail)] focus:outline-none"
    >
      <div className="fleet-rail-head">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="fleet-rail-name shrink-0">{t("Fleet")}</h2>
          <span
            aria-label={t(
              "{needsYou} need attention, {failed} failed, {running} running of {count} total agents",
              {
                needsYou: summary.needsYou,
                failed: summary.failed,
                running: summary.running,
                count: summary.total,
              },
            )}
            className="fleet-rail-count truncate"
          >
            {summary.needsYou
              ? t("{count} needs you", { count: summary.needsYou })
              : summary.failed
                ? t("{count} failed", { count: summary.failed })
                : summary.running
                  ? t("{count} running", { count: summary.running })
                  : summary.queued
                    ? t("{count} queued", { count: summary.queued })
                    : String(summary.total).padStart(2, "0")}
          </span>
        </div>

        <RailTraces className="fleet-rail-traces" />

        <div className="flex shrink-0 items-center gap-0.5">
          {compareCandidateKeys.length >= 2 ? (
            <button
              type="button"
              aria-label={`${compareLabel} (${SHORTCUT.council})`}
              data-fleet-focus="compare"
              title={`${compareLabel} (${SHORTCUT.council})`}
              onClick={handleOpenCompare}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[2px] border border-[var(--hairline-subtle)] bg-[var(--surface-code)] px-2 font-mono text-2xs font-medium text-[var(--ink-secondary)] hover:border-[var(--syn-cyan-border)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <Columns2 className="h-3 w-3" />
              <span>
                {t("Compare")}
                {validPinnedCount >= 2 ? ` (${validPinnedCount})` : ""}
              </span>
              {stalePinCount > 0 ? (
                <span data-fleet-stale-pins={stalePinCount} className="text-[var(--ink-faint)]">
                  · {t("{count} stale", { count: stalePinCount })}
                </span>
              ) : null}
            </button>
          ) : null}
          <button
            type="button"
            aria-label={t("Close fleet rail ({keys})", { keys: SHORTCUT.fleet })}
            onClick={() => setFleetRailOpen(threadId, false)}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border border-transparent text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="fleet-rail-filters shrink-0 px-2.5 pt-2 pb-2.5">
        <div
          role="tablist"
          aria-label={t("Filter fleet agents")}
          className="fleet-filter-strip grid grid-cols-[1fr_auto_1.25fr] gap-0.5 p-0.5"
        >
          {filterTabs.map((tab, index) => {
            const selected = filter === tab.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  filterTabRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                data-fleet-focus={`filter:${tab.id}`}
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                onClick={() => {
                  setFilter(tab.id);
                  setConfirmStopBinding(null);
                }}
                onKeyDown={(event) => handleFilterTabKeyDown(event, index)}
                className="fleet-filter-tab flex min-w-0 cursor-pointer flex-wrap items-center justify-center gap-1 rounded-[2px] px-1.5 py-1"
              >
                <span>{tab.label}</span>
                <span className="fleet-filter-count tabular-nums">{tab.count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div
        ref={scrollerRef}
        data-fleet-scroll=""
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-2"
      >
        {waves.length === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-[var(--ink-muted)]">
            {filter === "active"
              ? t("No active agents in current waves.")
              : filter === "attention"
                ? t("No attention agents in current waves.")
                : t("No all agents in current waves.")}
          </p>
        ) : (
          waves.map((wave, index) => {
            const wholeWave = wavesById.get(wave.waveId) ?? wave;
            const counts = summarizeFleet(wholeWave.agents, childShellsById);
            const needsYou = counts.needsYou - wholeWave.pausedCount;
            const waveBlockers = collectWaveBlockers(wholeWave.agents, childShellsById);
            const waveBlockingVerdicts = wholeWave.agents.filter((agent) =>
              isBlockingVerdict(agent.structuredVerdict),
            ).length;
            const inspectedInWave =
              wholeWave.agents.find((agent) => matchesInspectedTarget(agent, inspectedTarget)) ??
              null;
            const nextBlocker = resolveNextBlocker(
              waveBlockers,
              inspectedInWave === null ? null : stableSeatId(inspectedInWave),
            );
            const nextBlockerException =
              nextBlocker === null
                ? null
                : resolveSeatException(
                    nextBlocker.target,
                    describeAgentStatus(
                      nextBlocker.target,
                      resolveAgentChildShell(nextBlocker.target, childShellsById),
                    ),
                  );
            const isHighlighted = highlighted === wave.waveId;
            const isExpanded =
              expandedOverrides[wave.waveId] ??
              (filter !== "all" ||
                index === 0 ||
                counts.running > 0 ||
                counts.queued > 0 ||
                counts.needsYou > 0 ||
                counts.failed > 0 ||
                waveBlockingVerdicts > 0 ||
                wave.agents.some((agent) => matchesInspectedTarget(agent, inspectedTarget)));
            const failureBanner = waveFailuresById[wave.waveId] ?? null;
            const isStoppingWave = stoppingWaveIds[wave.waveId] === true;
            const showsEveryRow =
              unwindowedWaveIds[wave.waveId] === true ||
              wave.agents.length <= FLEET_WAVE_ROW_WINDOW;
            const pinnedIds = new Set(revealedSeatIdsByWave[wave.waveId] ?? EMPTY_STRINGS);
            if (focusedSeatId !== null) pinnedIds.add(focusedSeatId);
            const visibleAgents = showsEveryRow
              ? wave.agents
              : windowWaveSeats({
                  agents: wave.agents,
                  limit: FLEET_WAVE_ROW_WINDOW,
                  threadsById: childShellsById,
                  pinnedSeatIds: pinnedIds,
                  isPinned: (agent) => matchesInspectedTarget(agent, inspectedTarget),
                });
            const hiddenRowCount = wave.agents.length - visibleAgents.length;
            const waveDisplayLabel = deriveWaveDisplayLabel(wholeWave);
            const waveLabel = formatWaveLabel(wave);
            const first = wholeWave.agents[0];
            const commonModel =
              first &&
              wholeWave.agents.length > 1 &&
              wholeWave.agents.every(
                (agent) => agent.model === first.model && agent.effort === first.effort,
              )
                ? formatCompactModelEffort(first.model, first.effort, true)
                : null;
            const waveCompletedAtMs = resolveWaveCompletedAtMs(
              wholeWave,
              wholeWave.activeCount > 0,
            );
            const waveMaxTokens = wholeWave.agents.reduce(
              (max, agent) => Math.max(max, resolveTotalTokens(agent.tokenUsage) ?? 0),
              0,
            );
            const waveStopBinding = stopBindingByWaveId.get(wave.waveId) ?? null;
            const confirming =
              waveStopBinding !== null && sameStopBinding(confirmStopBinding, waveStopBinding);
            const stopCount = waveStopBinding?.seatCount ?? 0;
            const hiddenStopCount =
              stopCount - wave.agents.filter((agent) => agent.isActive || agent.isPaused).length;
            const showCompare = wholeWave.agents.length >= 2;

            return (
              <section
                key={wave.waveId}
                data-wave-id={wave.waveId}
                className={`border-t border-[var(--hairline-subtle)] pt-2 pb-1 first:border-t-0 first:pt-0 ${
                  isHighlighted
                    ? "rounded-r-[var(--radius-card)] border-l-2 border-l-[var(--accent-brand)] bg-[var(--surface-active)]/60 pl-1"
                    : ""
                }`}
              >
                <div
                  ref={(node) => {
                    if (node) {
                      waveHeaderRefs.current.set(wave.waveId, node);
                    } else {
                      waveHeaderRefs.current.delete(wave.waveId);
                    }
                  }}
                  className="flex items-start gap-1 px-1.5 py-1"
                >
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    data-fleet-focus={`wave:${wave.waveId}`}
                    onClick={() =>
                      setExpandedOverrides((prev) => ({
                        ...prev,
                        [wave.waveId]: !isExpanded,
                      }))
                    }
                    className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 rounded-[var(--radius-control)] text-left"
                  >
                    <span className="flex h-6 w-full min-w-0 items-center gap-1.5">
                      {isExpanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                      )}
                      <span
                        title={waveDisplayLabel}
                        className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--ink-primary)]"
                      >
                        {waveLabel}
                        {waveDisplayLabel !== waveLabel ? ` · ${waveDisplayLabel}` : ""}
                      </span>
                      <ElapsedTimer
                        startedAtMs={wave.startedAtMs}
                        completedAtMs={waveCompletedAtMs}
                        format={wholeWave.activeCount > 0 ? "detailed" : "compact"}
                        className="shrink-0 font-mono text-2xs text-[var(--ink-muted)]"
                      />
                    </span>
                    <span
                      data-wave-counts=""
                      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 overflow-hidden pl-4 text-xs whitespace-nowrap text-[var(--ink-muted)] tabular-nums"
                    >
                      {needsYou > 0 ? (
                        <span className="font-medium text-[var(--status-needs-you)]">
                          {t("{count} needs you", { count: needsYou })}
                        </span>
                      ) : null}
                      {wholeWave.pausedCount > 0 ? (
                        <span
                          data-wave-paused-count=""
                          className="font-medium text-[var(--status-needs-you)]"
                        >
                          {t("{count} paused", { count: wholeWave.pausedCount })}
                        </span>
                      ) : null}
                      {counts.failed > 0 ? (
                        <span className="text-[var(--status-failed)]">
                          {t("{count} failed", { count: counts.failed })}
                        </span>
                      ) : null}
                      {waveBlockingVerdicts > 0 ? (
                        <span
                          data-wave-blocking-verdicts={waveBlockingVerdicts}
                          className="font-medium text-[var(--status-failed)]"
                        >
                          {waveBlockingVerdicts === 1
                            ? t("{count} blocking verdict", { count: 1 })
                            : t("{count} blocking verdicts", { count: waveBlockingVerdicts })}
                        </span>
                      ) : null}
                      {counts.running > 0 ? (
                        <span className="text-[var(--status-working)]">
                          {t("{count} running", { count: counts.running })}
                        </span>
                      ) : null}
                      {counts.queued > 0 ? (
                        <span>{t("{count} queued", { count: counts.queued })}</span>
                      ) : null}
                      {counts.done > 0 ? (
                        <span>{t("{count} done", { count: counts.done })}</span>
                      ) : null}
                      {counts.stopped > 0 ? (
                        <span>{t("{count} stopped", { count: counts.stopped })}</span>
                      ) : null}
                    </span>
                    {isExpanded && commonModel ? (
                      <span
                        data-wave-model=""
                        className="max-w-full truncate pl-4 font-mono text-2xs text-[var(--ink-muted)]"
                      >
                        {commonModel}
                      </span>
                    ) : null}
                  </button>

                  {showCompare || stopCount > 0 ? (
                    <div data-wave-actions="" className="flex shrink-0 items-center gap-0.5">
                      {showCompare ? (
                        <button
                          type="button"
                          aria-label={t("Compare {wave}", { wave: waveLabel })}
                          title={t("Compare {wave}", { wave: waveLabel })}
                          data-fleet-focus={`compare:${wave.waveId}`}
                          onClick={() =>
                            openCompareWithKeys(
                              threadId,
                              wholeWave.agents.map((agent) => agent.key),
                            )
                          }
                          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                        >
                          <Columns2 className="h-3 w-3" />
                        </button>
                      ) : null}
                      {stopCount > 0 ? (
                        <button
                          type="button"
                          disabled={isStoppingWave}
                          data-stop-wave=""
                          title={t("Stop Wave")}
                          aria-label={t("Stop Wave ({wave})", { wave: waveLabel })}
                          aria-expanded={confirming}
                          onClick={() => setConfirmStopBinding(confirming ? null : waveStopBinding)}
                          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] hover:bg-[var(--status-failed-surface)] hover:text-[var(--status-failed)] disabled:opacity-40"
                        >
                          <Square className="h-3 w-3" />
                          <span className="sr-only">
                            {isStoppingWave ? t("Stopping...") : t("Stop Wave")}
                          </span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {confirming && waveStopBinding !== null && stopCount > 0 ? (
                  <div className="mx-1 my-1 rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-2.5 py-2 text-xs text-[var(--ink-primary)]">
                    <p className="text-xs font-medium">{t("Stop the whole wave?")}</p>
                    {wholeWave.pausedCount > 0 || hiddenStopCount > 0 ? (
                      <p className="mt-1 text-xs">
                        {[
                          wholeWave.pausedCount > 0 &&
                            t("{count} paused", { count: wholeWave.pausedCount }),
                          hiddenStopCount > 0 &&
                            t("{count} hidden by filter", { count: hiddenStopCount }),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    ) : null}
                    <div className="mt-1 flex flex-wrap justify-end gap-2">
                      <button
                        type="button"
                        onClick={cancelWaveStop}
                        className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 hover:bg-[var(--surface-hover)]"
                      >
                        {t("Cancel")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleStopWave(waveStopBinding)}
                        className="cursor-pointer rounded-[var(--radius-control)] px-2 py-1 font-medium text-[var(--status-failed)] hover:bg-[var(--surface-hover)]"
                      >
                        {stopCount === 1
                          ? t("Stop {count} agent", { count: stopCount })
                          : t("Stop {count} agents", { count: stopCount })}
                      </button>
                    </div>
                  </div>
                ) : null}

                {failureBanner ? (
                  <div
                    role="alert"
                    className="mx-1 my-1 flex items-start justify-between gap-2 rounded-[var(--radius-card)] bg-[var(--status-failed-surface)] px-2.5 py-1.5 text-2xs text-[var(--status-failed)]"
                  >
                    <span className="min-w-0 break-words">
                      {t("Stopped {stopped} of {count} agents; failed: {failures}", {
                        stopped: failureBanner.stoppedCount,
                        count: failureBanner.totalCount,
                        failures: failureBanner.failed
                          .map(
                            (entry) =>
                              `${titleBySubagentId.get(entry.subagentId) ?? entry.subagentId} (${entry.error})`,
                          )
                          .join(", "),
                      })}
                    </span>
                    <button
                      type="button"
                      aria-label={t("Dismiss wave stop failure banner")}
                      onClick={() => dismissWaveFailure(wave.waveId)}
                      className="shrink-0 cursor-pointer rounded-[var(--radius-control)] p-0.5 text-[var(--status-failed)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : null}

                {nextBlocker !== null ? (
                  <div className="fleet-blocker-bar">
                    <button
                      type="button"
                      data-fleet-next-blocker={wave.waveId}
                      data-fleet-focus={`blocker:${wave.waveId}`}
                      aria-label={formatBlockerJumpAriaLabel(nextBlocker, t)}
                      onClick={() => {
                        const target = nextBlocker.target;
                        const targetId = stableSeatId(target);
                        setExpandedOverrides((prev) => ({ ...prev, [wave.waveId]: true }));
                        if (!wave.agents.some((agent) => stableSeatId(agent) === targetId)) {
                          setFilter("all");
                        }
                        setRevealedSeatIdsByWave((prev) => {
                          const current = prev[wave.waveId] ?? EMPTY_STRINGS;
                          if (current.includes(targetId)) return prev;
                          return { ...prev, [wave.waveId]: [...current, targetId] };
                        });
                        handleInspect(target);
                      }}
                      className="wave-blocker-jump"
                    >
                      <SeatExceptionGlyph
                        kind={nextBlockerException ?? "blocking_verdict"}
                        size={10}
                      />
                      <span>{nextBlocker.isFirst ? t("First blocker") : t("Next blocker")}</span>
                      <span className="wave-blocker-jump-count">
                        {nextBlocker.isFirst
                          ? String(nextBlocker.total)
                          : `${nextBlocker.index + 1}/${nextBlocker.total}`}
                      </span>
                      <ArrowRight className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>
                ) : null}

                {isExpanded ? (
                  <div className="space-y-0.5 pt-0.5">
                    {visibleAgents.map((agent) => {
                      const seatId = stableSeatId(agent);
                      const childShell =
                        agent.childThreadId !== null
                          ? (childShellsById[agent.childThreadId] ?? null)
                          : null;
                      const agentCwd = agentCwds[agent.key];
                      const hasSeparateWorktree = Boolean(agentCwd && cwd && agentCwd !== cwd);
                      return (
                        <FleetAgentRow
                          key={seatId}
                          threadId={threadId}
                          agent={agent}
                          childShell={childShell}
                          sharedModel={Boolean(commonModel)}
                          hasSeparateWorktree={hasSeparateWorktree}
                          collisions={collisionsByAgentKey.get(agent.key) ?? EMPTY_COLLISIONS}
                          isInspected={matchesInspectedTarget(agent, inspectedTarget)}
                          isPinned={pinnedSet.has(agent.key)}
                          resolvedRunId={resolveSubagentRunId(agent, projectedRunId, shellThread)}
                          confirmForceStopThreadId={
                            confirmForceStopActive && confirmForceStop?.agentKey === agent.key
                              ? confirmForceStop.childThreadId
                              : null
                          }
                          waveMaxTokens={waveMaxTokens}
                          nowMs={nowMs}
                          onInspect={handleInspect}
                          onFocusSeat={setFocusedSeatId}
                          onOpenFullThread={handleOpenFullThread}
                          onReview={handleReview}
                          onTogglePin={handleTogglePin}
                          onArmForceStop={handleArmForceStop}
                          onClearForceStop={handleClearForceStop}
                          onRegisterStopButton={handleRegisterStopButton}
                        />
                      );
                    })}
                    {wave.agents.length > FLEET_WAVE_ROW_WINDOW ? (
                      <button
                        type="button"
                        data-fleet-focus={`rows:${wave.waveId}`}
                        aria-expanded={showsEveryRow}
                        onClick={() =>
                          setUnwindowedWaveIds((current) => ({
                            ...current,
                            [wave.waveId]: !showsEveryRow,
                          }))
                        }
                        className="w-full cursor-pointer rounded-[var(--radius-control)] px-2 py-1 text-left text-2xs font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                      >
                        {showsEveryRow
                          ? t("Show fewer")
                          : t("Show {count} more", { count: hiddenRowCount })}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </section>
            );
          })
        )}
      </div>

      {subagentsCache?.nextCursor ? (
        <div className="shrink-0 border-t border-[var(--hairline-subtle)] p-2">
          <button
            type="button"
            disabled={subagentsCache.loading}
            onClick={() => void loadThreadSubagents(threadId).catch(() => undefined)}
            className="w-full cursor-pointer rounded-[var(--radius-card)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
          >
            {subagentsCache.loading ? t("Loading older waves...") : t("Load older waves")}
          </button>
        </div>
      ) : null}
    </aside>
  );
}

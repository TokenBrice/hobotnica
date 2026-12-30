import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  Check,
  Clock3,
  CircleStop,
  CircleX,
  ChevronDown,
  ChevronRight,
  Columns2,
  Crosshair,
  Save,
  Wrench,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useFleetChildShells } from "../state/useFleetChildShells.ts";
import { registerWaveScale } from "../state/elapsedTimer.ts";
import { triggerHudImpulse } from "../state/hudImpulse.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import "../styles/wave.css";

import { useT } from "../i18n/index.ts";
import { translateTurnItemStatus } from "./commandRowShared.tsx";
import { formatCompactTokens } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { FleetAgentEntry, FleetWaveGroup } from "../state/fleetReducer.ts";
import { deriveWaveDisplayLabel, formatWaveLabel } from "../state/fleetWaveLabel.ts";
import { resolveProviderIdentityKey } from "../state/providerOptions.ts";
import { reviewFleetAgent } from "../state/attentionInbox.ts";
import { formatCompactModelEffort } from "../state/subagentDetails.ts";
import {
  deriveAgentPortraitMood,
  describeAgentStatus,
  formatRunLedger,
  summarizeFleet,
  sumWaveTokens,
  type AgentStatusDescription,
  resolveAgentCwd,
  resolveWaveCompletedAtMs,
} from "../state/subagentFormat.ts";
import { rosterTargetForWave } from "../state/teamRosters.ts";
import { AgentPortrait } from "./AgentPortrait.tsx";
import {
  AgentRow,
  AgentRowPortrait,
  AgentStampTag,
  resolveAgentCompletedAtMs,
  resolveAgentStamp,
  useSeatFlatline,
} from "./AgentRow.tsx";
import { resolveDynamicToolDisplayLabel } from "./dynamicToolDisplay.ts";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { PausedTaskContinue } from "./PausedTaskContinue.tsx";

export interface DelegationWaveCardProps {
  readonly threadId: string;
  readonly wave: FleetWaveGroup;
  readonly fleetVisible: boolean;
  readonly foldedDelegationTools?:
    | ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem>
    | undefined;
}

const EMPTY_FOLDED_TOOLS: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem> = [];
const MAX_VISIBLE_AVATARS = 6;
const MAX_EXPANDED_WAVE_CHILDREN = 4;

function formatToolPayload(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function resolveFoldedToolLabel(item: WireOrchestrationV2DynamicToolTurnItem): string {
  return resolveDynamicToolDisplayLabel(item, { includeInputDetail: true });
}

function moveWaveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    !(event.target instanceof HTMLButtonElement) ||
    !event.target.hasAttribute("data-wave-inspect")
  )
    return;
  const direction =
    event.key === "j" || event.key === "ArrowDown"
      ? 1
      : event.key === "k" || event.key === "ArrowUp"
        ? -1
        : 0;
  if (!direction) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-wave-inspect]")];
  const next = rows[rows.indexOf(event.target) + direction];
  if (!next) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

function waveChildPriority(status: AgentStatusDescription): number {
  if (status.needsOperatorAttention) return 0;
  if (status.kind === "failed") return 1;
  if (status.kind === "queued") return 3;
  if (status.isActive) return 2;
  return 4;
}

const FoldedDelegationToolRow = memo(function FoldedDelegationToolRow({
  threadId,
  item,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2DynamicToolTurnItem;
}) {
  const t = useT("fleet");
  const getTurnItem = useCockpitStore((state) => state.getTurnItem);
  const [expanded, setExpanded] = useState(false);
  const timelineT = useT("timeline");
  const [hydratedItem, setHydratedItem] = useState<WireOrchestrationV2DynamicToolTurnItem | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const hydrationTokenRef = useRef(0);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- invalidates in-flight tool hydration requests on unmount
  useEffect(
    () => () => {
      hydrationTokenRef.current += 1;
    },
    [],
  );

  const effectiveItem = hydratedItem ?? item;
  const needsHydration =
    hydratedItem === null &&
    (item.outputOmitted === true || (item.output === undefined && item.status === "completed"));
  const targetThreadId = item.threadId || threadId;

  const handleToggle = () => {
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    if (!nextExpanded || !needsHydration || loading) return;
    const token = ++hydrationTokenRef.current;
    setLoading(true);
    setLoadError(null);
    void getTurnItem(targetThreadId, item.id)
      .then((res) => {
        if (hydrationTokenRef.current !== token) return;
        if (res.item?.type === "dynamic_tool") {
          setHydratedItem(res.item);
        }
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (hydrationTokenRef.current !== token) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });
  };

  const formattedInput = expanded ? formatToolPayload(effectiveItem.input) : null;
  const formattedOutput = expanded ? formatToolPayload(effectiveItem.output) : null;
  const failed = effectiveItem.status === "failed";

  return (
    <div data-folded-tool-id={item.id}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={handleToggle}
        className={`flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-[var(--surface-hover)] ${
          failed
            ? "text-[var(--status-failed)]"
            : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
        }`}
      >
        <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1 truncate">{resolveFoldedToolLabel(effectiveItem)}</span>
        {failed ? (
          <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--status-failed-surface)] px-1.5 py-0.5 font-mono text-2xs text-[var(--status-failed)]">
            {translateTurnItemStatus(effectiveItem.status, timelineT)}
          </span>
        ) : null}
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 opacity-60" />
        )}
      </button>

      {expanded ? (
        <div className="mt-1 space-y-2 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] p-2.5 text-xs">
          {loading ? (
            <p className="font-mono text-2xs text-[var(--ink-muted)]">
              {t("Loading tool details...")}
            </p>
          ) : null}
          {loadError ? (
            <p role="alert" className="text-2xs text-[var(--status-failed)]">
              {loadError}
            </p>
          ) : null}
          {formattedInput ? (
            <div>
              <p className="mb-1 text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                {t("Input")}
              </p>
              <pre className="max-h-48 overflow-auto rounded-md bg-[var(--surface-panel)] p-2 font-mono text-2xs text-[var(--ink-secondary)]">
                {formattedInput}
              </pre>
            </div>
          ) : null}
          {formattedOutput ? (
            <div>
              <p className="mb-1 text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                {t("Output")}
              </p>
              <pre className="max-h-56 overflow-auto rounded-md bg-[var(--surface-panel)] p-2 font-mono text-2xs text-[var(--ink-secondary)]">
                {formattedOutput}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const FoldedDelegationToolsDrawer = memo(function FoldedDelegationToolsDrawer({
  threadId,
  tools,
}: {
  readonly threadId: string;
  readonly tools: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem>;
}) {
  return (
    <div
      data-wave-tool-details-drawer="true"
      className="mt-1 space-y-0.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]/70 p-1.5"
    >
      {tools.map((tool) => (
        <FoldedDelegationToolRow key={tool.id} threadId={threadId} item={tool} />
      ))}
    </div>
  );
});

const WaveAvatarCluster = memo(function WaveAvatarCluster({
  agents,
  threadsById,
}: {
  readonly agents: ReadonlyArray<FleetAgentEntry>;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
}) {
  const visibleAgents = agents.slice(0, MAX_VISIBLE_AVATARS);
  const overflowCount = agents.length - visibleAgents.length;

  return (
    <span className="flex shrink-0 items-center" aria-hidden="true">
      <span className="flex items-center -space-x-1.5">
        {visibleAgents.map((agent) => {
          const childShell =
            agent.childThreadId !== null ? (threadsById[agent.childThreadId] ?? null) : null;
          const status = describeAgentStatus(agent, childShell);
          return (
            <AgentPortrait
              key={agent.key}
              provider={resolveProviderIdentityKey(agent.providerDriver, agent.providerInstanceId)}
              model={agent.model}
              effort={agent.effort}
              threadId={agent.childThreadId ?? agent.owningThreadId}
              nativeSessionId={agent.nativeSessionId}
              subagentId={agent.subagentId}
              mood={deriveAgentPortraitMood(status, agent.role)}
              size={20}
              fallbackIconSize={11}
              framed={true}
              dimmed={status.isTerminal}
              statusDotColorVar={status.dotColorVar}
              statusActive={status.isActive && !status.needsOperatorAttention}
              statusRingClass="ring-[var(--surface-canvas)]"
            />
          );
        })}
      </span>
      {overflowCount > 0 ? (
        <span
          data-wave-avatar-overflow="true"
          className="tabular-nums ml-1 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-2xs text-[var(--ink-muted)]"
        >
          +{overflowCount}
        </span>
      ) : null}
    </span>
  );
});

const SubagentChildRow = memo(function SubagentChildRow({
  agent,
  threadsById,
  parentCwd,
  isInspected,
  waveStart,
  onInspect,
  onReview,
}: {
  readonly agent: FleetAgentEntry;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly parentCwd: string | null;
  readonly isInspected: boolean;
  readonly waveStart: number;
  readonly onInspect: (agent: FleetAgentEntry) => void;
  readonly onReview: (agent: FleetAgentEntry) => void;
}) {
  const t = useT("fleet");
  const childShell = agent.childThreadId ? (threadsById[agent.childThreadId] ?? null) : null;
  const status = describeAgentStatus(agent, childShell);
  const modelEffort = formatCompactModelEffort(agent.model, agent.effort, true);
  const cwd = useCockpitStore((state) =>
    resolveAgentCwd(agent, state.subagentTelemetryByKey, state.shell.threadsById),
  );
  const end = resolveAgentCompletedAtMs(agent, status);
  const wait = status.needsOperatorAttention
    ? agent.operatorPendingActions[0]?.awaitingSinceMs
    : undefined;
  const spanEnd = end ?? wait;
  const detail = status.detail !== status.label ? status.detail : null;
  const needsReview = !agent.pause && status.needsOperatorAttention;
  const pendingBackgroundTasks =
    agent.pendingBackgroundTasks ?? childShell?.pendingBackgroundTasks?.length ?? 0;
  const blockedOnThreadWait =
    agent.blockedOnThreadWait === true || childShell?.blockedOnThreadWait === true;
  const activeSubagentCount = agent.activeSubagentCount ?? childShell?.activeSubagentCount ?? 0;
  const quietTimer =
    status.isActive &&
    !status.needsOperatorAttention &&
    status.kind !== "asked_parent" &&
    status.kind !== "waiting_children" &&
    status.kind !== "queued" &&
    pendingBackgroundTasks === 0;
  const offset = (ms: number) =>
    `min(100%, calc(100% * ${Math.max(0, ms - waveStart)} / var(--wave-duration)))`;
  const flatlined = useSeatFlatline(
    {
      awaitingAdmission: agent.awaitingAdmission,
      lastTurnActivityAtMs: agent.lastTurnActivityAtMs,
      phase: agent.phase,
      activeToolName: agent.activeToolName,
      pendingBackgroundTasks,
      blockedOnThreadWait,
      activeSubagentCount,
    },
    quietTimer,
  );
  const stamp = resolveAgentStamp(status, flatlined);
  const [peekExpanded, setPeekExpanded] = useState(false);

  const liveActivity =
    status.isActive && !status.needsOperatorAttention
      ? (agent.currentActivityLabel ??
        agent.activeToolName ??
        (detail && detail !== status.label ? detail : null))
      : null;
  const terminalPeek =
    !status.isActive && !status.needsOperatorAttention && status.kind === "done"
      ? agent.resultPreview?.trim() || agent.fullResult?.trim() || null
      : null;

  const showDetail =
    detail &&
    (isInspected ||
      status.needsOperatorAttention ||
      status.kind === "failed" ||
      status.kind === "stopped");
  const showLiveActivity = !showDetail && liveActivity !== null;
  const showTerminalPeek = !showDetail && !showLiveActivity && terminalPeek !== null;
  const peekBody = agent.fullResult?.trim() || terminalPeek;
  const canExpandPeek =
    showTerminalPeek && peekBody !== null && (peekBody.length > 120 || peekBody.includes("\n"));

  return (
    <AgentRow
      variant="wave"
      agent={agent}
      isInspected={isInspected}
      rowAttributes={{ "data-wave-child-key": agent.key }}
      status={status}
      flatlined={flatlined}
      laserStart={waveStart > 0 && agent.startedAtMs > 0 ? offset(agent.startedAtMs) : undefined}
    >
      <button
        type="button"
        data-wave-inspect=""
        aria-pressed={isInspected}
        onClick={() => onInspect(agent)}
        title={[agent.title, modelEffort, status.label, detail].filter(Boolean).join(" · ")}
        className="wave-assignment w-full cursor-pointer rounded-md text-left"
      >
        <span className="flex min-w-0 items-center gap-2">
          <AgentRowPortrait variant="wave" agent={agent} status={status} />
          <span className="min-w-0 truncate text-ui font-medium text-[var(--ink-primary)]">
            {agent.title}
          </span>
          {agent.origin === "provider_native" ? (
            <span className="wave-meta">{t("Native")}</span>
          ) : null}
          {cwd && parentCwd && cwd !== parentCwd ? (
            <span className="wave-meta" title={cwd}>
              WT
            </span>
          ) : null}
        </span>
        <span className="wave-lane" aria-hidden="true" style={{ color: status.dotColorVar }}>
          {waveStart > 0 && agent.startedAtMs > 0 ? (
            <>
              <span
                className="wave-span"
                style={{
                  left: offset(agent.startedAtMs),
                  right: spanEnd === undefined ? 0 : `calc(100% - ${offset(spanEnd)})`,
                }}
              />
              {end === null && wait !== undefined ? (
                <span
                  className="wave-wait"
                  style={{ left: offset(Math.max(agent.startedAtMs, wait)) }}
                />
              ) : null}
            </>
          ) : null}
        </span>
        <span className="wave-state flex min-w-0 items-center" title={status.label}>
          <AgentStampTag stamp={stamp}>
            {agent.pause ? <span data-wave-paused-badge="">{status.label}</span> : undefined}
          </AgentStampTag>
        </span>
        <ElapsedTimer
          startedAtMs={agent.startedAtMs}
          completedAtMs={end}
          format="detailed"
          className="text-right font-mono text-[var(--ink-secondary)]"
        />
      </button>
      {showDetail ||
      showLiveActivity ||
      showTerminalPeek ||
      needsReview ||
      agent.pause ||
      isInspected ||
      quietTimer ? (
        <div className="wave-row-detail flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-8 text-[var(--ink-muted)]">
          {showDetail ? (
            <span className="min-w-0 flex-1 truncate" title={detail}>
              {detail}
            </span>
          ) : showLiveActivity ? (
            <span
              data-wave-live-activity=""
              className="min-w-0 flex-1 truncate font-mono text-2xs text-[var(--ink-secondary)]"
              title={liveActivity}
            >
              ↳ {liveActivity}
              {agent.toolCount > 0
                ? ` · ${t(agent.toolCount === 1 ? "{count} tool" : "{count} tools", {
                    count: agent.toolCount,
                  })}`
                : ""}
            </span>
          ) : showTerminalPeek ? (
            <div className="flex min-w-0 flex-1 items-start gap-1.5">
              <span
                data-wave-verdict-peek=""
                className={
                  peekExpanded
                    ? "wave-peek-box min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-2xs text-[var(--ink-secondary)]"
                    : "min-w-0 flex-1 truncate font-mono text-2xs text-[var(--ink-muted)]"
                }
                title={peekExpanded ? undefined : terminalPeek}
              >
                {peekExpanded ? peekBody : terminalPeek}
              </span>
              {canExpandPeek ? (
                <button
                  type="button"
                  aria-expanded={peekExpanded}
                  aria-label={peekExpanded ? t("Collapse seat summary") : t("Peek seat summary")}
                  onClick={() => setPeekExpanded((prev) => !prev)}
                  className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-chip)] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                >
                  {peekExpanded ? (
                    <ChevronDown className="size-3" />
                  ) : (
                    <ChevronRight className="size-3" />
                  )}
                </button>
              ) : null}
            </div>
          ) : null}
          {quietTimer ? (
            <ElapsedTimer
              startedAtMs={agent.updatedAtMs}
              completedAtMs={null}
              format="quiet"
              className="shrink-0 font-mono"
            />
          ) : null}
          {isInspected && modelEffort ? (
            <span className="min-w-0 truncate font-mono">{modelEffort}</span>
          ) : null}
          {agent.pause ? (
            <PausedTaskContinue
              parentThreadId={agent.owningThreadId}
              taskId={agent.subagentId}
              pause={agent.pause}
            />
          ) : needsReview ? (
            <button
              type="button"
              onClick={() => onReview(agent)}
              aria-label={t("Review {title}", { title: agent.title })}
              className="wave-review ml-auto"
            >
              {t("Review")} <ChevronRight className="size-3" />
            </button>
          ) : null}
        </div>
      ) : null}
    </AgentRow>
  );
});

export const DelegationWaveCard = memo(function DelegationWaveCard({
  threadId,
  wave,
  fleetVisible,
  foldedDelegationTools,
}: DelegationWaveCardProps) {
  const t = useT("fleet");
  const highlightWave = useCockpitStore((state) => state.highlightWave);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const setWaveExpandedOverride = useCockpitStore((state) => state.setWaveExpandedOverride);
  const inspectedKey = useCockpitStore((state) => {
    const key = state.inspectedChild.target?.key;
    return key && wave.agents.some((a) => a.key === key) ? key : null;
  });
  const expandedOverride = useCockpitStore((state) => state.waveExpandedOverrideByKey[wave.waveId]);
  const threadsById = useFleetChildShells(wave.agents);
  const parentCwd = useCockpitStore((state) => {
    const parent =
      (rootSession(state, threadId).threadId === threadId
        ? rootSession(state, threadId).projection?.thread
        : null) ?? state.shell.threadsById[threadId];
    return (
      parent?.worktreePath ??
      (parent && state.shell.projectsById[parent.projectId]?.workspaceRoot) ??
      null
    );
  });
  const openSaveRosterDialog = useCockpitStore((state) => state.openSaveRosterDialog);
  const [toolsDrawerOpen, setToolsDrawerOpen] = useState(false);
  const [showAllByWaveId, setShowAllByWaveId] = useState<Readonly<Record<string, boolean>>>({});
  const showAllChildren = showAllByWaveId[wave.waveId] === true;

  const foldedTools = foldedDelegationTools ?? EMPTY_FOLDED_TOOLS;
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const waveSummary = useMemo(
    () => summarizeFleet(wave.agents, threadsById),
    [threadsById, wave.agents],
  );
  const displayLabel = useMemo(
    () => deriveWaveDisplayLabel(wave, foldedTools, t),
    [foldedTools, wave, t],
  );
  const waveLabel = formatWaveLabel(wave);
  const showTopicLabel = displayLabel !== waveLabel;

  const hasActive = waveSummary.running > 0 || waveSummary.queued > 0;
  const hasAttention = waveSummary.needsYou > 0;
  const defaultExpanded = !fleetVisible && (hasActive || hasAttention || waveSummary.failed > 0);
  const isExpanded =
    expandedOverride ??
    (defaultExpanded || focusedKey !== null || inspectedKey !== null || showAllChildren);

  const waveCompletedAtMs = resolveWaveCompletedAtMs(wave, hasActive || hasAttention);
  const isWaveLive = hasActive || hasAttention;

  const firstAttentionAgent = useMemo(
    () =>
      wave.agents.find((agent) => {
        const childShell =
          agent.childThreadId !== null ? (threadsById[agent.childThreadId] ?? null) : null;
        return describeAgentStatus(agent, childShell).needsOperatorAttention;
      }) ?? null,
    [threadsById, wave.agents],
  );

  const { visibleAgents, hiddenCount, canToggleShowMore } = useMemo(() => {
    const prioritized = wave.agents
      .map((agent, index) => {
        const childShell =
          agent.childThreadId !== null ? (threadsById[agent.childThreadId] ?? null) : null;
        return {
          agent,
          index,
          priority: waveChildPriority(describeAgentStatus(agent, childShell)),
        };
      })
      .toSorted((left, right) => left.priority - right.priority || left.index - right.index)
      .map((entry) => entry.agent);

    const visibleAgents = showAllChildren
      ? prioritized
      : prioritized.filter(
          (agent, index) =>
            index < MAX_EXPANDED_WAVE_CHILDREN ||
            agent.key === inspectedKey ||
            agent.key === focusedKey,
        );
    const hiddenCount = prioritized.length - visibleAgents.length;
    return { visibleAgents, hiddenCount, canToggleShowMore: showAllChildren || hiddenCount > 0 };
  }, [focusedKey, inspectedKey, showAllChildren, threadsById, wave.agents]);

  const handleInspect = useCallback((agent: FleetAgentEntry) => {
    useCockpitStore.getState().inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
  }, []);

  const handleReview = useCallback((agent: FleetAgentEntry) => {
    reviewFleetAgent(useCockpitStore.getState(), agent);
  }, []);

  const handleCompareWave = () => {
    openCompareWithKeys(
      threadId,
      wave.agents.map((agent) => agent.key),
    );
  };

  const ledgerText = useCockpitStore((state) =>
    formatRunLedger(
      rootSession(state, threadId).threadId === threadId
        ? rootSession(state, threadId).projection?.waveRunLedgers?.[wave.waveId]
        : undefined,
    ),
  );
  const bindTimeScale = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) return registerWaveScale(element, wave.startedAtMs, waveCompletedAtMs);
      return undefined;
    },
    [wave.startedAtMs, waveCompletedAtMs],
  );
  const counts = [
    [
      waveSummary.needsYou,
      "needs you",
      "var(--status-needs-you)",
      AlertTriangle,
      t("{count} needs you", { count: waveSummary.needsYou }),
    ],
    [
      waveSummary.failed,
      "failed",
      "var(--status-failed)",
      CircleX,
      t("{count} failed", { count: waveSummary.failed }),
    ],
    [
      waveSummary.running,
      "running",
      "var(--status-working)",
      Clock3,
      t("{count} running", { count: waveSummary.running }),
    ],
    [
      waveSummary.queued,
      "queued",
      "var(--ink-muted)",
      Clock3,
      t("{count} queued", { count: waveSummary.queued }),
    ],
    [
      waveSummary.stopped,
      "stopped",
      "var(--ink-muted)",
      CircleStop,
      t("{count} stopped", { count: waveSummary.stopped }),
    ],
    [
      waveSummary.done,
      "done",
      "var(--status-success)",
      Check,
      t("{count} done", { count: waveSummary.done }),
    ],
  ] as const;
  const Disclosure = isExpanded ? ChevronDown : ChevronRight;
  const framed = isWaveLive || wave.rosterName !== undefined;
  const waveTokens = useMemo(() => sumWaveTokens(wave.agents), [wave.agents]);
  const hasSecondaryBar = fleetVisible || foldedTools.length > 0 || ledgerText !== null;

  const waveCardRef = useRef<HTMLDivElement | null>(null);
  const prevWavePulseRef = useRef<string | null>(null);
  const wavePulseKey = `${waveSummary.running}:${waveSummary.queued}:${waveSummary.done}:${waveSummary.failed}:${waveSummary.needsYou}`;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fires finite Overdrive WAAPI impulse on delegation wave seat state transitions
  useEffect(() => {
    const prev = prevWavePulseRef.current;
    prevWavePulseRef.current = wavePulseKey;
    if (prev === null || prev === wavePulseKey) return;
    const tone =
      waveSummary.failed > 0
        ? "fault"
        : waveSummary.needsYou > 0
          ? "warn"
          : hasActive
            ? "cyan"
            : "success";
    triggerHudImpulse(waveCardRef.current, tone, "flash");
  }, [hasActive, wavePulseKey, waveSummary.failed, waveSummary.needsYou]);

  return (
    <div
      ref={waveCardRef}
      data-wave-card-mode={fleetVisible ? "anchor" : "grid"}
      data-wave-expanded={isExpanded ? "true" : "false"}
      data-delegation-wave-id={wave.waveId}
      data-wave-framed={framed ? "true" : undefined}
      className={`wave-card hud-wave-frame min-w-0 text-xs${framed ? " hud-rim-dual" : ""}`}
    >
      <div className="hud-wave-head" data-wave-hud-head="">
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => setWaveExpandedOverride(wave.waveId, !isExpanded)}
          className="hud-wave-toggle flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          title={displayLabel}
        >
          <Disclosure className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
          <span className="hud-wave-head-title">{waveLabel}</span>
          {showTopicLabel ? (
            <>
              <span aria-hidden="true" className="hud-wave-slash">
                /
              </span>
              <span className="min-w-0 truncate text-xs font-semibold tracking-normal normal-case text-[var(--ink-primary)]">
                {displayLabel}
              </span>
            </>
          ) : null}
          {!isExpanded ? (
            <span className="wave-faces">
              <WaveAvatarCluster agents={wave.agents} threadsById={threadsById} />
            </span>
          ) : null}
        </button>

        <div className="hud-wave-meta-band">
          <div className="hud-wave-counts flex shrink-0 items-center gap-2 tabular-nums">
            {counts.map(([count, label, color, Icon, text]) =>
              count > 0 ? (
                <span
                  key={label}
                  style={{ color }}
                  className="inline-flex items-center gap-1 whitespace-nowrap"
                >
                  <Icon className="size-3" aria-hidden="true" />
                  {text}
                </span>
              ) : null,
            )}
          </div>

          {waveTokens > 0 ? (
            <span className="hud-readout shrink-0" data-wave-token-total={waveTokens}>
              {t("{tokens} tok", { tokens: formatCompactTokens(waveTokens) })}
            </span>
          ) : null}

          <ElapsedTimer
            startedAtMs={wave.startedAtMs}
            completedAtMs={waveCompletedAtMs}
            format="detailed"
            className="hud-wave-elapsed shrink-0 font-mono text-[var(--ink-muted)]"
          />
        </div>

        {firstAttentionAgent && !isExpanded ? (
          <button
            type="button"
            className="wave-review"
            onClick={() => handleReview(firstAttentionAgent)}
          >
            <AlertTriangle className="size-3" /> {t("Review")}
          </button>
        ) : null}

        {wave.agents.length >= 2 ? (
          <button
            type="button"
            aria-label={t("Compare")}
            title={t("Compare wave reports")}
            onClick={handleCompareWave}
            className="wave-action wave-compare-blade"
          >
            <Columns2 className="size-3.5" />
            <span>{t("Compare")}</span>
          </button>
        ) : null}
      </div>

      {hasSecondaryBar ? (
        <div className="hud-wave-sub flex flex-wrap items-center gap-2 px-2.5 py-1">
          {ledgerText !== null ? (
            <div
              data-wave-run-ledger="true"
              className="min-w-0 flex-1 truncate font-mono text-2xs text-[var(--ink-muted)] tabular-nums"
              title={ledgerText}
            >
              {ledgerText}
            </div>
          ) : null}
          <div className="ml-auto flex items-center gap-1 empty:hidden">
            {fleetVisible ? (
              <button
                type="button"
                onClick={() => highlightWave(wave.waveId)}
                aria-label={t("Focus {wave} in Fleet", { wave: waveLabel })}
                title={t("Focus in Fleet")}
                className="wave-action"
              >
                <Crosshair className="size-3.5" />
                <span>{t("Focus in Fleet")}</span>
              </button>
            ) : null}
            {foldedTools.length > 0 ? (
              <button
                type="button"
                aria-expanded={toolsDrawerOpen}
                onClick={() => setToolsDrawerOpen((prev) => !prev)}
                aria-label={t("Tool details ({count})", { count: foldedTools.length })}
                title={t("Tool details ({count})", { count: foldedTools.length })}
                className="wave-action"
              >
                <Wrench className="size-3" />
                <span>{t("Tool details ({count})", { count: foldedTools.length })}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {isWaveLive ? (
        <div
          data-wave-progress-hairline="true"
          aria-hidden="true"
          className="hud-wave-hairline flex h-0.5 gap-px opacity-80"
        >
          {counts.map(([count, label, color]) =>
            count > 0 ? <span key={label} style={{ backgroundColor: color, flex: count }} /> : null,
          )}
        </div>
      ) : null}

      {isExpanded ? (
        <div
          ref={bindTimeScale}
          className="wave-list"
          onKeyDown={moveWaveFocus}
          onFocus={(event) =>
            setFocusedKey(
              event.target.closest<HTMLElement>("[data-wave-child-key]")?.dataset.waveChildKey ??
                null,
            )
          }
          onBlur={(event) => {
            if (
              !(event.relatedTarget instanceof Node) ||
              !event.currentTarget.contains(event.relatedTarget)
            )
              setFocusedKey(null);
          }}
        >
          {visibleAgents.map((agent) => (
            <SubagentChildRow
              key={agent.key}
              agent={agent}
              threadsById={threadsById}
              parentCwd={parentCwd}
              waveStart={wave.startedAtMs}
              isInspected={inspectedKey === agent.key}
              onInspect={handleInspect}
              onReview={handleReview}
            />
          ))}
          <div className="flex items-center justify-between gap-2 px-1 py-0.5">
            {canToggleShowMore ? (
              <button
                type="button"
                data-wave-show-more="true"
                aria-expanded={showAllChildren}
                onClick={() =>
                  setShowAllByWaveId((prev) => ({
                    ...prev,
                    [wave.waveId]: !showAllChildren,
                  }))
                }
                className="flex cursor-pointer items-center justify-center rounded-md px-2 py-1.5 font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                {showAllChildren ? t("Show fewer") : t("Show {count} more", { count: hiddenCount })}
              </button>
            ) : null}
            {wave.agents.length > 0 ? (
              <button
                type="button"
                onClick={() => openSaveRosterDialog(rosterTargetForWave(threadId, wave))}
                className="ml-auto flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1.5 font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <Save className="h-3 w-3" />
                {t("Save as roster")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {toolsDrawerOpen && foldedTools.length > 0 ? (
        <FoldedDelegationToolsDrawer threadId={threadId} tools={foldedTools} />
      ) : null}
    </div>
  );
});

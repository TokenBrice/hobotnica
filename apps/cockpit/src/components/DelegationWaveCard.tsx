import { rootSession } from "../state/chatWorkspace.ts";
import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2ThreadShell,
  WireTeamRoster,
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
import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { registerWaveScale } from "../state/elapsedTimer.ts";
import "../styles/cyber-hud.css";
import "../styles/hud-workspace.css";
import "../styles/wave.css";

import { useT } from "../i18n/index.ts";
import { formatCompactTokens } from "../state/cockpitHelpers.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import type { FleetAgentEntry, FleetWaveGroup } from "../state/fleetReducer.ts";
import { deriveWaveDisplayLabel, formatWaveLabel } from "../state/fleetWaveLabel.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { resolveProviderIdentityKey } from "../state/providerOptions.ts";
import { reviewFleetAgent } from "../state/attentionInbox.ts";
import { formatCompactModelEffort } from "../state/subagentDetails.ts";
import {
  deriveAgentPortraitMood,
  describeAgentStatus,
  formatRunLedger,
  summarizeFleet,
  type AgentStatusDescription,
  resolveAgentCwd,
  resolveWaveCompletedAtMs,
} from "../state/subagentFormat.ts";
import {
  availableRosterId,
  rosterFromDraft,
  seatsFromAgents,
  slugifyRosterId,
  validateRosterDraft,
  type RosterDraft,
  type RosterSourceAgent,
} from "../state/teamRosters.ts";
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
import { ModalShell } from "./ModalShell.tsx";
import { PausedTaskContinue } from "./PausedTaskContinue.tsx";
import { RosterEditor } from "./RosterEditor.tsx";

export interface DelegationWaveCardProps {
  readonly threadId: string;
  readonly wave: FleetWaveGroup;
  readonly fleetVisible: boolean;
  readonly foldedDelegationTools?:
    | ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem>
    | undefined;
}

const EMPTY_FOLDED_TOOLS: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem> = [];
const EMPTY_ROSTERS: ReadonlyArray<WireTeamRoster> = [];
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

function sumWaveTokens(agents: ReadonlyArray<FleetAgentEntry>): number {
  let total = 0;
  for (const { tokenUsage } of agents) {
    if (tokenUsage === null) continue;
    total +=
      tokenUsage.totalTokens ?? (tokenUsage.inputTokens ?? 0) + (tokenUsage.outputTokens ?? 0);
  }
  return total;
}

function waveChildPriority(status: AgentStatusDescription): number {
  if (status.needsOperatorAttention) return 0;
  if (status.kind === "failed") return 1;
  if (status.isActive) return 2;
  return 3;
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
  const [hydratedItem, setHydratedItem] = useState<WireOrchestrationV2DynamicToolTurnItem | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const effectiveItem = hydratedItem ?? item;
  const needsHydration =
    hydratedItem === null &&
    (item.outputOmitted === true || (item.output === undefined && item.status === "completed"));
  const targetThreadId = item.threadId || threadId;

  const handleToggle = () => {
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    if (!nextExpanded || !needsHydration || loading) return;
    setLoading(true);
    setLoadError(null);
    void getTurnItem(targetThreadId, item.id)
      .then((res) => {
        if (res.item?.type === "dynamic_tool") {
          setHydratedItem(res.item);
        }
        setLoading(false);
      })
      .catch((error: unknown) => {
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });
  };

  const formattedInput = formatToolPayload(effectiveItem.input);
  const formattedOutput = formatToolPayload(effectiveItem.output);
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
            {effectiveItem.status}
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
  const status = describeAgentStatus(
    agent,
    agent.childThreadId ? threadsById[agent.childThreadId] : null,
  );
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
  const quietTimer =
    status.isActive &&
    !status.needsOperatorAttention &&
    status.kind !== "asked_parent" &&
    status.kind !== "waiting_children";
  const offset = (ms: number) =>
    `min(100%, calc(100% * ${Math.max(0, ms - waveStart)} / var(--wave-duration)))`;
  const flatlined = useSeatFlatline(agent.lastTurnActivityAtMs, quietTimer);
  const stamp = resolveAgentStamp(status, flatlined);

  const showDetail =
    detail &&
    (isInspected ||
      status.needsOperatorAttention ||
      status.kind === "failed" ||
      status.kind === "stopped");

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
      {showDetail || needsReview || agent.pause || isInspected || quietTimer ? (
        <div className="wave-row-detail flex min-w-0 items-center gap-2 pl-8 text-[var(--ink-muted)]">
          {showDetail ? (
            <span className="min-w-0 flex-1 truncate" title={detail}>
              {detail}
            </span>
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

function SaveRosterDialog({
  agents,
  defaultName,
  onClose,
}: {
  readonly agents: ReadonlyArray<RosterSourceAgent>;
  readonly defaultName: string;
  readonly onClose: () => void;
}) {
  const t = useT("fleet");
  const providers = useCockpitStore((state) => state.providers);
  const rosters = useCockpitStore((state) => state.settings?.teamRosters ?? EMPTY_ROSTERS);
  const settingsLoaded = useCockpitStore((state) => state.settings !== null);
  const updateSettings = useCockpitStore((state) => state.updateSettings);
  const [draft, setDraft] = useState<RosterDraft>(() => ({
    id: availableRosterId(slugifyRosterId(defaultName), rosters),
    idTouched: false,
    name: defaultName,
    keywordsText: "",
    maxParallelText: "",
    seats: seatsFromAgents(agents, providers),
  }));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  useRestoreFocus(true, nameInputRef);

  const validationError = validateRosterDraft(draft, rosters);

  const handleSave = async () => {
    if (validationError !== null || saving || !settingsLoaded) return;
    setSaving(true);
    setSaveError(null);
    try {
      await updateSettings({ patch: { teamRosters: [...rosters, rosterFromDraft(draft)] } });
      onClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  };

  const body = globalThis.document?.body;
  if (!body) return null;
  return createPortal(
    <ModalShell
      label={t("Save as roster")}
      dialogRef={dialogRef}
      onDismiss={onClose}
      onKeyDown={(event) => handleModalFocusTrap(event, dialogRef.current)}
      focusable
      className="flex h-[min(640px,calc(100vh-48px))] w-[780px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-popover)] px-4 py-3">
        <h2 className="truncate text-sm font-semibold text-[var(--ink-primary)]">
          {t("Save as roster")}
        </h2>
      </header>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4">
        <p className="mb-2.5 text-2xs text-[var(--ink-secondary)]">
          {t(
            "Seats come from this wave's models and efforts. Task prompts and roles are left to the orchestrating agent.",
          )}
        </p>
        <RosterEditor
          draft={draft}
          providers={providers}
          error={saveError ?? validationError}
          nameInputRef={nameInputRef}
          onChange={setDraft}
        />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--hairline-subtle)] px-4 py-3">
        <button
          type="button"
          onClick={onClose}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
        >
          {t("Cancel")}
        </button>
        <button
          type="button"
          disabled={saving || validationError !== null || !settingsLoaded}
          onClick={() => void handleSave()}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {saving ? t("Saving...") : t("Save roster")}
        </button>
      </div>
    </ModalShell>,
    body,
  );
}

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
  const threadsById = useCockpitStore(
    useShallow((state) => {
      const children: Record<string, WireOrchestrationV2ThreadShell> = Object.create(null);
      for (const agent of wave.agents) {
        const id = agent.childThreadId;
        if (id && state.shell.threadsById[id]) children[id] = state.shell.threadsById[id];
      }
      return children;
    }),
  );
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
  const saveRosterOpen = useCockpitStore(
    (state) =>
      state.saveRosterTarget?.threadId === threadId &&
      state.saveRosterTarget.waveId === wave.waveId,
  );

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

  const hasActive = waveSummary.running > 0;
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
  const isCouncil = wave.rosterName !== undefined || wave.totalCount >= 2;
  const framed = isWaveLive || wave.rosterName !== undefined;
  const waveTokens = useMemo(() => sumWaveTokens(wave.agents), [wave.agents]);

  return (
    <div
      data-wave-card-mode={fleetVisible ? "anchor" : "grid"}
      data-wave-expanded={isExpanded ? "true" : "false"}
      data-delegation-wave-id={wave.waveId}
      data-wave-framed={framed ? "true" : undefined}
      className={`wave-card hud-wave-frame min-w-0 text-xs${framed ? " hud-rim-dual" : ""}`}
    >
      <div className="hud-wave-head" data-wave-hud-head="">
        <span className="hud-wave-head-title">
          {isCouncil
            ? wave.totalCount === 1
              ? t("Council wave · {count} seat", { count: wave.totalCount })
              : t("Council wave · {count} seats", { count: wave.totalCount })
            : wave.totalCount === 1
              ? t("Wave · {count} seat", { count: wave.totalCount })
              : t("Wave · {count} seats", { count: wave.totalCount })}
        </span>
        {waveTokens > 0 ? (
          <span className="hud-readout" data-wave-token-total={waveTokens}>
            {t("{tokens} tok", { tokens: formatCompactTokens(waveTokens) })}
          </span>
        ) : null}
      </div>
      <div className="rounded-lg px-2 py-1.5 hover:bg-[var(--surface-hover)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={() => setWaveExpandedOverride(wave.waveId, !isExpanded)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md py-1 text-left"
            title={displayLabel}
          >
            <Disclosure className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
            <span className="min-w-0 truncate text-sm font-semibold text-[var(--ink-primary)]">
              {displayLabel}
            </span>
            {showTopicLabel ? (
              <span className="wave-sequence truncate text-[var(--ink-muted)]">{waveLabel}</span>
            ) : null}
            {!isExpanded ? (
              <span className="wave-faces">
                <WaveAvatarCluster agents={wave.agents} threadsById={threadsById} />
              </span>
            ) : null}
          </button>
          <ElapsedTimer
            startedAtMs={wave.startedAtMs}
            completedAtMs={waveCompletedAtMs}
            format="detailed"
            className="shrink-0 font-mono text-[var(--ink-muted)]"
          />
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
              className="wave-action"
            >
              <Columns2 className="size-3.5" />
              <span>{t("Compare")}</span>
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 tabular-nums">
          <span className="wave-total text-[var(--ink-muted)]">
            {wave.totalCount === 1
              ? t("{count} agent", { count: wave.totalCount })
              : t("{count} agents", { count: wave.totalCount })}
          </span>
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
        {ledgerText !== null ? (
          <div
            data-wave-run-ledger="true"
            className="mt-1 truncate font-mono text-2xs text-[var(--ink-muted)] tabular-nums"
            title={ledgerText}
          >
            {ledgerText}
          </div>
        ) : null}
        {isWaveLive ? (
          <div
            data-wave-progress-hairline="true"
            aria-hidden="true"
            className="hud-wave-hairline mt-2 flex h-0.5 gap-px opacity-70"
          >
            {counts.map(([count, label, color]) =>
              count > 0 ? (
                <span key={label} style={{ backgroundColor: color, flex: count }} />
              ) : null,
            )}
          </div>
        ) : null}
      </div>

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
                onClick={() => openSaveRosterDialog({ threadId, waveId: wave.waveId })}
                className="ml-auto flex cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1.5 font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                <Save className="h-3 w-3" />
                {t("Save as roster")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {saveRosterOpen ? (
        <SaveRosterDialog
          agents={wave.agents.map((agent) => ({
            providerInstanceId: agent.providerInstanceId,
            model: agent.model,
            effort: agent.effort,
          }))}
          defaultName={wave.agents.find((agent) => agent.rosterName)?.rosterName ?? ""}
          onClose={() => openSaveRosterDialog(null)}
        />
      ) : null}

      {toolsDrawerOpen && foldedTools.length > 0 ? (
        <FoldedDelegationToolsDrawer threadId={threadId} tools={foldedTools} />
      ) : null}
    </div>
  );
});

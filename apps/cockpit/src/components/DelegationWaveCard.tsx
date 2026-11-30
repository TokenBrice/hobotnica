import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Columns2,
  Crosshair,
  Save,
  Square,
  Wrench,
} from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useCockpitStore } from "../state/cockpitStore.ts";
import type { FleetAgentEntry, FleetWaveGroup } from "../state/fleetReducer.ts";
import { deriveWaveDisplayLabel } from "../state/fleetWaveLabel.ts";
import { handleModalFocusTrap, useRestoreFocus } from "../state/modalFocusTrap.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { selectChildPendingOperatorActionsForRoot } from "../state/shellReducer.ts";
import {
  formatCompactModelEffort,
  resolveFirstOperatorPendingRequestId,
} from "../state/subagentDetails.ts";
import {
  deriveAgentPortraitMood,
  describeAgentStatus,
  formatRunLedger,
  summarizeFleet,
  type AgentStatusDescription,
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
import { selectPendingOperatorActions } from "../state/threadSync.ts";
import { AgentPortrait } from "./AgentPortrait.tsx";
import { resolveDynamicToolDisplayLabel } from "./CommandRow.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { PausedTaskContinue } from "./PausedTaskContinue.tsx";
import { PlanStepIcon } from "./PlanStepIcon.tsx";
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

function resolveWaveCompletedAtMs(
  wave: FleetWaveGroup,
  hasActive: boolean,
  hasAttention: boolean,
): number | null {
  if (hasActive || hasAttention || wave.agents.length === 0) {
    return null;
  }
  let maxCompletedAt: number | null = null;
  for (const agent of wave.agents) {
    const candidate = agent.completedAtMs ?? (agent.updatedAtMs > 0 ? agent.updatedAtMs : null);
    if (candidate !== null && (maxCompletedAt === null || candidate > maxCompletedAt)) {
      maxCompletedAt = candidate;
    }
  }
  return maxCompletedAt ?? (wave.startedAtMs > 0 ? wave.startedAtMs : null);
}

function resolveAgentCwd(
  agent: FleetAgentEntry,
  telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>,
  threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): string | null {
  const telemetryCwd =
    telemetryByKey[agent.key]?.cwd ??
    (agent.childThreadId !== null ? telemetryByKey[agent.childThreadId]?.cwd : null) ??
    telemetryByKey[agent.subagentId]?.cwd ??
    null;
  if (telemetryCwd && telemetryCwd.trim().length > 0) return telemetryCwd.trim();
  if (agent.childThreadId !== null) {
    const childWorktree = threadsById[agent.childThreadId]?.worktreePath;
    if (childWorktree && childWorktree.trim().length > 0) return childWorktree.trim();
  }
  return null;
}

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

function waveChildPriority(status: AgentStatusDescription): number {
  if (status.needsOperatorAttention) return 0;
  if (status.isActive) return 1;
  if (status.kind === "failed") return 2;
  return 3;
}

const FoldedDelegationToolRow = memo(function FoldedDelegationToolRow({
  threadId,
  item,
}: {
  readonly threadId: string;
  readonly item: WireOrchestrationV2DynamicToolTurnItem;
}) {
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
            <p className="font-mono text-2xs text-[var(--ink-muted)]">Loading tool details...</p>
          ) : null}
          {loadError ? (
            <p role="alert" className="text-2xs text-[var(--status-failed)]">
              {loadError}
            </p>
          ) : null}
          {formattedInput ? (
            <div>
              <p className="mb-1 text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                Input
              </p>
              <pre className="max-h-48 overflow-auto rounded-md bg-[var(--surface-panel)] p-2 font-mono text-2xs text-[var(--ink-secondary)]">
                {formattedInput}
              </pre>
            </div>
          ) : null}
          {formattedOutput ? (
            <div>
              <p className="mb-1 text-2xs font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                Output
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
              provider={agent.providerDriver || agent.providerInstanceId}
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
  childShell,
  threadsById,
  hasSeparateWorktree,
  isInspected,
  onInspect,
  onReview,
}: {
  readonly agent: FleetAgentEntry;
  readonly childShell: WireOrchestrationV2ThreadShell | null;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly hasSeparateWorktree: boolean;
  readonly isInspected: boolean;
  readonly onInspect: (agent: FleetAgentEntry) => void;
  readonly onReview: (agent: FleetAgentEntry, requestId: string | null) => void;
}) {
  const [stepsExpanded, setStepsExpanded] = useState(false);

  const provider = agent.providerDriver || agent.providerInstanceId;
  const providerMeta = resolveProviderVisualMeta(provider);
  const status = describeAgentStatus(agent, childShell);
  const modelEffort = formatCompactModelEffort(agent.model, agent.effort, true);
  const pendingRequestId = resolveFirstOperatorPendingRequestId(agent, threadsById);
  const planProgress = agent.planProgress;
  const planSteps = planProgress?.steps ?? [];
  const planPercent =
    planProgress && planProgress.total > 0
      ? Math.min(100, Math.max(0, Math.round((planProgress.completed / planProgress.total) * 100)))
      : 0;
  const effectiveCompletedAtMs =
    agent.completedAtMs ??
    ((status.isTerminal || agent.isPaused) && agent.updatedAtMs > 0 ? agent.updatedAtMs : null);
  const statusDetail = status.detail ?? status.label;

  const detailToneClass =
    status.tone === "needs_you"
      ? "text-[var(--status-needs-you)]"
      : status.tone === "input"
        ? "text-[var(--status-input)]"
        : status.tone === "failed"
          ? "text-[var(--status-failed)]"
          : "text-[var(--ink-muted)]";

  return (
    <div
      data-wave-child-key={agent.key}
      className={`flex items-stretch gap-2 rounded-lg px-2 py-1.5 ${
        isInspected ? "bg-[var(--surface-active)]" : "hover:bg-[var(--surface-hover)]"
      }`}
    >
      <span
        aria-hidden="true"
        data-provider-bar={providerMeta.key}
        className="my-0.5 w-[2px] shrink-0 rounded-full"
        style={{ backgroundColor: providerMeta.colorVar }}
      />

      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => onInspect(agent)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md text-left"
          >
            <AgentPortrait
              provider={provider}
              model={agent.model}
              effort={agent.effort}
              threadId={agent.childThreadId ?? agent.owningThreadId}
              nativeSessionId={agent.nativeSessionId}
              subagentId={agent.subagentId}
              mood={deriveAgentPortraitMood(status, agent.role)}
              size={24}
              fallbackIconSize={13}
              framed={true}
              dimmed={status.isTerminal}
              statusDotColorVar={status.dotColorVar}
              statusActive={status.isActive && !status.needsOperatorAttention}
              statusRingClass="ring-[var(--surface-panel)]"
            />

            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-ui font-medium text-[var(--ink-primary)]">
                  {agent.title}
                </span>
                {modelEffort ? (
                  <span className="max-w-[140px] shrink-0 truncate font-mono text-2xs text-[var(--ink-muted)]">
                    {modelEffort}
                  </span>
                ) : null}
                {agent.origin === "provider_native" ? (
                  <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-2xs text-[var(--ink-muted)]">
                    Native
                  </span>
                ) : null}
                {hasSeparateWorktree ? (
                  <span className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-2xs text-[var(--ink-secondary)]">
                    WT
                  </span>
                ) : null}
              </span>

              <span className="flex min-w-0 items-center gap-1.5">
                <span className={`min-w-0 truncate text-xs ${detailToneClass}`}>
                  {statusDetail}
                </span>
                {status.isActive &&
                !status.needsOperatorAttention &&
                status.kind !== "asked_parent" &&
                status.kind !== "waiting_children" ? (
                  <ElapsedTimer
                    startedAtMs={agent.updatedAtMs}
                    completedAtMs={null}
                    format="quiet"
                    className="shrink-0 rounded-[var(--radius-chip)] bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-2xs text-[var(--ink-muted)]"
                  />
                ) : null}
              </span>
            </span>

            <span className="flex shrink-0 items-center gap-1.5">
              <ElapsedTimer
                startedAtMs={agent.startedAtMs}
                completedAtMs={effectiveCompletedAtMs}
                format={status.isActive ? "detailed" : "compact"}
                className="font-mono text-2xs text-[var(--ink-muted)]"
              />
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-60" />
            </span>
          </button>

          {agent.pause !== null ? (
            <span className="flex shrink-0 items-center gap-1.5">
              <span
                data-wave-paused-badge=""
                className="rounded-[var(--radius-chip)] bg-[var(--status-needs-you-surface)] px-1 py-0.5 font-mono text-2xs font-medium text-[var(--status-needs-you)]"
              >
                Paused
              </span>
              <PausedTaskContinue
                parentThreadId={agent.owningThreadId}
                taskId={agent.subagentId}
                pause={agent.pause}
              />
            </span>
          ) : status.needsOperatorAttention ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onReview(agent, pendingRequestId);
              }}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs font-medium hover:opacity-90 ${
                status.tone === "input"
                  ? "bg-[var(--status-input-surface)] text-[var(--status-input)]"
                  : "bg-[var(--status-needs-you-surface)] text-[var(--status-needs-you)]"
              }`}
            >
              <AlertTriangle className="h-3 w-3" />
              Review
            </button>
          ) : null}
        </div>

        {planProgress ? (
          <div className="space-y-1 pl-8">
            <div className="flex min-w-0 items-center gap-2 text-2xs">
              <div className="h-[2px] w-12 shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)]">
                <div
                  className="h-full rounded-full bg-[var(--status-working)]"
                  style={{ width: `${planPercent}%` }}
                />
              </div>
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
                <span className="min-w-0 truncate text-[var(--ink-muted)]">
                  · {planProgress.currentStep}
                </span>
              ) : null}
            </div>

            {stepsExpanded && planSteps.length > 0 ? (
              <ul
                data-plan-steps-preview="true"
                className="space-y-1 rounded-lg border border-[var(--hairline-subtle)] bg-[var(--surface-canvas)] px-2.5 py-1.5 text-2xs"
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
        ) : null}
      </div>
    </div>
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
    <div
      className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Save as roster"
        tabIndex={-1}
        onKeyDown={(event) => handleModalFocusTrap(event, dialogRef.current)}
        className="flex h-[min(640px,calc(100vh-48px))] w-[780px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[var(--radius-shell)] border border-[var(--hairline-strong)] bg-[var(--surface-popover)] shadow-[var(--shadow-dialog)] focus:outline-none"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline-subtle)] bg-[var(--surface-popover)] px-4 py-3">
          <h2 className="truncate text-sm font-semibold text-[var(--ink-primary)]">
            Save as roster
          </h2>
        </header>
        <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4">
          <p className="mb-2.5 text-2xs text-[var(--ink-secondary)]">
            Seats come from this wave&apos;s models and efforts. Task prompts and roles are left to
            the orchestrating agent.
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
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || validationError !== null || !settingsLoaded}
            onClick={() => void handleSave()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--hairline-strong)] bg-[var(--surface-elevated)] px-3 py-1.5 text-2xs font-medium text-[var(--ink-primary)] transition-colors hover:border-[var(--ink-secondary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {saving ? "Saving..." : "Save roster"}
          </button>
        </div>
      </div>
    </div>,
    body,
  );
}

function SynthesisRow({
  synthesis,
  threadId,
  onInspect,
}: {
  readonly synthesis: NonNullable<FleetWaveGroup["synthesis"]>;
  readonly threadId: string;
  readonly onInspect: (agent: FleetAgentEntry) => void;
}) {
  const stopSubagent = useCockpitStore((state) => state.stopSubagent);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const { agent, status } = synthesis;
  const label = {
    waiting: "Waiting for primary seats",
    scheduled: "Scheduled",
    running: agent?.isPaused === true ? "Paused" : "Running",
    skipped:
      synthesis.reason === "parent_stopped"
        ? "Skipped · Parent stopped"
        : "Skipped · A primary seat did not complete",
    completed: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
    interrupted: "Interrupted",
  }[status];
  const stop = async () => {
    if (agent === undefined || stopping) return;
    setStopping(true);
    setStopError(null);
    try {
      await stopSubagent(threadId, {
        subagentId: agent.subagentId,
        childThreadId: agent.childThreadId,
        runId: synthesis.parentRunId,
      });
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  };
  return (
    <div data-wave-synthesis="" className="px-2.5 py-1 text-2xs text-[var(--ink-muted)]">
      <div className="flex items-center gap-2">
        <span className="font-medium text-[var(--ink-primary)]">Synthesis</span>
        <span>{label}</span>
        {agent !== undefined ? (
          <button
            type="button"
            onClick={() => onInspect(agent)}
            className="cursor-pointer rounded-md px-2 py-1 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
          >
            Inspect
          </button>
        ) : null}
        {status === "running" && agent !== undefined ? (
          <button
            type="button"
            aria-label="Stop synthesis"
            disabled={stopping}
            onClick={() => void stop()}
            className="cursor-pointer rounded-md px-2 py-1 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] disabled:opacity-40"
          >
            <Square className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      {stopError === null ? null : <p role="alert">{stopError}</p>}
    </div>
  );
}

export const DelegationWaveCard = memo(function DelegationWaveCard({
  threadId,
  wave,
  fleetVisible,
  foldedDelegationTools,
}: DelegationWaveCardProps) {
  const highlightWave = useCockpitStore((state) => state.highlightWave);
  const inspectSubagent = useCockpitStore((state) => state.inspectSubagent);
  const openCompareWithKeys = useCockpitStore((state) => state.openCompareWithKeys);
  const requestFocusNeedsYou = useCockpitStore((state) => state.requestFocusNeedsYou);
  const setWaveExpandedOverride = useCockpitStore((state) => state.setWaveExpandedOverride);
  const inspectedKey = useCockpitStore((state) => state.inspectedChild.target?.key ?? null);
  const expandedOverride = useCockpitStore((state) => state.waveExpandedOverrideByKey[wave.waveId]);
  const shell = useCockpitStore((state) => state.shell);
  const subagentTelemetryByKey = useCockpitStore((state) => state.subagentTelemetryByKey);
  const activeThreadProjection = useCockpitStore((state) =>
    state.activeThread.threadId === threadId ? state.activeThread.projection : null,
  );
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
  const threadsById = shell.threadsById;
  const parentThread = activeThreadProjection?.thread ?? threadsById[threadId] ?? null;
  const parentProject = parentThread ? (shell.projectsById[parentThread.projectId] ?? null) : null;
  const parentCwd = parentThread?.worktreePath ?? parentProject?.workspaceRoot ?? null;

  const waveSummary = useMemo(
    () => summarizeFleet(wave.agents, threadsById),
    [threadsById, wave.agents],
  );
  const displayLabel = useMemo(
    () => deriveWaveDisplayLabel(wave, foldedTools),
    [foldedTools, wave],
  );
  const showTopicLabel = displayLabel !== wave.label;

  const hasActive = wave.activeCount > 0 || waveSummary.running > 0;
  const hasAttention = wave.needsYouCount > 0 || waveSummary.needsYou > 0;
  const hasFailed = wave.failedCount > 0 || waveSummary.failed > 0;
  const defaultExpanded = !fleetVisible && (hasActive || hasAttention || hasFailed);
  const isExpanded = expandedOverride ?? defaultExpanded;

  const waveCompletedAtMs = resolveWaveCompletedAtMs(wave, hasActive, hasAttention);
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
    if (wave.agents.length <= MAX_EXPANDED_WAVE_CHILDREN) {
      return {
        visibleAgents: wave.agents,
        hiddenCount: 0,
        canToggleShowMore: false,
      };
    }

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

    if (showAllChildren) {
      return {
        visibleAgents: prioritized,
        hiddenCount: 0,
        canToggleShowMore: true,
      };
    }

    const topSlice = prioritized.slice(0, MAX_EXPANDED_WAVE_CHILDREN);
    const inspectedOutside =
      inspectedKey !== null && !topSlice.some((agent) => agent.key === inspectedKey)
        ? (prioritized
            .slice(MAX_EXPANDED_WAVE_CHILDREN)
            .find((agent) => agent.key === inspectedKey) ?? null)
        : null;
    const nextVisible = inspectedOutside !== null ? [...topSlice, inspectedOutside] : topSlice;
    const remaining = prioritized.length - nextVisible.length;
    return {
      visibleAgents: nextVisible,
      hiddenCount: remaining,
      canToggleShowMore: remaining > 0,
    };
  }, [inspectedKey, showAllChildren, threadsById, wave.agents]);

  const handleInspect = (agent: FleetAgentEntry) => {
    inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
  };

  const handleReview = (agent: FleetAgentEntry, requestId: string | null) => {
    const hasLiveTrayCards =
      selectPendingOperatorActions(activeThreadProjection).length > 0 ||
      selectChildPendingOperatorActionsForRoot(shell, threadId).length > 0;
    if (hasLiveTrayCards || (!shell.synchronized && requestId !== null)) {
      requestFocusNeedsYou({ childKey: agent.key, requestId });
      return;
    }
    handleInspect(agent);
  };

  const handleCompareWave = () => {
    openCompareWithKeys(
      threadId,
      wave.agents.map((agent) => agent.key),
    );
  };

  const totalForBar = Math.max(1, wave.totalCount);
  const donePercent = Math.round((waveSummary.done / totalForBar) * 100);
  const failedPercent = Math.round((waveSummary.failed / totalForBar) * 100);
  const needsYouPercent = Math.round((waveSummary.needsYou / totalForBar) * 100);
  const runningPercent = Math.round((waveSummary.running / totalForBar) * 100);
  const cleanlyCompleted = !hasActive && !hasAttention && !hasFailed;
  const runningDisplayCount = wave.activeCount > 0 ? wave.activeCount : waveSummary.running;
  const needsYouDisplayCount = waveSummary.needsYou > 0 ? waveSummary.needsYou : wave.needsYouCount;
  const failedDisplayCount = waveSummary.failed > 0 ? waveSummary.failed : wave.failedCount;
  const ledgerText = formatRunLedger(activeThreadProjection?.waveRunLedgers?.[wave.waveId]);

  return (
    <div
      data-wave-card-mode={fleetVisible ? "anchor" : "grid"}
      data-wave-expanded={isExpanded ? "true" : "false"}
      data-delegation-wave-id={wave.waveId}
      className="text-xs"
    >
      <div className="overflow-hidden rounded-lg hover:bg-[var(--surface-hover)]">
        <div className="flex items-center gap-1.5 px-2.5 py-1.5">
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={() => setWaveExpandedOverride(wave.waveId, !isExpanded)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left"
          >
            <WaveAvatarCluster agents={wave.agents} threadsById={threadsById} />

            <span className="flex min-w-0 items-center gap-1.5">
              <span className="shrink-0 font-medium text-[var(--ink-primary)]">{wave.label}</span>
              {showTopicLabel ? (
                <span className="min-w-0 truncate text-[var(--ink-secondary)]">
                  · {displayLabel}
                </span>
              ) : null}
            </span>

            <span className="flex shrink-0 items-center gap-1.5">
              {cleanlyCompleted ? (
                <>
                  {waveSummary.done > 0 ? (
                    <span className="tabular-nums font-mono text-2xs font-medium text-[var(--status-success)]">
                      · ✓{waveSummary.done}
                    </span>
                  ) : null}
                  {waveSummary.stopped > 0 ? (
                    <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                      · ■ {waveSummary.stopped} stopped
                    </span>
                  ) : waveSummary.done === 0 ? (
                    <span className="tabular-nums font-mono text-2xs text-[var(--ink-muted)]">
                      · {wave.totalCount} {wave.totalCount === 1 ? "agent" : "agents"}
                    </span>
                  ) : null}
                </>
              ) : (
                <>
                  <span className="tabular-nums text-[var(--ink-secondary)]">
                    · {wave.totalCount} {wave.totalCount === 1 ? "agent" : "agents"}
                  </span>
                  {runningDisplayCount > 0 ? (
                    <span className="tabular-nums text-[var(--status-working)]">
                      · {runningDisplayCount} running
                    </span>
                  ) : null}
                  {failedDisplayCount > 0 ? (
                    <span className="tabular-nums text-[var(--status-failed)]">
                      · {failedDisplayCount} failed
                    </span>
                  ) : null}
                  {needsYouDisplayCount > 0 ? (
                    <span className="tabular-nums font-medium text-[var(--status-needs-you)]">
                      · {needsYouDisplayCount} needs you
                    </span>
                  ) : null}
                </>
              )}
              <span className="text-[var(--ink-muted)]">·</span>
              <ElapsedTimer
                startedAtMs={wave.startedAtMs}
                completedAtMs={waveCompletedAtMs}
                format="detailed"
                className="font-mono text-2xs text-[var(--ink-muted)]"
              />
            </span>

            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-60" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-60" />
            )}
          </button>

          <div className="flex shrink-0 items-center gap-1">
            {firstAttentionAgent !== null ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  handleReview(
                    firstAttentionAgent,
                    resolveFirstOperatorPendingRequestId(firstAttentionAgent, threadsById),
                  );
                }}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-[var(--status-needs-you-surface)] px-2 py-1 text-2xs font-medium text-[var(--status-needs-you)] hover:opacity-90"
              >
                <AlertTriangle className="h-3 w-3" />
                Review
              </button>
            ) : null}

            {fleetVisible ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  highlightWave(wave.waveId);
                }}
                aria-label={`Focus ${wave.label} in Fleet`}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
              >
                <Crosshair className="h-3 w-3" />
                <span>Focus in Fleet</span>
              </button>
            ) : null}

            {foldedTools.length > 0 ? (
              <button
                type="button"
                aria-expanded={toolsDrawerOpen}
                onClick={(event) => {
                  event.stopPropagation();
                  setToolsDrawerOpen((prev) => !prev);
                }}
                className="tabular-nums inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
              >
                {toolsDrawerOpen ? (
                  <ChevronDown className="h-3 w-3 opacity-70" />
                ) : (
                  <ChevronRight className="h-3 w-3 opacity-70" />
                )}
                <span>Tool details ({foldedTools.length})</span>
              </button>
            ) : null}

            {wave.agents.length >= 2 ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  handleCompareWave();
                }}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-2xs text-[var(--ink-muted)] hover:bg-[var(--surface-active)] hover:text-[var(--ink-primary)]"
              >
                <Columns2 className="h-3 w-3" />
                Compare
              </button>
            ) : null}
          </div>
        </div>

        {wave.synthesis === undefined ? null : (
          <SynthesisRow synthesis={wave.synthesis} threadId={threadId} onInspect={handleInspect} />
        )}

        {ledgerText !== null ? (
          <div
            data-wave-run-ledger="true"
            className="tabular-nums truncate px-2.5 pb-1 font-mono text-2xs text-[var(--ink-muted)]"
          >
            {ledgerText}
          </div>
        ) : null}

        {isWaveLive ? (
          <div
            data-wave-progress-hairline="true"
            aria-hidden="true"
            className="flex h-[2px] w-full bg-[var(--surface-active)]"
          >
            {donePercent > 0 ? (
              <span
                className="h-full bg-[var(--status-success)]"
                style={{ width: `${donePercent}%` }}
              />
            ) : null}
            {failedPercent > 0 ? (
              <span
                className="h-full bg-[var(--status-failed)]"
                style={{ width: `${failedPercent}%` }}
              />
            ) : null}
            {needsYouPercent > 0 ? (
              <span
                className="h-full bg-[var(--status-needs-you)]"
                style={{ width: `${needsYouPercent}%` }}
              />
            ) : null}
            {runningPercent > 0 ? (
              <span
                className="h-full bg-[var(--status-working)]/55"
                style={{ width: `${runningPercent}%` }}
              />
            ) : null}
          </div>
        ) : null}
      </div>

      {isExpanded ? (
        <div className="mt-1 space-y-0.5 rounded-[var(--radius-card)] border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]/70 p-1">
          {visibleAgents.map((agent) => {
            const childShell =
              agent.childThreadId !== null ? (threadsById[agent.childThreadId] ?? null) : null;
            const agentCwd = resolveAgentCwd(agent, subagentTelemetryByKey, threadsById);
            const hasSeparateWorktree = Boolean(agentCwd && parentCwd && agentCwd !== parentCwd);
            return (
              <SubagentChildRow
                key={agent.key}
                agent={agent}
                childShell={childShell}
                threadsById={threadsById}
                hasSeparateWorktree={hasSeparateWorktree}
                isInspected={inspectedKey === agent.key}
                onInspect={handleInspect}
                onReview={handleReview}
              />
            );
          })}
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
              className="flex w-full cursor-pointer items-center justify-center rounded-md px-2 py-1 text-2xs font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              {showAllChildren ? "Show fewer" : `Show ${hiddenCount} more`}
            </button>
          ) : null}
          {wave.agents.length > 0 ? (
            <button
              type="button"
              onClick={() => openSaveRosterDialog({ threadId, waveId: wave.waveId })}
              className="flex w-full cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1 text-2xs font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
            >
              <Save className="h-3 w-3" />
              Save as roster
            </button>
          ) : null}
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

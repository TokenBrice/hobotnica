import type { WireOrchestrationV2DynamicToolTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { AlertTriangle, ChevronDown, ChevronRight, Columns2, Wrench } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { useCockpitStore } from "../state/cockpitStore.ts";
import type { FleetAgentEntry, FleetWaveGroup } from "../state/fleetReducer.ts";
import { resolveProviderVisualMeta } from "../state/providerOptions.ts";
import { resolveDynamicToolDisplayLabel } from "./CommandRow.tsx";
import { ElapsedTimer } from "./ElapsedTimer.tsx";
import { ProviderIcon } from "./ProviderIcons.tsx";

export interface DelegationWaveCardProps {
  readonly threadId: string;
  readonly wave: FleetWaveGroup;
  readonly fleetVisible: boolean;
  readonly foldedDelegationTools?:
    | ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem>
    | undefined;
}

const EMPTY_FOLDED_TOOLS: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem> = [];

function formatModelEffort(agent: FleetAgentEntry): string | null {
  if (agent.model && agent.effort) return `${agent.model} · ${agent.effort}`;
  if (agent.model) return agent.model;
  if (agent.effort) return agent.effort;
  return null;
}

function normalizeForDedupe(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function resolveActivityLine(agent: FleetAgentEntry): string | null {
  const normalizedTitle = normalizeForDedupe(agent.title);
  const candidates: Array<string | null> = [];
  if (agent.activeToolName && agent.currentActivityLabel) {
    candidates.push(
      agent.currentActivityLabel.includes(agent.activeToolName)
        ? agent.currentActivityLabel
        : `${agent.activeToolName} · ${agent.currentActivityLabel}`,
    );
  }
  candidates.push(agent.activeToolName, agent.currentActivityLabel, agent.latestSnippet);

  for (const candidate of candidates) {
    if (!candidate) continue;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    if (normalizeForDedupe(trimmed) === normalizedTitle) continue;
    return trimmed;
  }
  return null;
}

function resolveFirstPendingRequestId(agent: FleetAgentEntry): string | null {
  for (const action of agent.pendingActions) {
    if (action.requestId) return action.requestId;
  }
  for (const action of agent.pendingActions) {
    if (action.turnItemId) return action.turnItemId;
  }
  return null;
}

function resolveAgentStatusDotColor(agent: FleetAgentEntry): string {
  if (agent.pendingActionCount > 0 || agent.phase === "awaiting_approval") {
    return "var(--status-needs-you)";
  }
  if (agent.isFailed) return "var(--status-failed)";
  if (agent.isActive) return "var(--status-working)";
  return "var(--status-success)";
}

function resolveWaveCompletedAtMs(wave: FleetWaveGroup): number | null {
  if (wave.activeCount > 0 || wave.needsYouCount > 0 || wave.agents.length === 0) {
    return null;
  }
  let maxCompletedAt: number | null = null;
  for (const agent of wave.agents) {
    if (agent.completedAtMs === null) return null;
    if (maxCompletedAt === null || agent.completedAtMs > maxCompletedAt) {
      maxCompletedAt = agent.completedAtMs;
    }
  }
  return maxCompletedAt;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches full delegation tool input/output lazily only when a folded call is expanded
  useEffect(() => {
    if (!expanded || !needsHydration) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void getTurnItem(targetThreadId, item.id)
      .then((res) => {
        if (cancelled) return;
        if (res.item?.type === "dynamic_tool") {
          setHydratedItem(res.item);
        }
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, getTurnItem, item.id, needsHydration, targetThreadId]);

  const formattedInput = formatToolPayload(effectiveItem.input);
  const formattedOutput = formatToolPayload(effectiveItem.output);
  const failed = effectiveItem.status === "failed";

  return (
    <div data-folded-tool-id={item.id}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={`flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-[var(--surface-hover)] ${
          failed
            ? "text-[var(--status-failed)]"
            : "text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]"
        }`}
      >
        <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
        <span className="min-w-0 flex-1 truncate">{resolveFoldedToolLabel(effectiveItem)}</span>
        {failed ? (
          <span className="shrink-0 rounded-sm bg-[var(--status-failed-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--status-failed)]">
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
            <p className="font-mono text-[11px] text-[var(--ink-muted)]">Loading tool details...</p>
          ) : null}
          {loadError ? (
            <p role="alert" className="text-[11px] text-[var(--status-failed)]">
              {loadError}
            </p>
          ) : null}
          {formattedInput ? (
            <div>
              <p className="mb-1 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                Input
              </p>
              <pre className="max-h-48 overflow-auto rounded-md bg-[var(--surface-panel)] p-2 font-mono text-[11px] text-[var(--ink-secondary)]">
                {formattedInput}
              </pre>
            </div>
          ) : null}
          {formattedOutput ? (
            <div>
              <p className="mb-1 text-[10px] font-semibold tracking-wider text-[var(--ink-muted)] uppercase">
                Output
              </p>
              <pre className="max-h-56 overflow-auto rounded-md bg-[var(--surface-panel)] p-2 font-mono text-[11px] text-[var(--ink-secondary)]">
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
      className="mt-1 space-y-0.5 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]/70 p-1.5"
    >
      {tools.map((tool) => (
        <FoldedDelegationToolRow key={tool.id} threadId={threadId} item={tool} />
      ))}
    </div>
  );
});

const WaveAvatarCluster = memo(function WaveAvatarCluster({
  agents,
}: {
  readonly agents: ReadonlyArray<FleetAgentEntry>;
}) {
  return (
    <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden="true">
      {agents.slice(0, 8).map((agent) => (
        <span
          key={agent.key}
          className="relative inline-flex h-5 w-5 items-center justify-center rounded-full border border-[var(--surface-canvas)] bg-[var(--surface-elevated)]"
        >
          <ProviderIcon
            provider={agent.providerDriver || agent.providerInstanceId}
            size={11}
            colored
          />
          <span
            className="absolute -right-0.5 -bottom-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-[var(--surface-canvas)]"
            style={{ backgroundColor: resolveAgentStatusDotColor(agent) }}
          />
        </span>
      ))}
    </span>
  );
});

const SubagentChildRow = memo(function SubagentChildRow({
  agent,
  isInspected,
  onInspect,
  onReview,
}: {
  readonly agent: FleetAgentEntry;
  readonly isInspected: boolean;
  readonly onInspect: (agent: FleetAgentEntry) => void;
  readonly onReview: (childKey: string, requestId: string | null) => void;
}) {
  const provider = agent.providerDriver || agent.providerInstanceId;
  const providerMeta = resolveProviderVisualMeta(provider);
  const modelEffort = formatModelEffort(agent);
  const activityLine = resolveActivityLine(agent);
  const needsYou = agent.pendingActionCount > 0 || agent.phase === "awaiting_approval";
  const pendingRequestId = resolveFirstPendingRequestId(agent);
  const statusDetail = needsYou
    ? activityLine || "Waiting for your approval"
    : agent.isFailed
      ? activityLine || agent.status
      : activityLine || (agent.isActive ? "Running" : "Completed");

  return (
    <div
      className={`flex items-center gap-2 rounded-lg px-2 py-1.5 ${
        isInspected ? "bg-[var(--surface-active)]" : "hover:bg-[var(--surface-hover)]"
      }`}
    >
      <button
        type="button"
        onClick={() => onInspect(agent)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left focus:outline-none"
      >
        <span
          className="relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-elevated)]"
          aria-label={providerMeta.label}
        >
          <ProviderIcon provider={provider} size={13} colored />
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--surface-panel)]"
            style={{ backgroundColor: resolveAgentStatusDotColor(agent) }}
          />
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13px] font-medium text-[var(--ink-primary)]">
              {agent.title}
            </span>
            {modelEffort ? (
              <span className="truncate font-mono text-[10.5px] text-[var(--ink-muted)]">
                {modelEffort}
              </span>
            ) : null}
            {agent.origin === "provider_native" ? (
              <span className="shrink-0 rounded-sm bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--ink-muted)]">
                Native
              </span>
            ) : null}
          </span>
          <span
            className={`block truncate text-xs ${
              needsYou
                ? "text-[var(--status-needs-you)]"
                : agent.isFailed
                  ? "text-[var(--status-failed)]"
                  : "text-[var(--ink-muted)]"
            }`}
          >
            {statusDetail}
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-1.5">
          <ElapsedTimer
            startedAtMs={agent.startedAtMs}
            completedAtMs={agent.completedAtMs}
            className="font-mono text-[11px] text-[var(--ink-muted)]"
          />
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-60" />
        </span>
      </button>

      {needsYou ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onReview(agent.key, pendingRequestId);
          }}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-[var(--status-needs-you-surface)] px-2 py-1 text-[11px] font-medium text-[var(--status-needs-you)] hover:opacity-90"
        >
          <AlertTriangle className="h-3 w-3" />
          Review
        </button>
      ) : null}
    </div>
  );
});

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
  const inspectedKey = useCockpitStore((state) => state.inspectedChild.target?.key ?? null);

  const [toolsDrawerOpen, setToolsDrawerOpen] = useState(false);
  const [listExpanded, setListExpanded] = useState(true);

  const foldedTools = foldedDelegationTools ?? EMPTY_FOLDED_TOOLS;
  const waveCompletedAtMs = resolveWaveCompletedAtMs(wave);

  const handleInspect = (agent: FleetAgentEntry) => {
    inspectSubagent({
      key: agent.key,
      owningThreadId: agent.owningThreadId,
      subagentId: agent.subagentId,
      childThreadId: agent.childThreadId,
      origin: agent.origin,
    });
  };

  const handleReview = (childKey: string, requestId: string | null) => {
    requestFocusNeedsYou({ childKey, requestId });
  };

  const handleCompareWave = () => {
    openCompareWithKeys(
      threadId,
      wave.agents.map((agent) => agent.key),
    );
  };

  const summarySegments = (
    <>
      <WaveAvatarCluster agents={wave.agents} />
      <span className="shrink-0 font-medium text-[var(--ink-primary)]">{wave.label}</span>
      <span className="tabular-nums shrink-0 text-[var(--ink-secondary)]">
        · {wave.totalCount} {wave.totalCount === 1 ? "agent" : "agents"}
      </span>
      {wave.activeCount > 0 ? (
        <span className="tabular-nums shrink-0 text-[var(--status-working)]">
          · {wave.activeCount} running
        </span>
      ) : null}
      {wave.failedCount > 0 ? (
        <span className="tabular-nums shrink-0 text-[var(--status-failed)]">
          · {wave.failedCount} failed
        </span>
      ) : null}
      {wave.needsYouCount > 0 ? (
        <span className="tabular-nums shrink-0 font-medium text-[var(--status-needs-you)]">
          · {wave.needsYouCount} needs you
        </span>
      ) : null}
      <span className="shrink-0 text-[var(--ink-muted)]">·</span>
      <ElapsedTimer
        startedAtMs={wave.startedAtMs}
        completedAtMs={waveCompletedAtMs}
        className="shrink-0 font-mono text-[11px] text-[var(--ink-muted)]"
      />
    </>
  );

  const ghostActions = (
    <div className="flex shrink-0 items-center gap-1">
      {foldedTools.length > 0 ? (
        <button
          type="button"
          aria-expanded={toolsDrawerOpen}
          onClick={(event) => {
            event.stopPropagation();
            setToolsDrawerOpen((prev) => !prev);
          }}
          className="tabular-nums inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          {toolsDrawerOpen ? (
            <ChevronDown className="h-3 w-3 opacity-70" />
          ) : (
            <ChevronRight className="h-3 w-3 opacity-70" />
          )}
          <span>Tool details ({foldedTools.length})</span>
        </button>
      ) : null}

      {wave.totalCount >= 2 ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            handleCompareWave();
          }}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
        >
          <Columns2 className="h-3 w-3" />
          Compare
        </button>
      ) : null}
    </div>
  );

  if (fleetVisible) {
    return (
      <div data-wave-card-mode="anchor" data-delegation-wave-id={wave.waveId} className="text-xs">
        <div className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--surface-hover)]">
          <button
            type="button"
            onClick={() => highlightWave(wave.waveId)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 overflow-hidden text-left focus:outline-none"
          >
            {summarySegments}
          </button>
          {ghostActions}
        </div>

        {toolsDrawerOpen && foldedTools.length > 0 ? (
          <FoldedDelegationToolsDrawer threadId={threadId} tools={foldedTools} />
        ) : null}
      </div>
    );
  }

  return (
    <div data-wave-card-mode="grid" data-delegation-wave-id={wave.waveId} className="text-xs">
      <div className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--surface-hover)]">
        <button
          type="button"
          aria-expanded={listExpanded}
          onClick={() => setListExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 overflow-hidden text-left focus:outline-none"
        >
          {summarySegments}
          {listExpanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-60" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] opacity-60" />
          )}
        </button>
        {ghostActions}
      </div>

      {listExpanded ? (
        <div className="mt-1 space-y-0.5 rounded-xl border border-[var(--hairline-subtle)] bg-[var(--surface-panel)]/70 p-1">
          {wave.agents.map((agent) => (
            <SubagentChildRow
              key={agent.key}
              agent={agent}
              isInspected={inspectedKey === agent.key}
              onInspect={handleInspect}
              onReview={handleReview}
            />
          ))}
        </div>
      ) : null}

      {toolsDrawerOpen && foldedTools.length > 0 ? (
        <FoldedDelegationToolsDrawer threadId={threadId} tools={foldedTools} />
      ) : null}
    </div>
  );
});

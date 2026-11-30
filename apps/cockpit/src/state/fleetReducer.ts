import type {
  WireDelegatedTaskPause,
  WireDelegatedVerdict,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentStatus,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2WaveSynthesis,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
  WireSubagentActivityPhase,
  WireSubagentPendingAction,
  WireSubagentPlanProgress,
  WireSubagentTelemetryEntry,
  WireSubagentTokenUsage,
  WireSubagentWorkingSetEntry,
} from "@hobotnica/contracts/cockpitWireTypes";

import { shallow } from "zustand/shallow";

import { extractHtmlRenderMeta, extractSentMessage } from "./cockpitHelpers.ts";
import type { CockpitStoreState } from "./cockpitStore.ts";
import { getProjectionTurnItemTypeKey } from "./orchestrationV2Projection.ts";
import { resolveProviderVisualMeta } from "./providerOptions.ts";

export type FleetFilterMode = "active" | "all" | "failed" | "attention";

export interface FleetAgentEntry {
  readonly isSynthesis?: true;
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
  readonly childThreadId: string | null;
  readonly origin: "app_owned" | "provider_native";
  readonly waveId: string;
  readonly waveOrder: number;
  readonly rosterName?: string;
  readonly seatIndex?: number;
  readonly runId?: string | null;
  readonly role: string | null;
  readonly title: string;
  readonly providerInstanceId: string | null;
  readonly providerDriver: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly status: WireOrchestrationV2SubagentStatus;
  readonly phase: WireSubagentActivityPhase;
  readonly isActive: boolean;
  readonly isFailed: boolean;
  readonly isStopped: boolean;
  readonly isPaused: boolean;
  readonly pause: WireDelegatedTaskPause | null;
  readonly activeToolName: string | null;
  readonly currentActivityLabel: string | null;
  readonly latestSnippet: string | null;
  readonly planProgress: WireSubagentPlanProgress | null;
  readonly workingSet: ReadonlyArray<WireSubagentWorkingSetEntry>;
  readonly tokenUsage: WireSubagentTokenUsage | null;
  readonly toolCount: number;
  readonly pendingActions: ReadonlyArray<WireSubagentPendingAction>;
  readonly pendingActionCount: number;
  readonly operatorPendingActions: ReadonlyArray<WireSubagentPendingAction>;
  readonly operatorPendingActionCount: number;
  readonly failureSummary: string | null;
  readonly failureClass: string | null;
  readonly promptPreview: string;
  readonly resultPreview: string | null;
  readonly fullResult: string | null;
  readonly structuredVerdict?: WireDelegatedVerdict;
  readonly turnItemId: string | null;
  readonly turnItemSettled?: boolean;
  readonly nativeSessionId: string | null;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
}

export interface FleetWaveGroup {
  readonly waveId: string;
  readonly label: string;
  readonly rosterName?: string;
  readonly waveNumber: number;
  readonly agents: ReadonlyArray<FleetAgentEntry>;
  readonly synthesis?: WireOrchestrationV2WaveSynthesis & { readonly agent?: FleetAgentEntry };
  readonly totalCount: number;
  readonly activeCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly stoppedCount: number;
  readonly pausedCount: number;
  readonly needsYouCount: number;
  readonly startedAtMs: number;
}

const ACTIVE_PHASES = new Set<WireSubagentActivityPhase>([
  "starting",
  "thinking",
  "tool_running",
  "awaiting_approval",
]);

const TERMINAL_PHASES = new Set<WireSubagentActivityPhase>(["completed", "failed", "interrupted"]);

const ACTIVE_STATUSES = new Set<string>(["starting", "pending", "running", "waiting"]);

const FAILED_PHASES = new Set<WireSubagentActivityPhase>(["failed"]);

const FAILED_STATUSES = new Set<string>(["failed", "error"]);

const STOPPED_PHASES = new Set<WireSubagentActivityPhase>(["interrupted"]);

const STOPPED_STATUSES = new Set<string>(["cancelled", "interrupted", "rolled_back"]);

const TERMINAL_STATUSES = new Set<WireOrchestrationV2SubagentStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const PREVIEW_MAX_CHARS = 240;
const MAX_ARM_SEGMENTS = 8;

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncatePreview(
  text: string | null | undefined,
  maxChars = PREVIEW_MAX_CHARS,
): string | null {
  const cleaned = nonEmptyString(text);
  if (cleaned === null) return null;
  const singleLine = cleaned.replace(/\s+/gu, " ");
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1))}…`;
}

function phaseFromStatus(status: WireOrchestrationV2SubagentStatus): WireSubagentActivityPhase {
  switch (status) {
    case "idle":
    case "pending":
      return "starting";
    case "running":
    case "waiting":
      return "thinking";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
    case "interrupted":
      return "interrupted";
  }
}

function statusFromPhase(phase: WireSubagentActivityPhase): WireOrchestrationV2SubagentStatus {
  switch (phase) {
    case "starting":
      return "pending";
    case "thinking":
    case "tool_running":
      return "running";
    case "awaiting_approval":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
  }
}

const DELIMITED_EFFORT_REGEX =
  /(?:[([:@/]\s*|\beffort\s*[:=]\s*)(ultrathink|ultracode|xhigh|max|high|medium|low)(?=\s*[\])]|$|\s|,)/iu;

function extractEffort(
  subagent: WireOrchestrationV2Subagent | null,
  model: string | null,
  title: string | null,
): string | null {
  const options = subagent?.modelSelection?.options;
  if (options !== undefined) {
    for (const option of options) {
      if (
        (option.id === "effort" || option.id === "reasoningEffort" || option.id === "reasoning") &&
        typeof option.value === "string" &&
        option.value.trim().length > 0
      ) {
        return option.value.trim().toLowerCase();
      }
      if (option.id === "ultrathink" && option.value === true) {
        return "ultrathink";
      }
    }
  }
  const workflowEffort = subagent?.workflow?.agents.find((agent) =>
    nonEmptyString(agent.effort),
  )?.effort;
  if (workflowEffort) {
    return workflowEffort.trim().toLowerCase();
  }
  for (const source of [model, title]) {
    if (!source) continue;
    const match = DELIMITED_EFFORT_REGEX.exec(source);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

interface MergeBucket {
  subagentId: string;
  owningThreadId: string;
  childThreadId: string | null;
  telemetry: WireSubagentTelemetryEntry | null;
  summary: WireOrchestrationV2SubagentSummary | null;
  projectionSubagent: WireOrchestrationV2Subagent | null;
  turnItem: WireOrchestrationV2SubagentTurnItem | null;
}

const EMPTY_FLEET_INPUT: readonly never[] = [];
const EMPTY_FLEET_AGENTS: ReadonlyArray<FleetAgentEntry> = [];
type TelemetryByKey = Readonly<Record<string, WireSubagentTelemetryEntry>>;

const telemetryIndex = new WeakMap<TelemetryByKey, Map<string, WireSubagentTelemetryEntry[]>>();
const projectionTurnItems = new WeakMap<
  object,
  WeakMap<object, ReadonlyArray<WireOrchestrationV2SubagentTurnItem>>
>();

function selectThreadTelemetry(telemetryByKey: TelemetryByKey, threadId: string) {
  let index = telemetryIndex.get(telemetryByKey);
  if (index === undefined) {
    index = new Map();
    telemetryIndex.set(telemetryByKey, index);
    for (const entry of Object.values(telemetryByKey)) {
      if (entry.origin === "root") continue;
      const owners = [entry.owningThreadId];
      if (entry.parentThreadId !== null && entry.parentThreadId !== entry.owningThreadId) {
        owners.push(entry.parentThreadId);
      }
      for (const owner of owners) {
        const entries = index.get(owner);
        if (entries === undefined) index.set(owner, [entry]);
        else entries.push(entry);
      }
    }
  }
  return index.get(threadId) ?? EMPTY_FLEET_INPUT;
}

function collectSubagentTurnItems(projection: WireOrchestrationV2ThreadProjection) {
  const turnItemsKey = getProjectionTurnItemTypeKey(projection.turnItems, "subagent");
  const visibleItemsKey = getProjectionTurnItemTypeKey(projection.visibleTurnItems, "subagent");
  let byVisibleItems = projectionTurnItems.get(turnItemsKey);
  if (byVisibleItems === undefined) {
    byVisibleItems = new WeakMap();
    projectionTurnItems.set(turnItemsKey, byVisibleItems);
  }
  const cached = byVisibleItems.get(visibleItemsKey);
  if (cached !== undefined) return cached;
  const byId = new Map<string, WireOrchestrationV2SubagentTurnItem>();
  for (const item of projection.turnItems) {
    if (item.type === "subagent") {
      byId.set(item.id, item);
    }
  }
  for (const row of projection.visibleTurnItems) {
    if (row.item.type === "subagent") {
      const existing = byId.get(row.item.id);
      if (
        existing === undefined ||
        (existing.result === null && row.item.result !== null) ||
        row.item.updatedAt > existing.updatedAt
      ) {
        byId.set(row.item.id, row.item);
      }
    }
  }
  const items = [...byId.values()];
  byVisibleItems.set(visibleItemsKey, items);
  return items;
}

interface FleetInputs {
  readonly telemetry: ReadonlyArray<WireSubagentTelemetryEntry>;
  readonly summaries: ReadonlyArray<WireOrchestrationV2SubagentSummary>;
  readonly subagents: ReadonlyArray<WireOrchestrationV2Subagent>;
  readonly turnItems: ReadonlyArray<WireOrchestrationV2SubagentTurnItem>;
}

const MAX_FLEET_CACHE_THREADS = 64;
const fleetByThread = new Map<
  string,
  FleetInputs & {
    readonly agents: ReadonlyArray<FleetAgentEntry>;
    readonly waveSynthesis: WireOrchestrationV2ThreadProjection["waveSynthesis"];
  }
>();
type FleetBySummaries = WeakMap<FleetInputs["summaries"], ReadonlyArray<FleetAgentEntry>>;
const fleetByVersion = new WeakMap<
  TelemetryByKey,
  {
    projected: WeakMap<WireOrchestrationV2ThreadProjection, FleetBySummaries>;
    unprojected: Map<string, FleetBySummaries>;
  }
>();

function fleetCacheFor(
  telemetryByKey: TelemetryByKey,
  projection: WireOrchestrationV2ThreadProjection | null,
  threadId: string,
) {
  let version = fleetByVersion.get(telemetryByKey);
  if (version === undefined) {
    version = { projected: new WeakMap(), unprojected: new Map() };
    fleetByVersion.set(telemetryByKey, version);
  }
  if (projection !== null) {
    const cached = version.projected.get(projection);
    if (cached !== undefined) return cached;
    const cache: FleetBySummaries = new WeakMap();
    version.projected.set(projection, cache);
    return cache;
  }
  const cached = version.unprojected.get(threadId);
  if (cached !== undefined) return cached;
  const cache: FleetBySummaries = new WeakMap();
  version.unprojected.set(threadId, cache);
  if (version.unprojected.size > MAX_FLEET_CACHE_THREADS) {
    version.unprojected.delete(version.unprojected.keys().next().value!);
  }
  return cache;
}

export function selectFleetAgentsForThread(input: {
  readonly threadId: string;
  readonly telemetryByKey: TelemetryByKey;
  readonly summaries: ReadonlyArray<WireOrchestrationV2SubagentSummary>;
  readonly projection: WireOrchestrationV2ThreadProjection | null;
}): ReadonlyArray<FleetAgentEntry> {
  const { threadId, telemetryByKey } = input;
  const summaries = input.summaries.length === 0 ? EMPTY_FLEET_INPUT : input.summaries;
  const projection = input.projection?.thread.id === threadId ? input.projection : null;
  const cache = fleetCacheFor(telemetryByKey, projection, threadId);
  const cached = cache.get(summaries);
  if (cached !== undefined) return cached;

  const telemetry = selectThreadTelemetry(telemetryByKey, threadId);
  const subagents = projection?.subagents ?? EMPTY_FLEET_INPUT;
  const turnItems = projection === null ? EMPTY_FLEET_INPUT : collectSubagentTurnItems(projection);
  const waveSynthesis = projection?.waveSynthesis;
  const previous = fleetByThread.get(threadId);
  let agents: ReadonlyArray<FleetAgentEntry>;
  if (
    previous !== undefined &&
    previous.summaries === summaries &&
    previous.subagents === subagents &&
    previous.waveSynthesis === waveSynthesis &&
    shallow(previous.telemetry, telemetry) &&
    shallow(previous.turnItems, turnItems)
  ) {
    agents = previous.agents;
  } else {
    const previousByKey = new Map(previous?.agents.map((agent) => [agent.key, agent]));
    const next = deriveFleetAgents(threadId, { telemetry, summaries, subagents, turnItems }).map(
      (entry) => {
        const synthesis = waveSynthesis?.[entry.waveId];
        const agent: FleetAgentEntry =
          synthesis !== undefined &&
          (entry.subagentId === synthesis.taskId || entry.seatIndex === synthesis.seatIndex)
            ? { ...entry, isSynthesis: true }
            : entry;
        const existing = previousByKey.get(agent.key);
        if (existing === undefined) return agent;
        const nextAgent = shallow(existing.operatorPendingActions, agent.operatorPendingActions)
          ? { ...agent, operatorPendingActions: existing.operatorPendingActions }
          : agent;
        return shallow(existing, nextAgent) ? existing : nextAgent;
      },
    );
    agents =
      next.length === 0
        ? EMPTY_FLEET_AGENTS
        : shallow(previous?.agents, next)
          ? previous!.agents
          : next;
  }
  fleetByThread.delete(threadId);
  fleetByThread.set(threadId, {
    telemetry,
    summaries,
    subagents,
    turnItems,
    agents,
    waveSynthesis,
  });
  if (fleetByThread.size > MAX_FLEET_CACHE_THREADS)
    fleetByThread.delete(fleetByThread.keys().next().value!);
  cache.set(summaries, agents);
  return agents;
}

const pausedParentIdsByTelemetry = new WeakMap<TelemetryByKey, ReadonlySet<string>>();

export function selectPausedTaskParentThreadIds(
  telemetryByKey: TelemetryByKey,
): ReadonlySet<string> {
  const cached = pausedParentIdsByTelemetry.get(telemetryByKey);
  if (cached !== undefined) return cached;
  const ids = new Set<string>();
  for (const entry of Object.values(telemetryByKey)) {
    if (entry.workState === "paused" && entry.pause !== undefined) ids.add(entry.owningThreadId);
  }
  pausedParentIdsByTelemetry.set(telemetryByKey, ids);
  return ids;
}

export function hasPausedDelegatedTask(
  state: Pick<CockpitStoreState, "activeThread" | "subagentTelemetryByKey">,
  threadId: string,
): boolean {
  return (
    selectPausedTaskParentThreadIds(state.subagentTelemetryByKey).has(threadId) ||
    (state.activeThread.projection?.thread.id === threadId &&
      state.activeThread.projection.subagents.some((task) => task.workState === "paused"))
  );
}

export function selectThreadFleet(
  state: Pick<
    CockpitStoreState,
    "activeThread" | "subagentTelemetryByKey" | "threadSubagentsByThreadId"
  >,
  threadId: string | null,
): ReadonlyArray<FleetAgentEntry> {
  return threadId === null
    ? EMPTY_FLEET_AGENTS
    : selectFleetAgentsForThread({
        threadId,
        telemetryByKey: state.subagentTelemetryByKey,
        summaries: state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_FLEET_INPUT,
        projection: state.activeThread.projection,
      });
}

function deriveFleetAgents(
  threadId: string,
  { telemetry, summaries, subagents, turnItems }: FleetInputs,
): ReadonlyArray<FleetAgentEntry> {
  const buckets: MergeBucket[] = [];
  const byChildThreadId = new Map<string, MergeBucket>();
  const bySubagentId = new Map<string, MergeBucket>();

  const registerBucketKeys = (bucket: MergeBucket) => {
    bySubagentId.set(bucket.subagentId, bucket);
    if (bucket.childThreadId !== null) {
      byChildThreadId.set(bucket.childThreadId, bucket);
    }
  };

  const getOrCreateBucket = (subagentId: string, childThreadId: string | null): MergeBucket => {
    const byChild = childThreadId !== null ? byChildThreadId.get(childThreadId) : undefined;
    const bySub = bySubagentId.get(subagentId);

    if (byChild !== undefined && bySub !== undefined && byChild !== bySub) {
      // Merge both into the bucket with live telemetry preference so no pre-bound entry duplicates.
      const merged: MergeBucket = {
        subagentId: bySub.subagentId || byChild.subagentId,
        owningThreadId: threadId,
        childThreadId: byChild.childThreadId ?? bySub.childThreadId,
        telemetry:
          byChild.telemetry !== null && bySub.telemetry !== null
            ? byChild.telemetry.updatedAtMs >= bySub.telemetry.updatedAtMs
              ? byChild.telemetry
              : bySub.telemetry
            : (byChild.telemetry ?? bySub.telemetry),
        summary: byChild.summary ?? bySub.summary,
        projectionSubagent: byChild.projectionSubagent ?? bySub.projectionSubagent,
        turnItem: byChild.turnItem ?? bySub.turnItem,
      };
      const removeIdx = buckets.indexOf(bySub);
      if (removeIdx !== -1) buckets.splice(removeIdx, 1);
      const replaceIdx = buckets.indexOf(byChild);
      if (replaceIdx !== -1) buckets[replaceIdx] = merged;
      for (const [key, value] of bySubagentId.entries()) {
        if (value === byChild || value === bySub) {
          bySubagentId.set(key, merged);
        }
      }
      for (const [key, value] of byChildThreadId.entries()) {
        if (value === byChild || value === bySub) {
          byChildThreadId.set(key, merged);
        }
      }
      registerBucketKeys(merged);
      return merged;
    }

    const existing = byChild ?? bySub;
    if (existing !== undefined) {
      if (existing.childThreadId === null && childThreadId !== null) {
        existing.childThreadId = childThreadId;
      }
      if (existing.subagentId.length === 0 && subagentId.length > 0) {
        existing.subagentId = subagentId;
      }
      registerBucketKeys(existing);
      return existing;
    }

    const created: MergeBucket = {
      subagentId,
      owningThreadId: threadId,
      childThreadId,
      telemetry: null,
      summary: null,
      projectionSubagent: null,
      turnItem: null,
    };
    buckets.push(created);
    registerBucketKeys(created);
    return created;
  };

  for (const summary of summaries) {
    if (summary.threadId !== threadId) continue;
    const bucket = getOrCreateBucket(summary.subagentId, summary.childThreadId);
    if (bucket.summary === null || summary.updatedAtMs >= bucket.summary.updatedAtMs) {
      bucket.summary = summary;
    }
  }

  for (const subagent of subagents) {
    if (subagent.threadId !== threadId) continue;
    const bucket = getOrCreateBucket(subagent.id, subagent.childThreadId);
    bucket.projectionSubagent = subagent;
  }
  for (const turnItem of turnItems) {
    const bucket = getOrCreateBucket(turnItem.subagentId, turnItem.childThreadId);
    bucket.turnItem = turnItem;
  }

  for (const entry of telemetry) {
    const bucket = getOrCreateBucket(entry.subagentId, entry.childThreadId);
    if (
      bucket.telemetry === null ||
      entry.updatedAtMs > bucket.telemetry.updatedAtMs ||
      (entry.updatedAtMs === bucket.telemetry.updatedAtMs &&
        entry.childThreadId !== null &&
        bucket.telemetry.childThreadId === null)
    ) {
      bucket.telemetry = entry;
    }
  }

  const drafts = buckets.map((bucket) => {
    const telemetry = bucket.telemetry;
    const summary = bucket.summary;
    const proj = bucket.projectionSubagent;
    const turnItem = bucket.turnItem;

    const childThreadId =
      telemetry?.childThreadId ??
      summary?.childThreadId ??
      proj?.childThreadId ??
      turnItem?.childThreadId ??
      bucket.childThreadId;
    const subagentId = bucket.subagentId;
    const key = childThreadId ?? subagentId;

    const origin: "app_owned" | "provider_native" =
      telemetry?.origin === "provider_native" || telemetry?.origin === "app_owned"
        ? telemetry.origin
        : (summary?.origin ??
          proj?.origin ??
          turnItem?.origin ??
          (childThreadId ? "app_owned" : "provider_native"));

    const runId = proj?.runId ?? summary?.runId ?? turnItem?.runId ?? null;
    const durable =
      proj?.seatIndex !== undefined
        ? proj
        : summary?.seatIndex !== undefined
          ? summary
          : telemetry?.seatIndex !== undefined
            ? telemetry
            : undefined;
    const waveId =
      nonEmptyString(durable?.waveId) ??
      nonEmptyString(telemetry?.waveId) ??
      nonEmptyString(summary?.waveId) ??
      (runId !== null ? `${runId}:wave-1` : "wave-default");

    const projStartedMs = parseIsoMs(proj?.startedAt ?? turnItem?.startedAt);
    const projUpdatedMs = parseIsoMs(proj?.updatedAt ?? turnItem?.updatedAt);
    const projCompletedMs = parseIsoMs(proj?.completedAt ?? turnItem?.completedAt);

    const updatedAtMs = Math.max(
      telemetry?.updatedAtMs ?? 0,
      summary?.updatedAtMs ?? 0,
      projUpdatedMs ?? 0,
    );
    const startedAtMs =
      telemetry?.startedAtMs ?? summary?.startedAtMs ?? projStartedMs ?? updatedAtMs;
    const completedAtMs =
      telemetry?.completedAtMs ?? summary?.completedAtMs ?? projCompletedMs ?? null;

    const durableUpdatedAtMs = Math.max(summary?.updatedAtMs ?? 0, projUpdatedMs ?? 0);
    const durableStatus: WireOrchestrationV2SubagentStatus | null =
      proj !== null && summary !== null
        ? (projUpdatedMs ?? 0) >= summary.updatedAtMs
          ? proj.status
          : summary.status
        : (summary?.status ?? proj?.status ?? null);

    const pauseSource = [
      { source: telemetry, at: telemetry?.updatedAtMs ?? -1 },
      { source: summary, at: summary?.updatedAtMs ?? -1 },
      { source: proj, at: projUpdatedMs ?? -1 },
    ].reduce((best, next) => (next.source !== null && next.at > best.at ? next : best)).source;
    const pauseSourcePaused =
      pauseSource?.workState === "paused" && pauseSource.pause !== undefined;

    let phase: WireSubagentActivityPhase;
    let status: WireOrchestrationV2SubagentStatus;

    if (durableStatus === "rolled_back") {
      status = durableStatus;
      phase = phaseFromStatus(status);
    } else if (telemetry !== null) {
      if (
        durableStatus !== null &&
        durableUpdatedAtMs > telemetry.updatedAtMs &&
        (TERMINAL_STATUSES.has(durableStatus)
          ? !TERMINAL_PHASES.has(telemetry.phase) || telemetry.workState === "paused"
          : telemetry.workState === "paused" || pauseSourcePaused)
      ) {
        status = durableStatus;
        phase = phaseFromStatus(durableStatus);
      } else if (
        pauseSourcePaused &&
        (durableStatus === null ||
          !TERMINAL_STATUSES.has(durableStatus) ||
          durableUpdatedAtMs < telemetry.updatedAtMs)
      ) {
        // Paused telemetry carries phase="interrupted" while the task remains resumable; keep status non-terminal so pause metadata is preserved.
        phase = telemetry.phase;
        status =
          durableStatus !== null && !TERMINAL_STATUSES.has(durableStatus)
            ? durableStatus
            : "waiting";
      } else {
        phase = telemetry.phase;
        if (durableStatus !== null && !TERMINAL_PHASES.has(telemetry.phase)) {
          status = TERMINAL_STATUSES.has(durableStatus)
            ? statusFromPhase(telemetry.phase)
            : durableStatus;
        } else if (
          durableStatus !== null &&
          TERMINAL_PHASES.has(telemetry.phase) &&
          TERMINAL_STATUSES.has(durableStatus)
        ) {
          status = durableStatus;
        } else {
          status = statusFromPhase(telemetry.phase);
        }
      }
    } else if (summary !== null) {
      status = durableStatus ?? summary.status;
      phase =
        proj !== null && (projUpdatedMs ?? 0) > summary.updatedAtMs
          ? phaseFromStatus(proj.status)
          : summary.phase;
    } else if (proj !== null) {
      status = proj.status;
      phase = phaseFromStatus(proj.status);
    } else if (turnItem !== null) {
      status =
        turnItem.status === "completed"
          ? "completed"
          : turnItem.status === "failed"
            ? "failed"
            : turnItem.status === "interrupted"
              ? "interrupted"
              : turnItem.status === "waiting"
                ? "waiting"
                : turnItem.status === "running"
                  ? "running"
                  : "pending";
      phase = phaseFromStatus(status);
    } else {
      status = "pending";
      phase = "starting";
    }

    const pause = pauseSourcePaused && !TERMINAL_STATUSES.has(status) ? pauseSource.pause : null;
    const isActive =
      pause === null &&
      (ACTIVE_PHASES.has(phase) || (!TERMINAL_PHASES.has(phase) && ACTIVE_STATUSES.has(status)));
    const isFailed = pause === null && (FAILED_PHASES.has(phase) || FAILED_STATUSES.has(status));
    const isStopped =
      pause === null && !isFailed && (STOPPED_PHASES.has(phase) || STOPPED_STATUSES.has(status));

    const role = nonEmptyString(telemetry?.role) ?? nonEmptyString(summary?.role) ?? null;
    const rawTitle =
      nonEmptyString(telemetry?.title) ??
      nonEmptyString(summary?.title) ??
      nonEmptyString(proj?.title) ??
      nonEmptyString(turnItem?.title);
    const title = rawTitle ?? role ?? subagentId;

    const providerInstanceId =
      nonEmptyString(telemetry?.providerInstanceId) ??
      nonEmptyString(summary?.providerInstanceId) ??
      nonEmptyString(proj?.providerInstanceId) ??
      nonEmptyString(turnItem?.providerInstanceId) ??
      null;
    const providerDriver =
      nonEmptyString(telemetry?.providerDriver) ??
      nonEmptyString(summary?.driver) ??
      nonEmptyString(proj?.driver) ??
      nonEmptyString(turnItem?.driver) ??
      null;
    const model =
      nonEmptyString(telemetry?.model) ??
      nonEmptyString(summary?.model) ??
      nonEmptyString(proj?.executedModel) ??
      nonEmptyString(proj?.model) ??
      nonEmptyString(proj?.modelSelection?.model) ??
      null;
    const explicitEffort = nonEmptyString(telemetry?.effort) ?? nonEmptyString(summary?.effort);
    const effort =
      explicitEffort !== null ? explicitEffort.toLowerCase() : extractEffort(proj, model, rawTitle);

    const workingSet = telemetry?.workingSet ?? EMPTY_FLEET_INPUT;
    const pendingActions = telemetry?.pendingActions ?? EMPTY_FLEET_INPUT;
    const operatorPendingActions = pendingActions.filter((action) => action.audience !== "parent");
    const pendingActionCount = Math.max(pendingActions.length, summary?.pendingActionCount ?? 0);
    const hasFreshOrParentOnlyTelemetry =
      telemetry !== null &&
      (summary === null ||
        telemetry.updatedAtMs >= summary.updatedAtMs ||
        (pendingActions.length > 0 && operatorPendingActions.length === 0));
    const operatorPendingActionCount = hasFreshOrParentOnlyTelemetry
      ? operatorPendingActions.length
      : Math.max(operatorPendingActions.length, summary?.pendingActionCount ?? 0);

    const failureSummary =
      nonEmptyString(telemetry?.failureSummary) ?? nonEmptyString(summary?.failureSummary) ?? null;
    const failureClass =
      nonEmptyString(telemetry?.failureClass) ?? nonEmptyString(summary?.failureClass) ?? null;

    const rawFullResult =
      (proj !== null && !proj.resultOmitted && nonEmptyString(proj.result) !== null
        ? proj.result
        : null) ??
      (turnItem !== null && !turnItem.resultOmitted && nonEmptyString(turnItem.result) !== null
        ? turnItem.result
        : null);

    const promptPreview =
      nonEmptyString(summary?.promptPreview) ??
      truncatePreview(proj?.prompt ?? turnItem?.prompt) ??
      "";
    const resultPreview =
      nonEmptyString(summary?.resultPreview) ?? truncatePreview(rawFullResult) ?? null;

    const telemetryToolCallCount =
      typeof telemetry?.toolCallCount === "number" && Number.isFinite(telemetry.toolCallCount)
        ? telemetry.toolCallCount
        : 0;
    const summaryToolCallCount =
      typeof summary?.toolCallCount === "number" && Number.isFinite(summary.toolCallCount)
        ? summary.toolCallCount
        : 0;
    const workflowToolCalls =
      typeof proj?.workflow?.toolCalls === "number" && Number.isFinite(proj.workflow.toolCalls)
        ? proj.workflow.toolCalls
        : 0;
    const toolCount = Math.max(
      telemetryToolCallCount,
      summaryToolCallCount,
      workflowToolCalls,
      workingSet.length,
    );

    const nativeSessionId =
      nonEmptyString(telemetry?.nativeSessionId) ??
      nonEmptyString(proj?.nativeTaskRef?.nativeId) ??
      null;

    return {
      key,
      subagentId,
      owningThreadId: threadId,
      childThreadId,
      origin,
      waveId,
      ...(durable?.rosterName === undefined ? {} : { rosterName: durable.rosterName }),
      ...(durable?.seatIndex === undefined ? {} : { seatIndex: durable.seatIndex }),
      waveOrder: startedAtMs,
      runId,
      role,
      title,
      providerInstanceId,
      providerDriver,
      model,
      effort,
      status,
      phase,
      isActive,
      isFailed,
      isStopped,
      isPaused: pause !== null,
      pause,
      activeToolName: telemetry?.activeToolName ?? summary?.activeToolName ?? null,
      currentActivityLabel:
        telemetry?.currentActivityLabel ??
        summary?.currentActivityLabel ??
        truncatePreview(proj?.progress ?? turnItem?.progress) ??
        null,
      latestSnippet:
        telemetry?.latestSnippet ??
        summary?.latestSnippet ??
        truncatePreview(rawFullResult ?? proj?.progress ?? turnItem?.progress) ??
        null,
      planProgress: telemetry?.planProgress ?? summary?.planProgress ?? null,
      workingSet,
      tokenUsage: telemetry?.tokenUsage ?? summary?.tokenUsage ?? null,
      toolCount,
      pendingActions,
      pendingActionCount,
      operatorPendingActions,
      operatorPendingActionCount,
      failureSummary,
      failureClass,
      promptPreview,
      resultPreview,
      fullResult: rawFullResult,
      ...(turnItem?.structuredVerdict === undefined
        ? {}
        : { structuredVerdict: turnItem.structuredVerdict }),
      turnItemId: turnItem?.id ?? null,
      ...(turnItem?.completedAt == null ? {} : { turnItemSettled: true }),
      nativeSessionId,
      startedAtMs,
      updatedAtMs,
      completedAtMs,
    } satisfies FleetAgentEntry;
  });

  const waveOrderById = new Map<string, number>();
  for (const draft of drafts) {
    const candidate = draft.startedAtMs > 0 ? draft.startedAtMs : draft.updatedAtMs;
    const existing = waveOrderById.get(draft.waveId);
    if (existing === undefined || candidate < existing) {
      waveOrderById.set(draft.waveId, candidate);
    }
  }

  return drafts
    .map((draft) => ({
      ...draft,
      waveOrder: waveOrderById.get(draft.waveId) ?? draft.waveOrder,
    }))
    .toSorted((left, right) => {
      if (left.waveOrder !== right.waveOrder) return left.waveOrder - right.waveOrder;
      if (left.waveId !== right.waveId) return left.waveId.localeCompare(right.waveId);
      if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
      return left.key.localeCompare(right.key);
    });
}

function isShellRuntimeRequestOperatorTargeted(
  childShell: WireOrchestrationV2ThreadShell | null | undefined,
  parentPendingCount: number,
): boolean {
  if (!childShell || childShell.pendingRuntimeRequest === null) return false;
  const req = childShell.pendingRuntimeRequest;
  if (Array.isArray(childShell.pendingOperatorActions)) {
    if (childShell.pendingOperatorActions.some((action) => action.id === req.id)) {
      return true;
    }
    const totalCount =
      typeof childShell.pendingOperatorActionCount === "number"
        ? childShell.pendingOperatorActionCount
        : 0;
    if (childShell.pendingOperatorActions.length < totalCount && req.kind !== "user_input") {
      return true;
    }
    return false;
  }
  if (typeof childShell.pendingOperatorActionCount === "number") {
    return childShell.pendingOperatorActionCount > 0;
  }
  if (req.userOnly === true) {
    return true;
  }
  return parentPendingCount === 0;
}

export function countAgentOperatorPendingActions(
  agent: FleetAgentEntry,
  childShell?: WireOrchestrationV2ThreadShell | null,
): number {
  if (!agent.isActive) return 0;
  const shellOperatorActions = childShell?.pendingOperatorActions ?? [];
  const shellOperatorActionCount = Math.max(
    shellOperatorActions.length,
    typeof childShell?.pendingOperatorActionCount === "number"
      ? Math.max(0, childShell.pendingOperatorActionCount)
      : 0,
  );
  const parentPendingCount = agent.pendingActions.filter(
    (action) => action.audience === "parent",
  ).length;
  const shellRuntimeOp = isShellRuntimeRequestOperatorTargeted(childShell, parentPendingCount);
  return Math.max(
    agent.operatorPendingActionCount,
    agent.operatorPendingActions.length,
    shellOperatorActionCount,
    shellRuntimeOp ? 1 : 0,
  );
}

export function doesFleetAgentNeedAttention(
  agent: FleetAgentEntry,
  childShell?: WireOrchestrationV2ThreadShell | null,
): boolean {
  return (
    agent.isFailed || agent.isPaused || countAgentOperatorPendingActions(agent, childShell) > 0
  );
}

export function countFleetAttentionAgents(
  agents: ReadonlyArray<FleetAgentEntry>,
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): number {
  let count = 0;
  for (const agent of agents) {
    const childShell =
      agent.childThreadId !== null ? (threadsById?.[agent.childThreadId] ?? null) : null;
    if (doesFleetAgentNeedAttention(agent, childShell)) {
      count += 1;
    }
  }
  return count;
}

export function groupFleetAgentsByWave(
  agents: ReadonlyArray<FleetAgentEntry>,
  filter: FleetFilterMode = "all",
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
  waveSynthesis?: WireOrchestrationV2ThreadProjection["waveSynthesis"],
): ReadonlyArray<FleetWaveGroup> {
  const resolveChildShell = (agent: FleetAgentEntry): WireOrchestrationV2ThreadShell | null =>
    agent.childThreadId !== null ? (threadsById?.[agent.childThreadId] ?? null) : null;

  const buckets = new Map<string, FleetAgentEntry[]>();
  const synthesisAgents = new Map<string, FleetAgentEntry>();
  for (const agent of agents) {
    if (agent.isSynthesis === true) {
      synthesisAgents.set(agent.waveId, agent);
      continue;
    }
    const existing = buckets.get(agent.waveId);
    if (existing === undefined) {
      buckets.set(agent.waveId, [agent]);
    } else {
      existing.push(agent);
    }
  }

  for (const waveId of Object.keys(waveSynthesis ?? {})) {
    if (!buckets.has(waveId)) buckets.set(waveId, []);
  }
  const chronologicalWaves = [...buckets.entries()]
    .map(([waveId, waveAgents]) => {
      const sortedAgents = waveAgents.toSorted((left, right) => {
        if (
          left.seatIndex !== undefined &&
          right.seatIndex !== undefined &&
          left.seatIndex !== right.seatIndex
        ) {
          return left.seatIndex - right.seatIndex;
        }
        if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
        return left.key.localeCompare(right.key);
      });
      const synthesis = waveSynthesis?.[waveId];
      const synthesisAgent = synthesisAgents.get(waveId);
      let startedAtMs =
        synthesis === undefined ? Number.POSITIVE_INFINITY : Date.parse(synthesis.createdAt);
      let waveOrder = startedAtMs;
      let activeCount = 0;
      let completedCount = 0;
      let failedCount = 0;
      let stoppedCount = 0;
      let pausedCount = 0;
      let needsYouCount = 0;

      for (const agent of sortedAgents) {
        if (agent.startedAtMs < startedAtMs) startedAtMs = agent.startedAtMs;
        if (agent.waveOrder < waveOrder) waveOrder = agent.waveOrder;
        if (agent.isActive) activeCount += 1;
        if (agent.isPaused) pausedCount += 1;
        if (agent.isFailed) {
          failedCount += 1;
        } else if (agent.isStopped) {
          stoppedCount += 1;
        } else if (
          !agent.isActive &&
          (agent.phase === "completed" || agent.status === "completed")
        ) {
          completedCount += 1;
        }
        needsYouCount += countAgentOperatorPendingActions(agent, resolveChildShell(agent));
      }

      return {
        waveId,
        waveOrder: Number.isFinite(waveOrder) ? waveOrder : 0,
        startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : 0,
        allAgents: sortedAgents,
        synthesis,
        synthesisAgent,
        totalCount: synthesis?.seatIndex ?? sortedAgents.length,
        activeCount,
        completedCount,
        failedCount,
        stoppedCount,
        pausedCount,
        needsYouCount,
      };
    })
    .toSorted((left, right) => {
      if (left.waveOrder !== right.waveOrder) return left.waveOrder - right.waveOrder;
      if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
      return left.waveId.localeCompare(right.waveId);
    });

  const numberedWaves: FleetWaveGroup[] = [];
  for (let index = 0; index < chronologicalWaves.length; index += 1) {
    const wave = chronologicalWaves[index]!;
    const waveNumber = index + 1;
    const matches = (agent: FleetAgentEntry) =>
      filter === "active"
        ? agent.isActive
        : filter === "failed"
          ? agent.isFailed
          : filter === "attention"
            ? doesFleetAgentNeedAttention(agent, resolveChildShell(agent))
            : true;
    const filteredAgents = filter === "all" ? wave.allAgents : wave.allAgents.filter(matches);
    const synthesisAgent =
      wave.synthesisAgent !== undefined && matches(wave.synthesisAgent)
        ? wave.synthesisAgent
        : undefined;
    if (filter !== "all" && filteredAgents.length === 0 && synthesisAgent === undefined) continue;

    const rosterName = wave.allAgents[0]?.rosterName;
    numberedWaves.push({
      waveId: wave.waveId,
      label: wave.synthesis?.title ?? rosterName ?? `Wave ${waveNumber}`,
      ...(rosterName === undefined ? {} : { rosterName }),
      waveNumber,
      agents: filteredAgents,
      ...(wave.synthesis === undefined
        ? {}
        : {
            synthesis: {
              ...wave.synthesis,
              ...(synthesisAgent === undefined ? {} : { agent: synthesisAgent }),
            },
          }),
      totalCount: wave.totalCount,
      activeCount: wave.activeCount,
      completedCount: wave.completedCount,
      failedCount: wave.failedCount,
      stoppedCount: wave.stoppedCount,
      pausedCount: wave.pausedCount,
      needsYouCount: wave.needsYouCount,
      startedAtMs: wave.startedAtMs,
    });
  }

  return numberedWaves.toReversed();
}

export function selectActiveChildProviderColors(
  telemetryByKey: Readonly<Record<string, WireSubagentTelemetryEntry>>,
  rootThreadId: string,
): ReadonlyArray<string> {
  const deduped = new Map<string, WireSubagentTelemetryEntry>();

  for (const entry of Object.values(telemetryByKey)) {
    if (entry.origin === "root") continue;
    if (entry.owningThreadId !== rootThreadId && entry.parentThreadId !== rootThreadId) continue;
    if (!ACTIVE_PHASES.has(entry.phase)) continue;
    const canonicalKey = entry.childThreadId ?? entry.subagentId;
    const existing = deduped.get(canonicalKey);
    if (existing === undefined || entry.updatedAtMs >= existing.updatedAtMs) {
      deduped.set(canonicalKey, entry);
    }
  }

  return [...deduped.values()]
    .toSorted((left, right) => {
      if (left.startedAtMs !== right.startedAtMs) return left.startedAtMs - right.startedAtMs;
      return left.key.localeCompare(right.key);
    })
    .slice(0, MAX_ARM_SEGMENTS)
    .map(
      (entry) =>
        resolveProviderVisualMeta(entry.providerDriver || entry.providerInstanceId).colorVar,
    );
}

const DELEGATION_LAUNCH_TOOL_REGEX = /(?:^|[._:/-])delegate_task$/i;
const DELEGATION_FOLLOWUP_TOOL_REGEX =
  /(?:^|[.:/-]|__|mcp_[a-z0-9-]+_)(?:task_status|task_cancel|hobotnica_thread_wait)$/i;
const CAPABILITIES_LOOKUP_TOOL_REGEX = /(?:^|[._:/-])orchestrator_capabilities$/i;
const FOLDABLE_LAUNCH_STATUSES = new Set<string>(["completed", "running", "pending"]);
const DELEGATED_TASK_ID_KEYS = [
  "taskId",
  "childThreadId",
  "threadId",
  "subagentId",
  "childNodeId",
] as const;
const MAX_DELEGATION_OUTPUT_DEPTH = 6;

export interface DelegationWaveLookups {
  readonly waveBySubagentId: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByChildThreadId?: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByRunId?: ReadonlyMap<string, FleetWaveGroup | null>;
  readonly ambiguousRunIds?: ReadonlySet<string>;
}

export function isDelegationLaunchToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem {
  return (
    item.type === "dynamic_tool" &&
    typeof item.toolName === "string" &&
    DELEGATION_LAUNCH_TOOL_REGEX.test(item.toolName.trim())
  );
}

export function isCapabilitiesLookupToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem {
  return (
    item.type === "dynamic_tool" &&
    typeof item.toolName === "string" &&
    CAPABILITIES_LOOKUP_TOOL_REGEX.test(item.toolName.trim())
  );
}

export function extractDelegatedTaskIds(output: unknown): ReadonlyArray<string> {
  const ids = new Set<string>();
  const visited = new WeakSet<object>();

  const walk = (value: unknown, depth: number): void => {
    if (value === null || value === undefined || depth > MAX_DELEGATION_OUTPUT_DEPTH) {
      return;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          walk(JSON.parse(trimmed) as unknown, depth + 1);
        } catch {
          // Malformed or truncated JSON strings never throw.
        }
      }
      return;
    }
    if (typeof value !== "object") {
      return;
    }
    if (visited.has(value)) {
      return;
    }
    visited.add(value);

    if (Array.isArray(value)) {
      for (const entry of value) {
        walk(entry, depth + 1);
      }
      return;
    }

    const record = value as Readonly<Record<string, unknown>>;
    for (const key of DELEGATED_TASK_ID_KEYS) {
      const candidate = record[key];
      if (typeof candidate === "string") {
        const cleaned = candidate.trim();
        if (cleaned.length > 0) {
          ids.add(cleaned);
        }
      }
    }
    for (const entry of Object.values(record)) {
      if (entry !== null && (typeof entry === "object" || typeof entry === "string")) {
        walk(entry, depth + 1);
      }
    }
  };

  walk(output, 0);
  return [...ids];
}

export function buildDelegationWaveLookups(
  waves: ReadonlyArray<FleetWaveGroup>,
): DelegationWaveLookups {
  const waveBySubagentId = new Map<string, FleetWaveGroup>();
  const waveByChildThreadId = new Map<string, FleetWaveGroup>();
  const waveByRunId = new Map<string, FleetWaveGroup | null>();
  const ambiguousRunIds = new Set<string>();

  for (const wave of waves) {
    const agents =
      wave.synthesis?.agent === undefined ? wave.agents : [...wave.agents, wave.synthesis.agent];
    for (const agent of agents) {
      waveBySubagentId.set(agent.subagentId, wave);
      if (agent.childThreadId !== null) {
        waveByChildThreadId.set(agent.childThreadId, wave);
      }
      const runId = nonEmptyString(agent.runId);
      if (runId !== null) {
        const existing = waveByRunId.get(runId);
        if (existing === undefined) {
          waveByRunId.set(runId, wave);
        } else if (existing !== null && existing.waveId !== wave.waveId) {
          waveByRunId.set(runId, null);
          ambiguousRunIds.add(runId);
        }
      }
    }
  }

  return {
    waveBySubagentId,
    waveByChildThreadId,
    waveByRunId,
    ambiguousRunIds,
  };
}

export function isDelegationFollowupToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem {
  return (
    item.type === "dynamic_tool" &&
    typeof item.toolName === "string" &&
    DELEGATION_FOLLOWUP_TOOL_REGEX.test(item.toolName.trim())
  );
}

function matchCandidateIdsToUniqueWave(
  candidateIds: ReadonlyArray<string>,
  lookups: DelegationWaveLookups,
): FleetWaveGroup | null {
  const matchedWaves = new Map<string, FleetWaveGroup>();
  for (const id of candidateIds) {
    const bySubagent = lookups.waveBySubagentId.get(id);
    if (bySubagent !== undefined) {
      matchedWaves.set(bySubagent.waveId, bySubagent);
    }
    const byChildThread = lookups.waveByChildThreadId?.get(id);
    if (byChildThread !== undefined) {
      matchedWaves.set(byChildThread.waveId, byChildThread);
    }
  }
  if (matchedWaves.size !== 1) {
    return null;
  }
  return [...matchedWaves.values()][0] ?? null;
}

export function matchDelegationToolToWave(
  item: WireOrchestrationV2TurnItem,
  lookups: DelegationWaveLookups,
): FleetWaveGroup | null {
  if (item.type !== "dynamic_tool" || typeof item.toolName !== "string") return null;
  if (extractHtmlRenderMeta(item.output) !== null || extractSentMessage(item.output) !== null) {
    return null;
  }

  const normalizedToolName = item.toolName.trim();
  if (DELEGATION_LAUNCH_TOOL_REGEX.test(normalizedToolName)) {
    if (!FOLDABLE_LAUNCH_STATUSES.has(item.status)) return null;

    const outputIds = extractDelegatedTaskIds(item.output);
    if (outputIds.length > 0) {
      return matchCandidateIdsToUniqueWave(outputIds, lookups);
    }

    const inputIds = extractDelegatedTaskIds(item.input);
    if (inputIds.length > 0) {
      const matched = matchCandidateIdsToUniqueWave(inputIds, lookups);
      if (matched !== null) return matched;
    }

    const runId = nonEmptyString(item.runId);
    if (runId === null || lookups.ambiguousRunIds?.has(runId)) {
      return null;
    }
    return lookups.waveByRunId?.get(runId) ?? null;
  }

  if (DELEGATION_FOLLOWUP_TOOL_REGEX.test(normalizedToolName)) {
    if (item.status !== "completed") return null;
    const targetIds = [
      ...new Set([...extractDelegatedTaskIds(item.input), ...extractDelegatedTaskIds(item.output)]),
    ];
    if (targetIds.length === 0) return null;
    return matchCandidateIdsToUniqueWave(targetIds, lookups);
  }

  return null;
}

export function resolveCompareCandidateKeys(
  agents: ReadonlyArray<FleetAgentEntry>,
  pinnedKeys: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (agents.length === 0) return [];

  const byKey = new Map<string, FleetAgentEntry>();
  for (const agent of agents) {
    if (!agent.isSynthesis) byKey.set(agent.key, agent);
  }

  const validPinnedKeys: string[] = [];
  const seenPinned = new Set<string>();
  for (const key of pinnedKeys) {
    if (seenPinned.has(key) || !byKey.has(key)) continue;
    seenPinned.add(key);
    validPinnedKeys.push(key);
  }

  if (validPinnedKeys.length >= 2) {
    return validPinnedKeys;
  }

  const waves = groupFleetAgentsByWave(agents, "all");
  const latestWaveAgents = waves[0]?.agents ?? EMPTY_FLEET_AGENTS;

  if (validPinnedKeys.length === 1) {
    const pinnedKey = validPinnedKeys[0]!;
    const pinnedAgent = byKey.get(pinnedKey)!;
    const pinnedWave = waves.find((wave) => wave.waveId === pinnedAgent.waveId);
    const ordered: string[] = [pinnedKey];
    const included = new Set<string>([pinnedKey]);

    const appendAgents = (source: ReadonlyArray<FleetAgentEntry>) => {
      for (const candidate of source) {
        if (included.has(candidate.key)) continue;
        included.add(candidate.key);
        ordered.push(candidate.key);
      }
    };

    if (pinnedWave !== undefined) {
      appendAgents(pinnedWave.agents);
    }
    if (ordered.length < 2) {
      appendAgents(latestWaveAgents);
    }
    if (ordered.length < 2) {
      appendAgents(waves.flatMap((wave) => wave.agents));
    }
    return ordered;
  }

  if (latestWaveAgents.length >= 2 || agents.length < 2) {
    return latestWaveAgents.map((agent) => agent.key);
  }

  const ordered: string[] = [];
  const included = new Set<string>();
  for (const wave of waves) {
    for (const agent of wave.agents) {
      if (included.has(agent.key)) continue;
      included.add(agent.key);
      ordered.push(agent.key);
    }
  }
  return ordered;
}

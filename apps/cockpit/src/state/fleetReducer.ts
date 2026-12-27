import { rootSession } from "./chatWorkspace.ts";
import type {
  WireDelegatedTaskPause,
  WireDelegatedVerdict,
  WireOrchestrationV2DynamicToolTurnItem,
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentStatus,
  WireOrchestrationV2SubagentSummary,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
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
import {
  compareDelegatedTaskObservations,
  decodeDelegatedTaskLifecycle,
  isDelegatedTaskObservationPaused,
  observeDelegatedTaskLifecycle,
} from "@hobotnica/shared/delegatedTaskLifecycle";

import { extractHtmlRenderMeta, extractSentMessage } from "./cockpitHelpers.ts";
import type { CockpitStoreState } from "./cockpitStore.ts";
import { getProjectionTurnItemTypeKey } from "./orchestrationV2Projection.ts";
import { EFFORT_OPTION_IDS } from "@hobotnica/shared/wireConstants";
import { nonEmptyString, parseIsoMs, truncatePreview } from "./valueHelpers.ts";

export type FleetFilterMode = "active" | "all" | "failed" | "attention";

export interface FleetAgentEntry {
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
  readonly awaitingAdmission?: boolean;
  readonly isActive: boolean;
  readonly isFailed: boolean;
  readonly isStopped: boolean;
  readonly isPaused: boolean;
  readonly pause: WireDelegatedTaskPause | null;
  readonly cancellationReason?: WireOrchestrationV2Subagent["cancellationReason"];
  readonly executionTimeoutMs?: number;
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
  /** `fullResult` is a prefix cut for transport; `getTurnItem` returns more of it. */
  readonly fullResultTruncated?: true;
  readonly structuredVerdict?: WireDelegatedVerdict;
  readonly turnItemId: string | null;
  readonly turnItemSettled?: boolean;
  readonly nativeSessionId: string | null;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
  /** The child's checkout result (branch, commits, dirty files, diff stat) once it settles. */
  readonly workspace?: WireOrchestrationV2Subagent["workspace"];
  /** Last provider-turn activity the seat reported; feeds flatline detection. */
  readonly lastTurnActivityAtMs?: number | null;
  /** From the child thread shell via `selectThreadFleet`; absent when zero. */
  readonly pendingBackgroundTasks?: number;
  /** From the child thread shell via `selectThreadFleet`; absent when false. */
  readonly blockedOnThreadWait?: boolean;
  /** From the child thread shell via `selectThreadFleet`; absent when zero. */
  readonly activeSubagentCount?: number;
}

export interface FleetWaveGroup {
  readonly waveId: string;
  readonly label: string;
  readonly rosterName?: string;
  readonly waveNumber: number;
  readonly agents: ReadonlyArray<FleetAgentEntry>;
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

export function isShellRuntimeRequestOperatorTargeted(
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

function isTerminalStatus(
  status: WireOrchestrationV2SubagentStatus,
  origin: "app_owned" | "provider_native",
): boolean {
  return TERMINAL_STATUSES.has(status) || (origin === "provider_native" && status === "idle");
}

function phaseFromStatus(
  status: WireOrchestrationV2SubagentStatus,
  origin?: "app_owned" | "provider_native",
): WireSubagentActivityPhase {
  switch (status) {
    case "idle":
      return origin === "provider_native" ? "completed" : "starting";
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
        EFFORT_OPTION_IDS.has(option.id) &&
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
  childThreadId: string | null;
  telemetry: WireSubagentTelemetryEntry | null;
  summary: WireOrchestrationV2SubagentSummary | null;
  projectionSubagent: WireOrchestrationV2Subagent | null;
  turnItem: WireOrchestrationV2SubagentTurnItem | null;
}

export function selectDelegatedTaskObservation(
  telemetry: WireSubagentTelemetryEntry | null | undefined,
  summary: WireOrchestrationV2SubagentSummary | null | undefined,
  projection: WireOrchestrationV2Subagent | null | undefined,
) {
  if (summary?.lifecycle === undefined && telemetry?.lifecycle === undefined) return null;

  // At equal task timestamps, settlement wins, then projection, telemetry, and page.
  const wire =
    telemetry?.lifecycle !== undefined &&
    compareDelegatedTaskObservations(telemetry.lifecycle, summary?.lifecycle) >= 0
      ? telemetry
      : summary;
  if (projection?.origin === "app_owned") {
    const atMs = parseIsoMs(projection.updatedAt);
    const lifecycle =
      atMs === null
        ? undefined
        : observeDelegatedTaskLifecycle(decodeDelegatedTaskLifecycle(projection), atMs);
    if (
      lifecycle !== undefined &&
      compareDelegatedTaskObservations(lifecycle, wire?.lifecycle) >= 0
    ) {
      return { lifecycle, source: projection };
    }
  }
  return wire?.lifecycle === undefined ? null : { lifecycle: wire.lifecycle, source: wire };
}

const EMPTY_FLEET_INPUT: readonly never[] = [];
const EMPTY_FLEET_AGENTS: ReadonlyArray<FleetAgentEntry> = [];
const EMPTY_FLEET_WAVES: ReadonlyArray<FleetWaveGroup> = [];

export function findFleetTask(
  entries: ReadonlyArray<FleetAgentEntry>,
  taskId: string | null | undefined,
  childThreadId: string | null | undefined,
): FleetAgentEntry | undefined {
  const task =
    entries.find((entry) => entry.subagentId === taskId) ??
    entries.find((entry) => entry.key === taskId);
  if (task !== undefined || childThreadId == null) return task;
  let latest: FleetAgentEntry | undefined;
  for (const entry of entries) {
    if (
      entry.childThreadId === childThreadId &&
      (latest === undefined || entry.startedAtMs > latest.startedAtMs)
    )
      latest = entry;
  }
  return latest;
}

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
  FleetInputs & { readonly agents: ReadonlyArray<FleetAgentEntry> }
>();
type FleetBySummaries = WeakMap<FleetInputs["summaries"], ReadonlyArray<FleetAgentEntry>>;
const fleetByVersion = new WeakMap<
  TelemetryByKey,
  {
    projected: WeakMap<WireOrchestrationV2ThreadProjection, FleetBySummaries>;
    unprojected: Map<string, FleetBySummaries>;
  }
>();

export function resetFleetReducerCachesForTest(): void {
  fleetByThread.clear();
}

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
  const previous = fleetByThread.get(threadId);
  let agents: ReadonlyArray<FleetAgentEntry>;
  if (
    previous !== undefined &&
    previous.summaries === summaries &&
    previous.subagents === subagents &&
    shallow(previous.telemetry, telemetry) &&
    shallow(previous.turnItems, turnItems)
  ) {
    agents = previous.agents;
  } else {
    const previousByKey = new Map(previous?.agents.map((agent) => [agent.key, agent]));
    const next = deriveFleetAgents(threadId, { telemetry, summaries, subagents, turnItems }).map(
      (agent) => {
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
    if (isDelegatedTaskObservationPaused(entry)) ids.add(entry.owningThreadId);
  }
  pausedParentIdsByTelemetry.set(telemetryByKey, ids);
  return ids;
}

export function hasPausedDelegatedTask(
  state: Pick<
    CockpitStoreState,
    "activeThread" | "subagentTelemetryByKey" | "threadSubagentsByThreadId"
  > & { readonly rootThreadsById?: CockpitStoreState["rootThreadsById"] | undefined },
  threadId: string,
): boolean {
  if (
    state.activeThread.projection?.thread.id === threadId ||
    state.rootThreadsById?.[threadId]?.projection ||
    state.threadSubagentsByThreadId[threadId]?.entries.length
  ) {
    return selectThreadFleet(state, threadId).some((task) => task.isPaused);
  }
  return selectPausedTaskParentThreadIds(state.subagentTelemetryByKey).has(threadId);
}

type ShellThreadsById = Readonly<Record<string, WireOrchestrationV2ThreadShell>>;

const childShellSignals = new WeakMap<
  ReadonlyArray<FleetAgentEntry>,
  {
    readonly shells: WeakSet<ShellThreadsById>;
    readonly signature: string;
    readonly agents: ReadonlyArray<FleetAgentEntry>;
  }
>();

const seatsWithSignals = new WeakMap<
  FleetAgentEntry,
  { readonly signature: string; readonly agent: FleetAgentEntry }
>();

/**
 * Copies each child thread's pending background tasks and thread-wait block onto its seat. The
 * result keeps the input's identity while no seat carries a signal, and stays stable per signature.
 */
function attachChildShellSignals(
  agents: ReadonlyArray<FleetAgentEntry>,
  threadsById: ShellThreadsById | undefined,
): ReadonlyArray<FleetAgentEntry> {
  if (threadsById === undefined || agents.length === 0) return agents;
  const cached = childShellSignals.get(agents);
  if (cached?.shells.has(threadsById)) return cached.agents;
  const signals = agents.map((agent) => {
    const child = agent.childThreadId === null ? undefined : threadsById[agent.childThreadId];
    return {
      pending: child?.pendingBackgroundTasks?.length ?? 0,
      blocked: child?.blockedOnThreadWait === true,
      children: child?.activeSubagentCount ?? 0,
    };
  });
  const seatSignatures = signals.map(
    ({ pending, blocked, children }) => `${pending}${blocked ? "w" : ""}:${children}`,
  );
  const signature = seatSignatures.join();
  if (cached?.signature === signature) {
    cached.shells.add(threadsById);
    return cached.agents;
  }
  const enriched = signals.every(
    ({ pending, blocked, children }) => pending === 0 && !blocked && children === 0,
  )
    ? agents
    : agents.map((agent, index) => {
        const { pending, blocked, children } = signals[index]!;
        if (pending === 0 && !blocked && children === 0) return agent;
        const seatSignature = seatSignatures[index]!;
        const previous = seatsWithSignals.get(agent);
        if (previous?.signature === seatSignature) return previous.agent;
        const next: FleetAgentEntry = {
          ...agent,
          ...(pending === 0 ? {} : { pendingBackgroundTasks: pending }),
          ...(blocked ? { blockedOnThreadWait: true } : {}),
          ...(children === 0 ? {} : { activeSubagentCount: children }),
        };
        seatsWithSignals.set(agent, { signature: seatSignature, agent: next });
        return next;
      });
  childShellSignals.set(agents, {
    shells: new WeakSet([threadsById]),
    signature,
    agents: enriched,
  });
  return enriched;
}

export function selectThreadFleet(
  state: Pick<
    CockpitStoreState,
    "activeThread" | "subagentTelemetryByKey" | "threadSubagentsByThreadId"
  > & {
    readonly rootThreadsById?: CockpitStoreState["rootThreadsById"] | undefined;
    readonly shell?: { readonly threadsById: ShellThreadsById };
  },
  threadId: string | null,
): ReadonlyArray<FleetAgentEntry> {
  return threadId === null
    ? EMPTY_FLEET_AGENTS
    : attachChildShellSignals(
        selectFleetAgentsForThread({
          threadId,
          telemetryByKey: state.subagentTelemetryByKey,
          summaries: state.threadSubagentsByThreadId[threadId]?.entries ?? EMPTY_FLEET_INPUT,
          projection: rootSession(state, threadId).projection,
        }),
        state.shell?.threadsById,
      );
}

function deriveFleetAgents(
  threadId: string,
  { telemetry, summaries, subagents, turnItems }: FleetInputs,
): ReadonlyArray<FleetAgentEntry> {
  const bySubagentId = new Map<string, MergeBucket>();
  const byChildThreadId = new Map<string, Set<MergeBucket>>();
  const getOrCreateBucket = (subagentId: string, childThreadId: string | null): MergeBucket => {
    const bucket = bySubagentId.get(subagentId) ?? {
      subagentId,
      childThreadId,
      telemetry: null,
      summary: null,
      projectionSubagent: null,
      turnItem: null,
    };
    bySubagentId.set(subagentId, bucket);
    bucket.childThreadId ??= childThreadId;
    if (bucket.childThreadId !== null) {
      const siblings = byChildThreadId.get(bucket.childThreadId);
      if (siblings === undefined) byChildThreadId.set(bucket.childThreadId, new Set([bucket]));
      else siblings.add(bucket);
    }
    return bucket;
  };

  for (const summary of summaries) {
    if (summary.threadId !== threadId) continue;
    const bucket = getOrCreateBucket(summary.subagentId, summary.childThreadId);
    if (
      bucket.summary === null ||
      (summary.lifecycle || bucket.summary.lifecycle
        ? compareDelegatedTaskObservations(summary.lifecycle, bucket.summary.lifecycle) >= 0
        : summary.updatedAtMs >= bucket.summary.updatedAtMs)
    ) {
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
    const placeholder = entry.lifecycle === undefined && entry.subagentId === entry.childThreadId;
    const siblings = placeholder ? byChildThreadId.get(entry.subagentId) : undefined;
    const bucket =
      (siblings?.size === 1 && !bySubagentId.has(entry.subagentId)
        ? siblings.values().next().value
        : undefined) ?? getOrCreateBucket(entry.subagentId, entry.childThreadId);
    const previous = bucket.telemetry;
    if (previous === null) {
      bucket.telemetry = entry;
      continue;
    }
    const binding = Number(entry.childThreadId !== null) - Number(previous.childThreadId !== null);
    const order =
      entry.lifecycle || previous.lifecycle
        ? compareDelegatedTaskObservations(entry.lifecycle, previous.lifecycle) ||
          binding ||
          entry.key.localeCompare(previous.key)
        : entry.updatedAtMs - previous.updatedAtMs || binding;
    if (order > 0) {
      bucket.telemetry = entry;
    }
  }

  // Older pages could name an alias before the turn item bound the projected task.
  for (const [childThreadId, siblings] of byChildThreadId) {
    if (siblings.size !== 2) continue;
    const [first, second] = siblings;
    if (first === undefined || second === undefined) continue;
    const bound = first.projectionSubagent === null ? second : first;
    const alias = bound === first ? second : first;
    if (
      bound.projectionSubagent?.childThreadId === null &&
      bound.turnItem?.childThreadId === childThreadId &&
      alias.projectionSubagent === null &&
      alias.turnItem === null &&
      alias.summary?.runId === bound.projectionSubagent.runId &&
      [alias.summary, alias.telemetry, bound.summary, bound.telemetry].every(
        (row) => !row?.lifecycle,
      )
    ) {
      bound.summary ??= alias.summary;
      bound.telemetry ??= alias.telemetry;
      bySubagentId.delete(alias.subagentId);
      siblings.delete(alias);
    }
  }

  const drafts = [...bySubagentId.values()].map((bucket) => {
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
    const key =
      childThreadId !== null && byChildThreadId.get(childThreadId)?.size === 1
        ? childThreadId
        : subagentId;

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
    const observation = selectDelegatedTaskObservation(telemetry, summary, proj);
    const completedAtMs =
      observation === null
        ? (telemetry?.completedAtMs ?? summary?.completedAtMs ?? projCompletedMs)
        : "completedAtMs" in observation.source
          ? observation.source.completedAtMs
          : projCompletedMs;

    const durableUpdatedAtMs = Math.max(summary?.updatedAtMs ?? 0, projUpdatedMs ?? 0);
    const durableSource =
      proj !== null && summary !== null
        ? (projUpdatedMs ?? 0) >= summary.updatedAtMs
          ? proj
          : summary
        : (summary ?? proj);
    const durableStatus: WireOrchestrationV2SubagentStatus | null = durableSource?.status ?? null;

    const pauseSource = [
      { source: telemetry, at: telemetry?.updatedAtMs ?? -1 },
      { source: summary, at: summary?.updatedAtMs ?? -1 },
      { source: proj, at: projUpdatedMs ?? -1 },
    ].reduce((best, next) => (next.source !== null && next.at > best.at ? next : best)).source;
    const pauseSourcePaused =
      pauseSource?.workState === "paused" && pauseSource.pause !== undefined;

    let phase: WireSubagentActivityPhase;
    let status: WireOrchestrationV2SubagentStatus;
    let statusSource:
      | WireOrchestrationV2Subagent
      | WireOrchestrationV2SubagentSummary
      | WireSubagentTelemetryEntry
      | null = null;

    let pause: WireDelegatedTaskPause | null = null;
    if (observation !== null) {
      const { lifecycle, source } = observation;
      statusSource = source;
      if (lifecycle.phase === "settled") {
        const observedStatus = "status" in source ? source.status : statusFromPhase(source.phase);
        status =
          lifecycle.outcome ??
          (isTerminalStatus(observedStatus, origin) ? observedStatus : "interrupted");
        phase = phaseFromStatus(status, origin);
      } else if (lifecycle.phase === "paused") {
        status = "waiting";
        phase = "interrupted";
        pause = source.pause ?? null;
      } else {
        const activityPhase = telemetry?.phase ?? summary?.phase;
        status = lifecycle.phase === "pending" ? "pending" : "running";
        phase =
          activityPhase !== undefined && ACTIVE_PHASES.has(activityPhase)
            ? activityPhase
            : phaseFromStatus(status, origin);
      }
    } else if (durableStatus === "rolled_back") {
      status = durableStatus;
      phase = phaseFromStatus(status, origin);
      statusSource = durableSource;
    } else if (telemetry !== null) {
      if (
        durableStatus !== null &&
        durableUpdatedAtMs > telemetry.updatedAtMs &&
        (isTerminalStatus(durableStatus, origin)
          ? !TERMINAL_PHASES.has(telemetry.phase) || telemetry.workState === "paused"
          : TERMINAL_PHASES.has(telemetry.phase) ||
            telemetry.workState === "paused" ||
            pauseSourcePaused)
      ) {
        status = durableStatus;
        phase = phaseFromStatus(durableStatus, origin);
        statusSource = durableSource;
      } else if (
        pauseSourcePaused &&
        (durableStatus === null ||
          !isTerminalStatus(durableStatus, origin) ||
          durableUpdatedAtMs < telemetry.updatedAtMs)
      ) {
        // Paused telemetry carries phase="interrupted" while the task remains resumable; keep status non-terminal so pause metadata is preserved.
        phase = telemetry.phase;
        status =
          durableStatus !== null && !isTerminalStatus(durableStatus, origin)
            ? durableStatus
            : "waiting";
        statusSource = pauseSource;
      } else {
        phase = telemetry.phase;
        if (durableStatus !== null && !TERMINAL_PHASES.has(telemetry.phase)) {
          const telemetryWins = isTerminalStatus(durableStatus, origin);
          status = telemetryWins ? statusFromPhase(telemetry.phase) : durableStatus;
          statusSource =
            telemetryWins || telemetry.updatedAtMs > durableUpdatedAtMs ? telemetry : durableSource;
        } else if (
          durableStatus !== null &&
          TERMINAL_PHASES.has(telemetry.phase) &&
          isTerminalStatus(durableStatus, origin)
        ) {
          status = durableStatus;
          statusSource = durableUpdatedAtMs >= telemetry.updatedAtMs ? durableSource : telemetry;
        } else {
          status = statusFromPhase(telemetry.phase);
          statusSource = telemetry;
        }
      }
    } else if (summary !== null) {
      status = durableStatus ?? summary.status;
      phase =
        proj !== null && (projUpdatedMs ?? 0) > summary.updatedAtMs
          ? phaseFromStatus(proj.status, origin)
          : isTerminalStatus(status, origin) && !TERMINAL_PHASES.has(summary.phase)
            ? phaseFromStatus(status, origin)
            : summary.phase;
      statusSource = durableSource;
    } else if (proj !== null) {
      status = proj.status;
      phase = phaseFromStatus(proj.status, origin);
      statusSource = proj;
    } else if (turnItem !== null) {
      status =
        turnItem.status === "completed"
          ? "completed"
          : turnItem.status === "idle"
            ? "idle"
            : turnItem.status === "failed"
              ? "failed"
              : turnItem.status === "interrupted"
                ? "interrupted"
                : turnItem.status === "waiting"
                  ? "waiting"
                  : turnItem.status === "running"
                    ? "running"
                    : "pending";
      phase = phaseFromStatus(status, origin);
    } else {
      status = "pending";
      phase = "starting";
    }

    if (observation === null && pauseSourcePaused && !isTerminalStatus(status, origin)) {
      pause = pauseSource.pause;
    }
    const isPaused =
      observation === null ? pause !== null : observation.lifecycle.phase === "paused";
    const awaitingAdmission =
      !isPaused &&
      phase === "starting" &&
      !isTerminalStatus(status, origin) &&
      (telemetry !== null && (summary === null || telemetry.updatedAtMs >= summary.updatedAtMs)
        ? telemetry.awaitingAdmission === true
        : summary?.awaitingAdmission === true);
    const isActive =
      !isPaused &&
      (ACTIVE_PHASES.has(phase) || (!TERMINAL_PHASES.has(phase) && ACTIVE_STATUSES.has(status)));
    const isFailed = !isPaused && (FAILED_PHASES.has(phase) || FAILED_STATUSES.has(status));
    const isStopped =
      !isPaused && !isFailed && (STOPPED_PHASES.has(phase) || STOPPED_STATUSES.has(status));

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

    const resultSource = [proj, turnItem].find(
      (source) => source && !source.resultOmitted && nonEmptyString(source.result) !== null,
    );
    const rawFullResult = resultSource?.result ?? null;

    const promptPreview =
      nonEmptyString(summary?.promptPreview) ??
      truncatePreview(proj?.prompt ?? turnItem?.prompt, PREVIEW_MAX_CHARS) ??
      "";
    const resultPreview =
      nonEmptyString(summary?.resultPreview) ??
      truncatePreview(rawFullResult, PREVIEW_MAX_CHARS) ??
      null;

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
    const cancellationReason = statusSource?.cancellationReason;
    const executionTimeoutMs =
      proj?.executionTimeoutMs ?? summary?.executionTimeoutMs ?? telemetry?.executionTimeoutMs;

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
      ...(awaitingAdmission ? { awaitingAdmission: true } : {}),
      isActive,
      isFailed,
      isStopped,
      isPaused,
      pause,
      ...(cancellationReason === undefined ? {} : { cancellationReason }),
      ...(executionTimeoutMs === undefined ? {} : { executionTimeoutMs }),
      activeToolName: telemetry?.activeToolName ?? summary?.activeToolName ?? null,
      currentActivityLabel:
        telemetry?.currentActivityLabel ??
        summary?.currentActivityLabel ??
        truncatePreview(proj?.progress ?? turnItem?.progress, PREVIEW_MAX_CHARS) ??
        null,
      latestSnippet:
        telemetry?.latestSnippet ??
        summary?.latestSnippet ??
        truncatePreview(rawFullResult ?? proj?.progress ?? turnItem?.progress, PREVIEW_MAX_CHARS) ??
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
      ...(resultSource?.resultTruncated ? { fullResultTruncated: true as const } : {}),
      ...(turnItem?.structuredVerdict === undefined
        ? {}
        : { structuredVerdict: turnItem.structuredVerdict }),
      turnItemId: turnItem?.id ?? null,
      ...(turnItem?.completedAt == null ? {} : { turnItemSettled: true }),
      nativeSessionId,
      startedAtMs,
      updatedAtMs,
      completedAtMs,
      ...(proj?.workspace === undefined ? {} : { workspace: proj.workspace }),
      ...(telemetry?.lastTurnActivityAtMs === undefined
        ? {}
        : { lastTurnActivityAtMs: telemetry.lastTurnActivityAtMs }),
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

// Callers group the same seats with different filters and shells, so each keeps its own version.
const MAX_REUSED_VERSIONS = 6;
const wavesByFirstSeat = new WeakMap<FleetAgentEntry, FleetWaveGroup[]>();
// Groups survive across fleet updates. Keying a list by one of them would retain older lists.
const waveListsByAgents = new WeakMap<
  ReadonlyArray<FleetAgentEntry>,
  ReadonlyArray<FleetWaveGroup>[]
>();

function reuseVersion<K extends object, V>(
  cache: WeakMap<K, V[]>,
  key: K,
  next: V,
  same: (previous: V, next: V) => boolean,
): V {
  const versions = cache.get(key);
  if (versions === undefined) {
    cache.set(key, [next]);
    return next;
  }
  const existing = versions.find((version) => same(version, next));
  if (existing !== undefined) return existing;
  versions.push(next);
  if (versions.length > MAX_REUSED_VERSIONS) versions.shift();
  return next;
}

function sameWaveGroup(previous: FleetWaveGroup, next: FleetWaveGroup): boolean {
  return (
    shallow(previous.agents, next.agents) && shallow({ ...previous, agents: next.agents }, next)
  );
}

/** Unchanged waves, and an unchanged list of them, keep their identity across calls. */
export function groupFleetAgentsByWave(
  agents: ReadonlyArray<FleetAgentEntry>,
  filter: FleetFilterMode = "all",
  threadsById?: Readonly<Record<string, WireOrchestrationV2ThreadShell>>,
): ReadonlyArray<FleetWaveGroup> {
  if (agents.length === 0) return EMPTY_FLEET_WAVES;
  const resolveChildShell = (agent: FleetAgentEntry): WireOrchestrationV2ThreadShell | null =>
    agent.childThreadId !== null ? (threadsById?.[agent.childThreadId] ?? null) : null;

  const buckets = new Map<string, FleetAgentEntry[]>();
  for (const agent of agents) {
    const existing = buckets.get(agent.waveId);
    if (existing === undefined) {
      buckets.set(agent.waveId, [agent]);
    } else {
      existing.push(agent);
    }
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
      let startedAtMs = Number.POSITIVE_INFINITY;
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
          (agent.phase === "completed" ||
            agent.status === "completed" ||
            (agent.origin === "provider_native" && agent.status === "idle"))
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
        totalCount: sortedAgents.length,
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
    if (filter !== "all" && filteredAgents.length === 0) continue;

    const rosterName = wave.allAgents[0]?.rosterName;
    const group: FleetWaveGroup = {
      waveId: wave.waveId,
      label: rosterName ?? `Wave ${waveNumber}`,
      ...(rosterName === undefined ? {} : { rosterName }),
      waveNumber,
      agents: filteredAgents,
      totalCount: wave.totalCount,
      activeCount: wave.activeCount,
      completedCount: wave.completedCount,
      failedCount: wave.failedCount,
      stoppedCount: wave.stoppedCount,
      pausedCount: wave.pausedCount,
      needsYouCount: wave.needsYouCount,
      startedAtMs: wave.startedAtMs,
    };
    numberedWaves.push(reuseVersion(wavesByFirstSeat, filteredAgents[0]!, group, sameWaveGroup));
  }

  if (numberedWaves.length === 0) return EMPTY_FLEET_WAVES;
  const newestFirst = numberedWaves.toReversed();
  return reuseVersion(waveListsByAgents, agents, newestFirst, shallow);
}

const DELEGATION_LAUNCH_TOOL_REGEX = /(?:^|[._:/-])delegate_(task|wave)$/i;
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
  readonly waveById: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveBySubagentId: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByChildThreadId?: ReadonlyMap<string, FleetWaveGroup>;
  readonly waveByRunId?: ReadonlyMap<string, FleetWaveGroup | null>;
  readonly ambiguousRunIds?: ReadonlySet<string>;
}

export function isDelegationLaunchToolItem(
  item: WireOrchestrationV2TurnItem,
): item is WireOrchestrationV2DynamicToolTurnItem & { readonly toolName: string } {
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
  const waveById = new Map<string, FleetWaveGroup>();
  const waveBySubagentId = new Map<string, FleetWaveGroup>();
  const waveByChildThreadId = new Map<string, FleetWaveGroup>();
  const waveByRunId = new Map<string, FleetWaveGroup | null>();
  const ambiguousRunIds = new Set<string>();

  for (const wave of waves) {
    waveById.set(wave.waveId, wave);
    for (const agent of wave.agents) {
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
    waveById,
    waveBySubagentId,
    waveByChildThreadId,
    waveByRunId,
    ambiguousRunIds,
  };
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
  const launch = DELEGATION_LAUNCH_TOOL_REGEX.exec(normalizedToolName);
  const output = typeof item.output === "object" ? item.output : null;
  if (output && "isError" in output && output.isError === true) return null;
  const waveId =
    output && "waveId" in output && typeof output.waveId === "string" ? output.waveId : null;
  if (launch) {
    if (!FOLDABLE_LAUNCH_STATUSES.has(item.status)) return null;
    // Several waves may start in one run. Only a confirmed wave ID identifies a batch launch.
    if (launch[1]?.toLowerCase() === "wave") {
      return waveId === null ? null : (lookups.waveById.get(waveId) ?? null);
    }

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
    if (waveId !== null) return lookups.waveById.get(waveId) ?? null;
    const input = item.input;
    if (typeof input === "object" && input !== null) {
      if ("waveId" in input && typeof input.waveId === "string")
        return lookups.waveById.get(input.waveId) ?? null;
      if ("taskIds" in input && Array.isArray(input.taskIds)) {
        const [first] = input.taskIds;
        const wave = typeof first === "string" ? lookups.waveBySubagentId.get(first) : undefined;
        return wave &&
          input.taskIds.every(
            (id: unknown) => typeof id === "string" && lookups.waveBySubagentId.get(id) === wave,
          )
          ? wave
          : null;
      }
    }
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
  for (const agent of agents) byKey.set(agent.key, agent);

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

  // When the latest wave is a single follow-up seat, default to the latest multi-seat wave
  // (preferring review/verdict-bearing waves) instead of sweeping in unrelated helper waves.
  const multiSeatWaves = waves.filter((wave) => wave.agents.length >= 2);
  if (multiSeatWaves.length > 0) {
    const preferredReviewWave = multiSeatWaves.find((wave) =>
      wave.agents.some((agent) => agent.role === "review" || agent.structuredVerdict !== undefined),
    );
    const selectedWave = preferredReviewWave ?? multiSeatWaves[0]!;
    return selectedWave.agents.map((agent) => agent.key);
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

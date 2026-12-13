import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerSettings,
  WireTeamRoster,
  WireTeamRosterSeat,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { CockpitStoreState } from "../../state/cockpitStore.ts";
import { selectThreadFleet, type FleetAgentEntry } from "../../state/fleetReducer.ts";
import {
  resolveProviderIdentityMeta,
  selectProviderQuotaWindows,
  type QuotaMicroBarWindow,
} from "../../state/providerOptions.ts";
import {
  isListedOrchestratorThread,
  isLiveShellThread,
  isThreadSettled,
} from "../../state/shellReducer.ts";
import { parseIsoMs } from "../../state/valueHelpers.ts";

/* Pure Neural Grid model: provider sources, owning root consumers and the routes between them. */

export type GridSourceKind = "instance" | "missing" | "inherited" | "unknown";
export type GridAttribution = "exact" | "inferred" | "missing" | "unknown";

export interface GridSourceRef {
  readonly key: string;
  readonly attribution: GridAttribution;
}

export interface GridSource {
  readonly key: string;
  readonly kind: GridSourceKind;
  readonly provider: WireProviderStatus | null;
  /** Reported instance id for instance and missing sources. */
  readonly instanceId: string | null;
  readonly label: string;
  readonly colorVar: string;
}

const UNKNOWN_SOURCE_KEY = "unknown";
const INHERITED_SOURCE_KEY = "inherited";

export const instanceSourceKey = (instanceId: string) => `instance:${instanceId}`;
const missingSourceKey = (instanceId: string) => `missing:${instanceId}`;

/**
 * Instance id first. A driver-only report is inferred only when exactly one configured
 * instance runs that driver; zero or several candidates land in the visible unknown bucket.
 * An explicit id that no configured provider reports keeps that id as a missing source.
 */
export function resolveSourceRef(
  providers: ReadonlyArray<Pick<WireProviderStatus, "instanceId" | "driver">>,
  instanceId: string | null | undefined,
  driver: string | null | undefined,
): GridSourceRef {
  if (instanceId) {
    return providers.some((provider) => provider.instanceId === instanceId)
      ? { key: instanceSourceKey(instanceId), attribution: "exact" }
      : { key: missingSourceKey(instanceId), attribution: "missing" };
  }
  const candidates = driver ? providers.filter((provider) => provider.driver === driver) : [];
  return candidates.length === 1
    ? { key: instanceSourceKey(candidates[0]!.instanceId), attribution: "inferred" }
    : { key: UNKNOWN_SOURCE_KEY, attribution: "unknown" };
}

export function sourceFromKey(
  key: string,
  providers: ReadonlyArray<WireProviderStatus>,
): GridSource {
  if (key.startsWith("instance:")) {
    const instanceId = key.slice("instance:".length);
    const provider = providers.find((entry) => entry.instanceId === instanceId) ?? null;
    const meta = resolveProviderIdentityMeta(provider?.driver ?? null, instanceId);
    return {
      key,
      kind: "instance",
      provider,
      instanceId,
      label:
        provider?.displayName ??
        (meta.key === "custom" || provider === null ? instanceId : meta.label),
      colorVar: meta.colorVar,
    };
  }
  if (key.startsWith("missing:")) {
    const instanceId = key.slice("missing:".length);
    return {
      key,
      kind: "missing",
      provider: null,
      instanceId,
      label: instanceId,
      colorVar: "var(--status-failed)",
    };
  }
  if (key === INHERITED_SOURCE_KEY) {
    return {
      key,
      kind: "inherited",
      provider: null,
      instanceId: null,
      label: "Inherited",
      colorVar: "var(--ink-muted)",
    };
  }
  return {
    key: UNKNOWN_SOURCE_KEY,
    kind: "unknown",
    provider: null,
    instanceId: null,
    label: "Unknown provider",
    colorVar: "var(--ink-muted)",
  };
}

export interface GridSeat {
  readonly agent: FleetAgentEntry;
  readonly source: GridSourceRef;
  readonly paused: boolean;
  readonly pending: number;
}

export interface GridConsumer {
  readonly threadId: string;
  readonly thread: WireOrchestrationV2ThreadShell | null;
  readonly title: string;
  readonly projectId: string | null;
  readonly projectTitle: string;
  /** Present while the root itself has a run or is limited. */
  readonly root: GridSourceRef | null;
  readonly rootRunning: boolean;
  readonly limited: boolean;
  readonly seats: ReadonlyArray<GridSeat>;
  readonly activeSeatCount: number;
  readonly pausedSeatCount: number;
  readonly pending: number;
  readonly updatedAtMs: number;
}

export interface GridEdge {
  readonly sourceKey: string;
  readonly consumerId: string;
  readonly root: boolean;
  readonly active: number;
  readonly paused: number;
  readonly limited: boolean;
}

export interface GridSourceLoad {
  readonly roots: number;
  readonly activeSeats: number;
  readonly pausedSeats: number;
  readonly pending: number;
  readonly limitedRoots: number;
  readonly inferredSeats: number;
}

export interface GridWorkload {
  readonly consumers: ReadonlyArray<GridConsumer>;
  readonly edges: ReadonlyArray<GridEdge>;
  /** Keys of sources that only exist because something reported them (missing or unknown). */
  readonly extraSourceKeys: ReadonlyArray<string>;
  readonly loadBySource: ReadonlyMap<string, GridSourceLoad>;
  readonly totals: {
    readonly roots: number;
    readonly activeSeats: number;
    readonly pausedSeats: number;
    readonly pending: number;
    readonly limited: number;
  };
}

export type GridWorkloadState = Pick<
  CockpitStoreState,
  "shell" | "activeThread" | "subagentTelemetryByKey" | "threadSubagentsByThreadId" | "providers"
>;

const EMPTY_LOAD: GridSourceLoad = {
  roots: 0,
  activeSeats: 0,
  pausedSeats: 0,
  pending: 0,
  limitedRoots: 0,
  inferredSeats: 0,
};

function isLimitedRoot(thread: WireOrchestrationV2ThreadShell | null): boolean {
  return thread?.status === "failed" && thread.lastErrorClass === "usage_limit";
}

function ownPending(thread: WireOrchestrationV2ThreadShell | null): number {
  if (thread === null) return 0;
  return Math.max(
    thread.pendingOperatorActions?.length ?? 0,
    thread.pendingOperatorActionCount ?? 0,
  );
}

/**
 * Live consumers in scope: listed, unsettled roots with a run, a limit, pending requests or
 * live child seats, plus telemetry owners the shell has not loaded yet (global scope only).
 */
export function selectGridWorkload(
  state: GridWorkloadState,
  projectId: string | null,
): GridWorkload {
  const { providers } = state;
  const threadsById = state.shell.threadsById;
  const candidateIds = new Set<string>();
  for (const thread of Object.values(threadsById)) {
    if (!isLiveShellThread(thread) || !isListedOrchestratorThread(thread)) continue;
    if (projectId !== null && thread.projectId !== projectId) continue;
    if (isThreadSettled(thread) && !isLimitedRoot(thread)) continue;
    candidateIds.add(thread.id);
  }
  if (projectId === null) {
    for (const entry of Object.values(state.subagentTelemetryByKey)) {
      if (entry.origin !== "root" && threadsById[entry.owningThreadId] === undefined) {
        candidateIds.add(entry.owningThreadId);
      }
    }
  }

  const consumers: GridConsumer[] = [];
  for (const threadId of candidateIds) {
    const thread = threadsById[threadId] ?? null;
    const seats = selectThreadFleet(state, threadId)
      .filter((agent) => agent.isActive || agent.isPaused)
      .map((agent) => ({
        agent,
        source: resolveSourceRef(providers, agent.providerInstanceId, agent.providerDriver),
        paused: agent.isPaused,
        pending: agent.operatorPendingActionCount,
      }));
    const limited = isLimitedRoot(thread);
    const rootRunning = thread?.activeRunId != null;
    const rootPending = ownPending(thread);
    if (seats.length === 0 && !limited && !rootRunning && rootPending === 0) continue;
    const project = thread === null ? null : (state.shell.projectsById[thread.projectId] ?? null);
    consumers.push({
      threadId,
      thread,
      title: thread?.title ?? threadId,
      projectId: thread?.projectId ?? null,
      projectTitle: project?.title ?? (thread === null ? "Unloaded thread" : thread.projectId),
      root:
        thread !== null && (rootRunning || limited)
          ? resolveSourceRef(providers, thread.providerInstanceId, null)
          : null,
      rootRunning,
      limited,
      seats,
      activeSeatCount: seats.filter((seat) => !seat.paused).length,
      pausedSeatCount: seats.filter((seat) => seat.paused).length,
      pending: rootPending + seats.reduce((total, seat) => total + seat.pending, 0),
      updatedAtMs: parseIsoMs(thread?.updatedAt) ?? 0,
    });
  }
  consumers.sort(
    (left, right) =>
      Number(right.limited) - Number(left.limited) ||
      right.pending - left.pending ||
      right.seats.length - left.seats.length ||
      right.updatedAtMs - left.updatedAtMs ||
      left.threadId.localeCompare(right.threadId),
  );

  const edgeMap = new Map<string, GridEdge>();
  const load = new Map<string, GridSourceLoad>();
  const bump = (key: string, patch: Partial<GridSourceLoad>) => {
    const current = load.get(key) ?? EMPTY_LOAD;
    load.set(key, {
      roots: current.roots + (patch.roots ?? 0),
      activeSeats: current.activeSeats + (patch.activeSeats ?? 0),
      pausedSeats: current.pausedSeats + (patch.pausedSeats ?? 0),
      pending: current.pending + (patch.pending ?? 0),
      limitedRoots: current.limitedRoots + (patch.limitedRoots ?? 0),
      inferredSeats: current.inferredSeats + (patch.inferredSeats ?? 0),
    });
  };
  const edgeFor = (sourceKey: string, consumerId: string) => {
    const id = `${sourceKey}\u0000${consumerId}`;
    const edge = edgeMap.get(id) ?? {
      sourceKey,
      consumerId,
      root: false,
      active: 0,
      paused: 0,
      limited: false,
    };
    return { id, edge };
  };
  for (const consumer of consumers) {
    if (consumer.root !== null) {
      const { id, edge } = edgeFor(consumer.root.key, consumer.threadId);
      edgeMap.set(id, { ...edge, root: true, limited: consumer.limited });
      bump(consumer.root.key, {
        roots: 1,
        limitedRoots: consumer.limited ? 1 : 0,
        pending: ownPending(consumer.thread),
      });
    }
    for (const seat of consumer.seats) {
      const { id, edge } = edgeFor(seat.source.key, consumer.threadId);
      edgeMap.set(id, {
        ...edge,
        active: edge.active + (seat.paused ? 0 : 1),
        paused: edge.paused + (seat.paused ? 1 : 0),
      });
      bump(seat.source.key, {
        activeSeats: seat.paused ? 0 : 1,
        pausedSeats: seat.paused ? 1 : 0,
        pending: seat.pending,
        inferredSeats: seat.source.attribution === "inferred" ? 1 : 0,
      });
    }
  }
  const known = new Set(providers.map((provider) => instanceSourceKey(provider.instanceId)));
  const extraSourceKeys = [...load.keys()]
    .filter((key) => !known.has(key))
    .toSorted((left, right) =>
      left === UNKNOWN_SOURCE_KEY
        ? 1
        : right === UNKNOWN_SOURCE_KEY
          ? -1
          : left.localeCompare(right),
    );
  return {
    consumers,
    edges: [...edgeMap.values()],
    extraSourceKeys,
    loadBySource: load,
    totals: {
      roots: consumers.filter((consumer) => consumer.root !== null).length,
      activeSeats: consumers.reduce((total, consumer) => total + consumer.activeSeatCount, 0),
      pausedSeats: consumers.reduce((total, consumer) => total + consumer.pausedSeatCount, 0),
      pending: consumers.reduce((total, consumer) => total + consumer.pending, 0),
      limited: consumers.filter((consumer) => consumer.limited).length,
    },
  };
}

export function sourceLoad(workload: GridWorkload, key: string): GridSourceLoad {
  return workload.loadBySource.get(key) ?? EMPTY_LOAD;
}

export type QuotaReadoutState =
  | "reported"
  | "limited"
  | "unknown"
  | "unauthenticated"
  | "refresh-failed"
  | "unsupported";

export interface QuotaReadout {
  readonly state: QuotaReadoutState;
  readonly word: string;
  readonly windows: ReadonlyArray<QuotaMicroBarWindow>;
  readonly tightest: QuotaMicroBarWindow | null;
  readonly checkedAt: string | null;
  /** The provider's last probe failed while older windows are still shown. */
  readonly lastProbeFailed: boolean;
}

const QUOTA_WORD: Readonly<Record<QuotaReadoutState, string>> = {
  reported: "Reported",
  limited: "Limited",
  unknown: "Quota unknown",
  unauthenticated: "Not authenticated",
  "refresh-failed": "Refresh failed",
  unsupported: "Not reported by this CLI",
};

export function tightestQuotaWindow(
  windows: ReadonlyArray<QuotaMicroBarWindow>,
): QuotaMicroBarWindow | null {
  let tightest: QuotaMicroBarWindow | null = null;
  for (const window of windows) {
    if (tightest === null || window.remainingPercent < tightest.remainingPercent) tightest = window;
  }
  return tightest;
}

export function readQuota(provider: WireProviderStatus | null): QuotaReadout {
  const windows = selectProviderQuotaWindows(provider);
  const tightest = tightestQuotaWindow(windows);
  const limits = provider?.usageLimits;
  const state: QuotaReadoutState =
    provider?.auth.status === "unauthenticated"
      ? "unauthenticated"
      : tightest !== null
        ? tightest.remainingPercent <= 0
          ? "limited"
          : "reported"
        : limits?.unavailable?.reason === "probeFailed" || limits?.lastProbeFailed === true
          ? "refresh-failed"
          : limits?.unavailable?.reason === "unsupported"
            ? "unsupported"
            : "unknown";
  return {
    state,
    word: QUOTA_WORD[state],
    windows,
    tightest,
    checkedAt: limits?.checkedAt ?? null,
    lastProbeFailed: limits?.lastProbeFailed === true && windows.length > 0,
  };
}

export function formatAge(fromIso: string | null, nowMs: number): string | null {
  const fromMs = parseIsoMs(fromIso);
  if (fromMs === null) return null;
  const minutes = Math.max(0, Math.floor((nowMs - fromMs) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

export type PlanWarningKind =
  | "missing"
  | "disabled"
  | "unauthenticated"
  | "model-unknown"
  | "low-quota"
  | "quota-unknown"
  | "shared-checkout"
  | "inherited"
  | "ambiguous";

export interface PlanWarning {
  readonly kind: PlanWarningKind;
  readonly sourceKey: string;
  readonly slotId: string;
  readonly message: string;
  /** Blocking issues need a fix before a draft; notes are informational. */
  readonly level: "check" | "note";
}

export interface PlannedSlot {
  readonly slotId: string;
  readonly index: number;
  readonly label: string;
  readonly count: number;
  readonly source: GridSourceRef;
  readonly modelLabel: string;
  readonly modelKnown: boolean | null;
  readonly access: string;
  readonly readOnly: boolean;
  readonly isolation: "worktree" | "shared" | "default";
  /** Expanded seat positions, 1-based across the roster. */
  readonly firstPosition: number;
  readonly firstWaveCount: number;
  readonly laterCount: number;
  readonly seat: WireTeamRosterSeat;
}

export interface RosterPlan {
  readonly slots: ReadonlyArray<PlannedSlot>;
  readonly totalSeats: number;
  readonly firstWave: number;
  readonly later: number;
  readonly maxParallel: number | null;
  readonly bySource: ReadonlyMap<string, number>;
  readonly warnings: ReadonlyArray<PlanWarning>;
}

function seatAccess(seat: WireTeamRosterSeat): {
  readonly label: string;
  readonly readOnly: boolean;
} {
  if (seat.interactionMode === "plan") return { label: "Read only", readOnly: true };
  const mode = seat.runtimeMode;
  if (mode === undefined || mode === "inherit")
    return { label: "Inherited access", readOnly: false };
  if (mode === "full-access") return { label: "Full access", readOnly: false };
  return { label: mode.replace(/-/gu, " "), readOnly: false };
}

/** Expands counts in slot order; the first `maxParallel` seats launch together, the rest wait. */
export function planRoster(
  roster: WireTeamRoster,
  providers: ReadonlyArray<WireProviderStatus>,
): RosterPlan {
  const total = roster.seats.reduce((sum, seat) => sum + Math.max(0, seat.count ?? 1), 0);
  const maxParallel =
    typeof roster.maxParallel === "number" && roster.maxParallel > 0 ? roster.maxParallel : null;
  const firstWaveTotal = maxParallel === null ? total : Math.min(total, maxParallel);
  const bySource = new Map<string, number>();
  const warnings: PlanWarning[] = [];
  let position = 1;
  const slots = roster.seats.map((seat, index): PlannedSlot => {
    const count = Math.max(0, seat.count ?? 1);
    const target = seat.target;
    const inherits = target?.providerInstanceId === undefined && target?.driverKind === undefined;
    const source: GridSourceRef = inherits
      ? { key: INHERITED_SOURCE_KEY, attribution: "unknown" }
      : resolveSourceRef(providers, target?.providerInstanceId, target?.driverKind);
    const provider =
      source.key.startsWith("instance:") && !inherits
        ? (providers.find((entry) => instanceSourceKey(entry.instanceId) === source.key) ?? null)
        : null;
    const model = target?.model;
    const modelEntry =
      model === undefined ? undefined : provider?.models.find((entry) => entry.slug === model);
    const modelKnown =
      model === undefined || provider === null || provider.models.length === 0
        ? null
        : modelEntry !== undefined;
    const access = seatAccess(seat);
    const firstWaveCount = Math.max(0, Math.min(count, firstWaveTotal - (position - 1)));
    const slot: PlannedSlot = {
      slotId: seat.id,
      index,
      label: seat.label ?? `Seat ${index + 1}`,
      count,
      source,
      modelLabel: model === undefined ? "Default model" : (modelEntry?.name ?? model),
      modelKnown,
      access: access.label,
      readOnly: access.readOnly,
      isolation: seat.isolation ?? "default",
      firstPosition: position,
      firstWaveCount,
      laterCount: count - firstWaveCount,
      seat,
    };
    position += count;
    bySource.set(source.key, (bySource.get(source.key) ?? 0) + count);
    const warn = (kind: PlanWarningKind, message: string, level: PlanWarning["level"] = "check") =>
      warnings.push({ kind, sourceKey: source.key, slotId: seat.id, message, level });
    if (inherits) {
      warn("inherited", `${slot.label} inherits the launching thread's provider`, "note");
    } else if (source.attribution === "missing") {
      warn(
        "missing",
        `${slot.label} targets ${target?.providerInstanceId}, which is not configured`,
      );
    } else if (source.attribution === "unknown") {
      warn(
        "ambiguous",
        `${slot.label} names driver ${target?.driverKind} without a single matching instance`,
      );
    }
    if (provider !== null) {
      const name = provider.displayName ?? provider.instanceId;
      if (modelKnown === false) warn("model-unknown", `${name} does not list model ${model}`);
      if (!provider.enabled || provider.status === "disabled") {
        warn("disabled", `${name} is disabled`);
      } else if (provider.auth.status === "unauthenticated") {
        warn("unauthenticated", `${name} is not authenticated`);
      } else {
        const quota = readQuota(provider);
        if (quota.tightest !== null && quota.tightest.isWarning) {
          warn(
            "low-quota",
            `${name} has ${Math.round(quota.tightest.remainingPercent)}% left in its ${quota.tightest.label} window`,
          );
        } else if (quota.tightest === null) {
          warn("quota-unknown", `${name} has no reported quota`, "note");
        }
      }
    }
    if (seat.isolation === "shared" && !access.readOnly) {
      warn("shared-checkout", `${slot.label} writes in a shared checkout`);
    }
    return slot;
  });
  return {
    slots,
    totalSeats: total,
    firstWave: firstWaveTotal,
    later: total - firstWaveTotal,
    maxParallel,
    bySource,
    warnings: dedupeWarnings(warnings),
  };
}

/** Provider-level warnings repeat for every slot on that provider; keep the first. */
function dedupeWarnings(warnings: ReadonlyArray<PlanWarning>): ReadonlyArray<PlanWarning> {
  const seen = new Set<string>();
  return warnings.filter((warning) => {
    const key = warning.message;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Per-source seat deltas between the saved roster and a local draft, sorted by source key. */
export function diffPlans(
  before: RosterPlan,
  after: RosterPlan,
): ReadonlyArray<{ readonly sourceKey: string; readonly before: number; readonly after: number }> {
  const keys = new Set([...before.bySource.keys(), ...after.bySource.keys()]);
  return [...keys]
    .toSorted()
    .map((sourceKey) => ({
      sourceKey,
      before: before.bySource.get(sourceKey) ?? 0,
      after: after.bySource.get(sourceKey) ?? 0,
    }))
    .filter((entry) => entry.before !== entry.after);
}

export const ROUTE_VIEW_WIDTH = 240;
/** Viewbox units per row; CSS scales rows uniformly so endpoints stay aligned. */
export const ROUTE_ROW_UNITS = 88;
const ROUTE_FAN = 10;

export interface RouteSpec {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly count: number;
}

export interface PlacedRoute extends RouteSpec {
  readonly d: string;
  readonly width: number;
}

/** Capped width scale so one huge fleet cannot swallow the bundle. */
export function routeWidth(count: number): number {
  return Math.round((1 + Math.min(Math.max(count, 1), 6) * 1.45) * 100) / 100;
}

/** Fans routes sharing an endpoint around the row centre, ordered by the far endpoint. */
export function placeRoutes(routes: ReadonlyArray<RouteSpec>): ReadonlyArray<PlacedRoute> {
  const fanOffset = (key: (route: RouteSpec) => number, far: (route: RouteSpec) => number) => {
    const groups = new Map<number, RouteSpec[]>();
    for (const route of routes) groups.set(key(route), [...(groups.get(key(route)) ?? []), route]);
    const offsets = new Map<string, number>();
    for (const group of groups.values()) {
      const ordered = group.toSorted(
        (left, right) => far(left) - far(right) || left.id.localeCompare(right.id),
      );
      const spread = Math.min(ROUTE_FAN, (ROUTE_ROW_UNITS * 0.6) / Math.max(1, ordered.length));
      ordered.forEach((route, index) =>
        offsets.set(route.id, (index - (ordered.length - 1) / 2) * spread),
      );
    }
    return offsets;
  };
  const fromOffsets = fanOffset(
    (route) => route.from,
    (route) => route.to,
  );
  const toOffsets = fanOffset(
    (route) => route.to,
    (route) => route.from,
  );
  const centre = (row: number) => row * ROUTE_ROW_UNITS + ROUTE_ROW_UNITS / 2;
  return routes.map((route) => {
    const y = Math.round((centre(route.from) + (fromOffsets.get(route.id) ?? 0)) * 100) / 100;
    const z = Math.round((centre(route.to) + (toOffsets.get(route.id) ?? 0)) * 100) / 100;
    const w = ROUTE_VIEW_WIDTH;
    return {
      ...route,
      width: routeWidth(route.count),
      d: `M0 ${y} H16 C${w * 0.47} ${y} ${w * 0.53} ${z} ${w - 16} ${z} H${w}`,
    };
  });
}

/** Default selection first, then the quota failover chain, each instance ranked once. */
export function settingsFailoverRank(
  settings: WireServerSettings | null,
): ReadonlyMap<string, number> {
  const ranks = new Map<string, number>();
  const chain = [
    settings?.defaultModelSelection?.instanceId,
    ...(settings?.quotaFailoverChain ?? []).map((selection) => selection.instanceId),
  ];
  for (const instanceId of chain) {
    if (instanceId !== undefined && !ranks.has(instanceId)) ranks.set(instanceId, ranks.size);
  }
  return ranks;
}

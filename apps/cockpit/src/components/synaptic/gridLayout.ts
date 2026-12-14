import type {
  WireModelSelection,
  WireProviderStatus,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { usageWindowsForModel } from "@hobotnica/shared/usageWindows";
import type { CockpitRpcConnectionState } from "../../wire/rpcClient.ts";
import {
  dedupeWarnings,
  type GridConsumer,
  type GridSource,
  type GridWorkload,
  instanceSourceKey,
  providerShortCodes,
  type RosterPlan,
} from "./gridWorkload.ts";
import { assessProviderCapacity, type MeshHealth } from "./providerCapacity.ts";

/* Neural Grid board layout policy: destination folding, orthogonal HTTP 429 failover chain,
   mission x provider routing matrix, and live roster fit classification. */

/** Beyond this many live threads, rows fold by project and the sortable thread index opens. */
export const MAX_VISIBLE_ENDPOINTS = 8;

/** Sources with a live root or seat in scope. */
export function liveEngagedKeys(workload: GridWorkload): ReadonlySet<string> {
  return new Set(
    [...workload.loadBySource]
      .filter(([, load]) => load.roots + load.activeSeats + load.pausedSeats > 0)
      .map(([key]) => key),
  );
}

/** Planned sources in order of first use. */
export function planSourceOrder(plan: RosterPlan | null): ReadonlyArray<string> {
  const keys: string[] = [];
  for (const slot of plan?.slots ?? []) {
    if (slot.count > 0 && !keys.includes(slot.source.key)) keys.push(slot.source.key);
  }
  return keys;
}

export interface DestRow {
  readonly key: string;
  readonly kind: "consumer" | "project";
  readonly title: string;
  readonly subtitle: string;
  readonly consumers: ReadonlyArray<GridConsumer>;
}

const UNLOADED_PROJECT = "\u0000unloaded";

const plural = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`;

/** One row per thread while they fit; beyond that, one row per project in consumer order. */
export function buildDestRows(consumers: ReadonlyArray<GridConsumer>): {
  readonly rows: ReadonlyArray<DestRow>;
  readonly aggregated: boolean;
} {
  if (consumers.length <= MAX_VISIBLE_ENDPOINTS) {
    return {
      aggregated: false,
      rows: consumers.map((consumer) => ({
        key: consumer.threadId,
        kind: "consumer",
        title: consumer.title,
        subtitle: consumer.projectTitle,
        consumers: [consumer],
      })),
    };
  }
  const groups = new Map<string, GridConsumer[]>();
  for (const consumer of consumers) {
    const key = consumer.projectId ?? UNLOADED_PROJECT;
    groups.set(key, [...(groups.get(key) ?? []), consumer]);
  }
  return {
    aggregated: true,
    rows: [...groups.entries()].map(([key, members]) => ({
      key,
      kind: "project",
      title: members[0]!.projectTitle,
      subtitle: plural(members.length, "thread"),
      consumers: members,
    })),
  };
}

export interface FailoverChainEntry {
  readonly provider: WireProviderStatus;
  readonly health: MeshHealth;
  readonly chainRank: number | null;
  readonly inFailoverChain: boolean;
  readonly refreshError?: string | null;
}

export type NativeFailoverHeadroom = "available" | "exhausted" | "unknown";

export interface FailoverHop<TEntry extends FailoverChainEntry = FailoverChainEntry> {
  /** Unique key per ordered model selection (preserves same-instance model fallbacks). */
  readonly key: string;
  /** 1-based position in the failover order (#1 primary, #2+ failover). */
  readonly rank: number;
  readonly entry: TEntry;
  readonly sourceKey: string;
  readonly model: string | null;
  readonly modelLabel: string | null;
  /** True when the same provider instance appears more than once in the chain. */
  readonly showModel: boolean;
  readonly inFailoverChain: boolean;
  readonly label: string;
  readonly shortCode: string;
  readonly colorVar: string;
  readonly healthy: boolean;
  readonly exhausted: boolean;
  readonly low: boolean;
  readonly isPrepaid: boolean;
  readonly tightestPercent: number | null;
  readonly nativeHeadroom: NativeFailoverHeadroom;
  /** True only when the CLI is healthy with no refresh failure and available native headroom. */
  readonly canCatchAutoFailover: boolean;
  /** True when the server failover policy links this hop to the immediately following hop. */
  readonly linkedToNext: boolean;
  /** 1-based rank of the downstream hop projected to catch 429 spillover when this hop is exhausted. */
  readonly spilloverTargetRank: number | null;
  readonly spilloverTargetLabel: string | null;
  /** 1-based rank of an exhausted upstream hop configured to spill over into this hop on 429. */
  readonly catchingFromRank: number | null;
  readonly activeInChain: boolean;
}

/**
 * Mirrors server `usageHeadroom`: automatic 429 failover requires live native provider usage
 * windows (never unknown, refresh-failed, expired, or display-only Caelestia dashboard readings).
 */
function nativeModelHeadroom(
  provider: WireProviderStatus,
  now: number,
  model?: string,
): NativeFailoverHeadroom {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable || limits.lastProbeFailed) return "unknown";
  if (limits.zeroSpendCap) return "exhausted";
  const windows = usageWindowsForModel(limits.windows, provider, model);
  if (
    windows.some((window) => {
      const reset = window.resetsAt !== undefined ? Date.parse(window.resetsAt) : Number.NaN;
      return window.usedPercent >= 100 && (!Number.isFinite(reset) || reset > now);
    })
  ) {
    return "exhausted";
  }
  return windows.some((window) => window.usedPercent < 100) &&
    windows.every((window) => {
      if (window.resetsAt === undefined) return true;
      const reset = Date.parse(window.resetsAt);
      return Number.isFinite(reset) && reset > now;
    })
    ? "available"
    : "unknown";
}

function hasDistinctSameInstanceWindow(
  provider: WireProviderStatus,
  sourceModel: string | null,
  targetModel: string | null,
  now: number,
): boolean {
  if (sourceModel === targetModel || targetModel === null) return false;
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable || limits.lastProbeFailed) return false;
  const sourceWindows = usageWindowsForModel(limits.windows, provider, sourceModel ?? undefined);
  return sourceWindows.some(
    (window) =>
      window.modelIds !== undefined &&
      !window.modelIds.includes(targetModel) &&
      (window.resetsAt === undefined || Date.parse(window.resetsAt) > now),
  );
}

interface OrderedSelection {
  readonly selection: WireModelSelection;
  readonly inFailoverChain: boolean;
}

function orderedFailoverSelections(
  settings: WireServerSettings | null,
): ReadonlyArray<OrderedSelection> {
  if (settings === null) return [];
  const list: OrderedSelection[] = [];
  const indexByKey = new Map<string, number>();
  const push = (selection: WireModelSelection | null | undefined, inFailoverChain: boolean) => {
    if (selection == null) return;
    const key = `${selection.instanceId}\u0000${selection.model}`;
    const existing = indexByKey.get(key);
    if (existing !== undefined) {
      if (inFailoverChain && !list[existing]!.inFailoverChain) {
        list[existing] = { selection: list[existing]!.selection, inFailoverChain: true };
      }
      return;
    }
    indexByKey.set(key, list.length);
    list.push({ selection, inFailoverChain });
  };
  push(settings.defaultModelSelection, false);
  for (const entry of settings.quotaFailoverChain ?? []) {
    push(entry, true);
  }
  return list;
}

function isHopLinked<TEntry extends FailoverChainEntry>(
  from: { readonly entry: TEntry; readonly model: string | null },
  to: { readonly entry: TEntry; readonly model: string | null; readonly inFailoverChain: boolean },
  mode: WireServerSettings["quotaFailoverMode"],
): boolean {
  if (mode === "manual") return false;
  if (from.entry.health !== "ok" || to.entry.health !== "ok") return false;
  if (!to.inFailoverChain) return false;
  if (mode === "same-driver" && from.entry.provider.driver !== to.entry.provider.driver) {
    return false;
  }
  if (from.entry.provider.instanceId === to.entry.provider.instanceId && from.model === to.model) {
    return false;
  }
  return true;
}

/**
 * Builds the ordered HTTP 429 failover chain directly from configured model selections,
 * independently of any unsaved roster draft. Preserves same-instance model fallbacks and requires
 * available native headroom before projecting a hop as a configured automatic 429 target.
 */
export function buildFailoverChain<TEntry extends FailoverChainEntry>({
  entries,
  settings,
  now,
  connectionState,
  sourcesByKey,
  shortCodes,
}: {
  readonly entries: ReadonlyArray<TEntry>;
  readonly settings: WireServerSettings | null;
  readonly now: number;
  readonly connectionState: CockpitRpcConnectionState;
  readonly sourcesByKey: ReadonlyMap<string, GridSource>;
  readonly shortCodes: ReadonlyMap<string, string>;
}): ReadonlyArray<FailoverHop<TEntry>> {
  const mode = settings?.quotaFailoverMode ?? "manual";
  const entryByInstance = new Map(entries.map((entry) => [entry.provider.instanceId, entry]));
  const ordered = orderedFailoverSelections(settings).flatMap(({ selection, inFailoverChain }) => {
    const entry = entryByInstance.get(selection.instanceId);
    return entry === undefined ? [] : [{ entry, selection, inFailoverChain }];
  });

  const instanceCounts = new Map<string, number>();
  for (const item of ordered) {
    const id = item.entry.provider.instanceId;
    instanceCounts.set(id, (instanceCounts.get(id) ?? 0) + 1);
  }

  const base = ordered.map(({ entry, selection, inFailoverChain }, index) => {
    const sourceKey = instanceSourceKey(entry.provider.instanceId);
    const source = sourcesByKey.get(sourceKey);
    const model = selection.model || null;
    const modelLabel =
      model === null
        ? null
        : (entry.provider.models.find((candidate) => candidate.slug === model)?.name ?? model);
    const showModel =
      (instanceCounts.get(entry.provider.instanceId) ?? 0) > 1 && modelLabel !== null;
    const assessment = assessProviderCapacity(entry, now, connectionState, {
      model: model ?? undefined,
    });
    const nativeHeadroom = nativeModelHeadroom(entry.provider, now, model ?? undefined);
    const exhausted =
      entry.health === "ok" &&
      (nativeHeadroom === "exhausted" ||
        (entry.provider.usageLimits === undefined && assessment.isApplicableExhausted));
    const healthy = entry.health === "ok" && !exhausted;
    const low = healthy && assessment.allowanceBucket === "low";
    const refreshError = entry.refreshError ?? entry.provider.modelRefreshError ?? null;
    const canCatchAutoFailover =
      entry.health === "ok" && refreshError === null && nativeHeadroom === "available";
    const tightest = assessment.quota.tightest ?? null;
    return {
      key: `${sourceKey}:${model ?? ""}`,
      rank: index + 1,
      entry,
      sourceKey,
      model,
      modelLabel,
      showModel,
      inFailoverChain,
      label: source?.label ?? entry.provider.displayName ?? entry.provider.instanceId,
      shortCode: shortCodes.get(sourceKey) ?? entry.provider.instanceId.slice(0, 3).toUpperCase(),
      colorVar: source?.colorVar ?? "var(--syn-cyan)",
      healthy,
      exhausted,
      low,
      isPrepaid: assessment.isPrepaid,
      tightestPercent:
        entry.health === "ok" && tightest !== null ? Math.round(tightest.remainingPercent) : null,
      nativeHeadroom,
      canCatchAutoFailover,
    };
  });

  const spilloverTargets = new Map<number, { readonly rank: number; readonly label: string }>();
  const catchingFrom = new Map<number, number>();
  if (mode !== "manual") {
    for (let i = 0; i < base.length; i += 1) {
      const current = base[i]!;
      if (!current.exhausted) continue;
      for (let j = i + 1; j < base.length; j += 1) {
        const candidate = base[j]!;
        const sameInstance =
          candidate.entry.provider.instanceId === current.entry.provider.instanceId;
        if (
          candidate.canCatchAutoFailover &&
          isHopLinked(current, candidate, mode) &&
          (!sameInstance ||
            hasDistinctSameInstanceWindow(
              current.entry.provider,
              current.model,
              candidate.model,
              now,
            ))
        ) {
          const targetLabel =
            candidate.showModel && candidate.modelLabel !== null
              ? `${candidate.label} · ${candidate.modelLabel}`
              : candidate.label;
          spilloverTargets.set(i, { rank: candidate.rank, label: targetLabel });
          if (!catchingFrom.has(j)) catchingFrom.set(j, current.rank);
          break;
        }
      }
    }
  }

  return base.map((hop, index) => {
    const next = base[index + 1];
    const target = spilloverTargets.get(index) ?? null;
    return {
      ...hop,
      linkedToNext: next !== undefined && isHopLinked(hop, next, mode),
      spilloverTargetRank: target?.rank ?? null,
      spilloverTargetLabel: target?.label ?? null,
      catchingFromRank: catchingFrom.get(index) ?? null,
      activeInChain: catchingFrom.has(index) || (index === 0 && hop.healthy),
    };
  });
}

export interface RoutingMatrixColumn {
  readonly source: GridSource;
  readonly shortCode: string;
}

export interface RoutingMatrixCell {
  readonly sourceKey: string;
  readonly roots: number;
  readonly activeSeats: number;
  readonly pausedSeats: number;
  readonly total: number;
  readonly limited: boolean;
}

export interface RoutingMatrixRow {
  readonly dest: DestRow;
  readonly cells: ReadonlyArray<RoutingMatrixCell>;
  readonly totalSeats: number;
  readonly totalRoots: number;
  readonly totalLoad: number;
  readonly limited: boolean;
  readonly pending: number;
}

export interface RoutingMatrix {
  readonly columns: ReadonlyArray<RoutingMatrixColumn>;
  readonly rows: ReadonlyArray<RoutingMatrixRow>;
}

/** Plots active missions (or projects when aggregated) against provider sources as a crisp matrix. */
export function buildRoutingMatrix(
  workload: GridWorkload,
  sources: ReadonlyArray<GridSource>,
  destRows: ReadonlyArray<DestRow>,
): RoutingMatrix {
  const shortCodes = providerShortCodes(sources);
  const columns: ReadonlyArray<RoutingMatrixColumn> = sources.map((source) => ({
    source,
    shortCode: shortCodes.get(source.key) ?? source.label.slice(0, 3).toUpperCase(),
  }));

  const edgesByConsumer = new Map<string, Array<GridWorkload["edges"][number]>>();
  for (const edge of workload.edges) {
    const existing = edgesByConsumer.get(edge.consumerId);
    if (existing === undefined) edgesByConsumer.set(edge.consumerId, [edge]);
    else existing.push(edge);
  }

  const rows: ReadonlyArray<RoutingMatrixRow> = destRows.map((dest) => {
    const cellMap = new Map<
      string,
      { roots: number; activeSeats: number; pausedSeats: number; limited: boolean }
    >();
    let totalSeats = 0;
    let totalRoots = 0;
    let limited = false;
    let pending = 0;

    for (const consumer of dest.consumers) {
      totalSeats += consumer.seats.length;
      if (consumer.root !== null) totalRoots += 1;
      if (consumer.limited) limited = true;
      pending += consumer.pending;
      for (const edge of edgesByConsumer.get(consumer.threadId) ?? []) {
        const current = cellMap.get(edge.sourceKey) ?? {
          roots: 0,
          activeSeats: 0,
          pausedSeats: 0,
          limited: false,
        };
        current.roots += edge.root ? 1 : 0;
        current.activeSeats += edge.active;
        current.pausedSeats += edge.paused;
        current.limited = current.limited || edge.limited;
        cellMap.set(edge.sourceKey, current);
      }
    }

    const cells: ReadonlyArray<RoutingMatrixCell> = columns.map(({ source }) => {
      const value = cellMap.get(source.key);
      if (value === undefined) {
        return {
          sourceKey: source.key,
          roots: 0,
          activeSeats: 0,
          pausedSeats: 0,
          total: 0,
          limited: false,
        };
      }
      return {
        sourceKey: source.key,
        roots: value.roots,
        activeSeats: value.activeSeats,
        pausedSeats: value.pausedSeats,
        total: value.roots + value.activeSeats + value.pausedSeats,
        limited: value.limited,
      };
    });

    return {
      dest,
      cells,
      totalSeats,
      totalRoots,
      totalLoad: totalSeats + totalRoots,
      limited,
      pending,
    };
  });

  return { columns, rows };
}

export type RosterFitState = "ready" | "tight" | "blocked";

export interface RosterFitSummary {
  readonly state: RosterFitState;
  readonly blockedCount: number;
  readonly cautionCount: number;
}

const HARD_BLOCKER_WARNINGS = new Set([
  "missing",
  "disabled",
  "unavailable",
  "unauthenticated",
  "model-unknown",
  "quota-exhausted",
  "ambiguous",
]);

/** Summarizes live roster readiness into READY, TIGHT, or N BLOCKED without reserving capacity. */
export function classifyRosterFit(
  plan: RosterPlan | null,
  providers: ReadonlyArray<WireProviderStatus>,
  now: number,
  connectionState: CockpitRpcConnectionState,
): RosterFitSummary {
  if (plan === null || plan.totalSeats === 0) {
    return { state: "ready", blockedCount: 0, cautionCount: 0 };
  }
  const activeSlotIds = new Set(
    plan.slots.filter((slot) => slot.count > 0).map((slot) => slot.slotId),
  );
  const blockedSlotIds = new Set(
    plan.warnings
      .filter(
        (warning) =>
          warning.level === "check" &&
          HARD_BLOCKER_WARNINGS.has(warning.kind) &&
          activeSlotIds.has(warning.slotId),
      )
      .map((warning) => warning.slotId),
  );
  const unique = dedupeWarnings(plan.warnings);
  const cautions = unique.filter(
    (warning) => !(warning.level === "check" && HARD_BLOCKER_WARNINGS.has(warning.kind)),
  );
  if (blockedSlotIds.size > 0) {
    return { state: "blocked", blockedCount: blockedSlotIds.size, cautionCount: cautions.length };
  }
  const hasUncertainFreshness =
    connectionState !== "connected" ||
    plan.slots.some((slot) => {
      if (!slot.source.key.startsWith("instance:")) return false;
      const instanceId = slot.source.key.slice("instance:".length);
      const provider = providers.find((entry) => entry.instanceId === instanceId) ?? null;
      if (provider === null) return true;
      return (
        assessProviderCapacity({ provider }, now, connectionState, {
          model: slot.seat.target?.model,
        }).freshness !== "fresh"
      );
    });
  if (cautions.length > 0 || hasUncertainFreshness) {
    return { state: "tight", blockedCount: 0, cautionCount: Math.max(1, cautions.length) };
  }
  return { state: "ready", blockedCount: 0, cautionCount: 0 };
}

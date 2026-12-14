import type { WireProviderStatus, WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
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
import {
  assessProviderCapacity,
  type MeshHealth,
  type ProviderCapacityAssessment,
} from "./providerCapacity.ts";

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
}

export interface FailoverHop<TEntry extends FailoverChainEntry = FailoverChainEntry> {
  /** 1-based position in the failover order (#1 primary, #2+ failover). */
  readonly rank: number;
  readonly entry: TEntry;
  readonly sourceKey: string;
  readonly label: string;
  readonly shortCode: string;
  readonly colorVar: string;
  readonly healthy: boolean;
  readonly exhausted: boolean;
  readonly low: boolean;
  readonly isPrepaid: boolean;
  readonly tightestPercent: number | null;
  /** True when the server failover policy links this hop to the immediately following hop. */
  readonly linkedToNext: boolean;
  /** 1-based rank of the downstream hop catching 429 spillover when this hop is exhausted. */
  readonly spilloverTargetRank: number | null;
  readonly spilloverTargetLabel: string | null;
  /** 1-based rank of an exhausted upstream hop handing off 429 load into this hop. */
  readonly catchingFromRank: number | null;
  readonly activeInChain: boolean;
}

export function buildFailoverChain<TEntry extends FailoverChainEntry>({
  entries,
  mode,
  isLinked,
  assessmentsByKey,
  sourcesByKey,
  shortCodes,
}: {
  readonly entries: ReadonlyArray<TEntry>;
  readonly mode: WireServerSettings["quotaFailoverMode"];
  readonly isLinked: (
    from: TEntry,
    to: TEntry,
    mode: WireServerSettings["quotaFailoverMode"],
  ) => boolean;
  readonly assessmentsByKey: ReadonlyMap<string, ProviderCapacityAssessment>;
  readonly sourcesByKey: ReadonlyMap<string, GridSource>;
  readonly shortCodes: ReadonlyMap<string, string>;
}): ReadonlyArray<FailoverHop<TEntry>> {
  const ranked = entries
    .filter((entry) => entry.chainRank !== null)
    .toSorted((left, right) => left.chainRank! - right.chainRank!);

  const base = ranked.map((entry, index) => {
    const sourceKey = instanceSourceKey(entry.provider.instanceId);
    const source = sourcesByKey.get(sourceKey);
    const assessment = assessmentsByKey.get(sourceKey);
    const exhausted = assessment?.isApplicableExhausted ?? false;
    const healthy = entry.health === "ok" && !exhausted;
    const low = healthy && assessment?.allowanceBucket === "low";
    const tightest = assessment?.quota.tightest ?? null;
    return {
      rank: index + 1,
      entry,
      sourceKey,
      label: source?.label ?? entry.provider.displayName ?? entry.provider.instanceId,
      shortCode: shortCodes.get(sourceKey) ?? entry.provider.instanceId.slice(0, 3).toUpperCase(),
      colorVar: source?.colorVar ?? "var(--syn-cyan)",
      healthy,
      exhausted,
      low,
      isPrepaid: assessment?.isPrepaid ?? false,
      tightestPercent:
        entry.health === "ok" && tightest !== null ? Math.round(tightest.remainingPercent) : null,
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
        if (candidate.healthy && isLinked(current.entry, candidate.entry, mode)) {
          spilloverTargets.set(i, { rank: candidate.rank, label: candidate.label });
          if (!catchingFrom.has(j)) catchingFrom.set(j, current.rank);
          break;
        }
      }
    }
  }

  const firstActiveIndex = base.findIndex((hop) => hop.healthy);

  return base.map((hop, index) => {
    const next = base[index + 1];
    const target = spilloverTargets.get(index) ?? null;
    return {
      ...hop,
      linkedToNext: next !== undefined && isLinked(hop.entry, next.entry, mode),
      spilloverTargetRank: target?.rank ?? null,
      spilloverTargetLabel: target?.label ?? null,
      catchingFromRank: catchingFrom.get(index) ?? null,
      activeInChain: catchingFrom.has(index) || index === firstActiveIndex,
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
  const unique = dedupeWarnings(plan.warnings);
  const blocked = unique.filter(
    (warning) => warning.level === "check" && HARD_BLOCKER_WARNINGS.has(warning.kind),
  );
  const cautions = unique.filter(
    (warning) => !(warning.level === "check" && HARD_BLOCKER_WARNINGS.has(warning.kind)),
  );
  if (blocked.length > 0) {
    return { state: "blocked", blockedCount: blocked.length, cautionCount: cautions.length };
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

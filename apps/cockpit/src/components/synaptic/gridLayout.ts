import type { GridConsumer, GridSource, GridWorkload, RosterPlan } from "./gridWorkload.ts";

/* Neural Grid layout policy: which endpoints get routed rows and how dense views fold. The
   frame's column tiers live in synaptic-grid.css container queries (see gridLayout.test.ts). */

/** Beyond this many endpoints per side, other routes fade to ghosts and threads fold by project. */
export const MAX_VISIBLE_ENDPOINTS = 8;

export interface SourcePartition {
  /** Sources that carry load or a plan, each with a routed row. */
  readonly rows: ReadonlyArray<GridSource>;
  /** Everything else, compact in the standby rack and never routed. */
  readonly standby: ReadonlyArray<GridSource>;
}

/** Splits sources into routed rows and the standby rack; `order` ranks rows when given. */
export function partitionSources(
  sources: ReadonlyArray<GridSource>,
  rowKeys: ReadonlySet<string>,
  order?: ReadonlyArray<string>,
): SourcePartition {
  const rows = sources.filter((source) => rowKeys.has(source.key));
  const rank = (key: string) => {
    const index = order?.indexOf(key) ?? -1;
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return {
    rows:
      order === undefined ? rows : rows.toSorted((left, right) => rank(left.key) - rank(right.key)),
    standby: sources.filter((source) => !rowKeys.has(source.key)),
  };
}

/** Sources with a live root or seat in scope. */
export function liveEngagedKeys(workload: GridWorkload): ReadonlySet<string> {
  return new Set(
    [...workload.loadBySource]
      .filter(([, load]) => load.roots + load.activeSeats + load.pausedSeats > 0)
      .map(([key]) => key),
  );
}

/** Planned sources in order of first use, so routes run mostly level and rarely cross. */
export function planSourceOrder(plan: RosterPlan | null): ReadonlyArray<string> {
  const keys: string[] = [];
  for (const slot of plan?.slots ?? []) {
    if (slot.count > 0 && !keys.includes(slot.source.key)) keys.push(slot.source.key);
  }
  return keys;
}

export interface PinnedRows {
  readonly scope: string;
  readonly keys: ReadonlySet<string>;
}

const NO_KEYS: ReadonlySet<string> = new Set();

export const emptyPinnedRows = (scope: string): PinnedRows => ({ scope, keys: NO_KEYS });

/**
 * Live rows only grow within one scope, so a seat that settles never drops its provider into the
 * standby rack under the pointer. A scope with nothing engaged starts over. Returns `previous`
 * itself when nothing changed.
 */
export function pinRows(
  previous: PinnedRows,
  scope: string,
  engaged: ReadonlySet<string>,
): PinnedRows {
  if (engaged.size === 0) {
    return previous.scope === scope && previous.keys.size === 0 ? previous : emptyPinnedRows(scope);
  }
  const base = previous.scope === scope ? previous.keys : NO_KEYS;
  const added = [...engaged].filter((key) => !base.has(key));
  if (previous.scope === scope && added.length === 0) return previous;
  return { scope, keys: new Set([...base, ...added]) };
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

/** Dense views fade unselected routes to ghosts instead of drawing a knot. */
export function routesCollapsed(rowCount: number, destCount: number): boolean {
  return rowCount > MAX_VISIBLE_ENDPOINTS || destCount > MAX_VISIBLE_ENDPOINTS;
}

export interface SocketRoute {
  readonly from: number;
  readonly to: number;
  readonly hot: boolean;
  readonly planned: boolean;
  readonly state?: "limited" | "paused" | "inferred" | undefined;
}

export type SocketState = "open" | "live" | "planned" | "paused" | "limited";

export interface Socket {
  readonly state: SocketState;
  readonly hot: boolean;
}

/** Socket readout for each endpoint on one side: open sockets carry no route at all. */
export function socketsFor(
  routes: ReadonlyArray<SocketRoute>,
  side: "from" | "to",
  count: number,
): ReadonlyArray<Socket> {
  return Array.from({ length: count }, (_, index) => {
    const own = routes.filter((route) => route[side] === index);
    const state: SocketState =
      own.length === 0
        ? "open"
        : own.some((route) => route.state === "limited")
          ? "limited"
          : own.some((route) => route.planned)
            ? "planned"
            : own.every((route) => route.state === "paused")
              ? "paused"
              : "live";
    return { state, hot: own.some((route) => route.hot) };
  });
}

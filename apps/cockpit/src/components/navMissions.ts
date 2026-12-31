import type { WireOrchestrationV2ThreadShell } from "@hobotnica/contracts/cockpitWireTypes";
import { shallow } from "zustand/vanilla/shallow";

import type { TelemetryChildSummary } from "../state/navSelectors.ts";
import {
  resolveThreadCardStatus,
  type FlatNavThreadsResult,
  type FlatNavThreadSummary,
  type ThreadCardStatus,
} from "../state/shellReducer.ts";

type Supervisor = Pick<WireOrchestrationV2ThreadShell, "id" | "activeThreadWatches">;
type Supervised = {
  readonly id: string;
  readonly launchedByThreadId?: string | undefined;
};

/** Loaded missions one thread launched or watches. Quiet, unwatched ones only add to `total`. */
export interface MissionStats {
  readonly total: number;
  readonly live: number;
  readonly blocked: number;
  readonly failed: number;
  /** Quiet missions under an active watch. A busy one counts under its own state instead. */
  readonly watching: number;
}

/** Why a thread is another one's mission: it was launched by it, is watched by it, or both. */
export interface MissionLink {
  readonly summary: FlatNavThreadSummary;
  readonly launched: boolean;
  readonly watched: boolean;
  /** Wake groups of the active watches on the mission, each named once. */
  readonly wakeGroups: ReadonlyArray<string>;
}

type MutableMissionLink = {
  -readonly [Key in keyof Omit<MissionLink, "wakeGroups">]: MissionLink[Key];
} & { readonly wakeGroups: string[] };

export interface MissionLinks {
  readonly bySupervisor: ReadonlyMap<string, ReadonlyArray<MissionLink>>;
  /** Threads with an active watch on a thread, in sidebar order. */
  readonly watchersByTarget: ReadonlyMap<string, ReadonlyArray<WireOrchestrationV2ThreadShell>>;
}

/** Whether one thread launched the other or watches it now. */
export function supervises(supervisor: Supervisor, thread: Supervised): boolean {
  return (
    supervisor.id !== thread.id &&
    (thread.launchedByThreadId === supervisor.id ||
      supervisor.activeThreadWatches?.some((watch) => watch.targetThreadId === thread.id) === true)
  );
}

/** Links the listed fleet in one pass. A watch on a thread the sidebar does not list is skipped. */
export function indexMissionLinks({
  active,
  settled,
}: Pick<FlatNavThreadsResult, "active" | "settled">): MissionLinks {
  const summaries = [...active, ...settled];
  const summaryById = new Map(summaries.map((summary) => [summary.thread.id, summary]));
  const missions = new Map<string, Map<string, MutableMissionLink>>();
  const watchersByTarget = new Map<string, WireOrchestrationV2ThreadShell[]>();
  const linkOf = (supervisorId: string, summary: FlatNavThreadSummary): MutableMissionLink => {
    let byTarget = missions.get(supervisorId);
    if (byTarget === undefined) missions.set(supervisorId, (byTarget = new Map()));
    let link = byTarget.get(summary.thread.id);
    if (link === undefined) {
      link = { summary, launched: false, watched: false, wakeGroups: [] };
      byTarget.set(summary.thread.id, link);
    }
    return link;
  };
  for (const summary of summaries) {
    const { thread } = summary;
    if (thread.launchedByThreadId !== undefined && thread.launchedByThreadId !== thread.id) {
      linkOf(thread.launchedByThreadId, summary).launched = true;
    }
    for (const { targetThreadId, wakeGroup } of thread.activeThreadWatches ?? []) {
      const target = summaryById.get(targetThreadId);
      if (target === undefined || targetThreadId === thread.id) continue;
      const link = linkOf(thread.id, target);
      if (wakeGroup !== undefined && !link.wakeGroups.includes(wakeGroup)) {
        link.wakeGroups.push(wakeGroup);
      }
      if (link.watched) continue;
      link.watched = true;
      const watchers = watchersByTarget.get(targetThreadId);
      if (watchers === undefined) watchersByTarget.set(targetThreadId, [thread]);
      else watchers.push(thread);
    }
  }
  return {
    bySupervisor: new Map(
      Array.from(missions, ([supervisorId, byTarget]) => [supervisorId, [...byTarget.values()]]),
    ),
    watchersByTarget,
  };
}

function ownPendingCount(summary: FlatNavThreadSummary): number {
  const { thread } = summary;
  if (typeof thread.pendingOperatorActionCount === "number") {
    return Math.max(0, thread.pendingOperatorActionCount);
  }
  return thread.pendingRuntimeRequest !== null ? 1 : 0;
}

export function resolveNavSummaryStatus(
  summary: FlatNavThreadSummary,
  telemetrySummary: TelemetryChildSummary | undefined,
  lastVisitedAt: string | null,
): ThreadCardStatus {
  return resolveThreadCardStatus(summary.thread, {
    activeChildCount: Math.max(summary.activeSubagentCount, telemetrySummary?.activeCount ?? 0),
    childNeedsApproval: summary.childNeedsApproval || (telemetrySummary?.needsApproval ?? false),
    childNeedsInput: summary.childNeedsInput || (telemetrySummary?.needsInput ?? false),
    childHasPausedTask: summary.childHasPausedTask,
    childPendingCount: Math.max(0, summary.pendingOperatorActionCount - ownPendingCount(summary)),
    lastVisitedAt,
  });
}

/** Whether a thread still waits on threads of its own, which also holds back the wake it owes. */
export function isSupervising(
  thread: Pick<WireOrchestrationV2ThreadShell, "activeThreadWatches">,
): boolean {
  return (thread.activeThreadWatches?.length ?? 0) > 0;
}

/** A mission's status, where a quiet thread that still watches its own missions is waiting. */
export function resolveMissionStatus(
  summary: FlatNavThreadSummary,
  telemetrySummary: TelemetryChildSummary | undefined,
): ThreadCardStatus {
  const { thread } = summary;
  const status = resolveNavSummaryStatus(summary, telemetrySummary, thread.lastVisitedAt ?? null);
  return missionBucket(status) === null && isSupervising(thread)
    ? { ...status, kind: "waiting", label: "Waiting" }
    : status;
}

/** The one state count an unsettled mission adds to, in the sidebar, header pill and strip. */
export function missionBucket(status: ThreadCardStatus): "live" | "blocked" | "failed" | null {
  switch (status.kind) {
    case "preparing":
    case "goal":
    case "working":
    case "waiting":
      return "live";
    case "approval":
    case "input":
    case "paused":
      return "blocked";
    case "failed":
    case "limited":
      return "failed";
    case "done":
    case "idle":
      return null;
  }
}

/** Counts missions per supervisor, keeping unchanged entries identical so memoized cards hold. */
export function createMissionStatsReader() {
  let previous: ReadonlyMap<string, MissionStats> = new Map();
  return (
    { bySupervisor }: Pick<MissionLinks, "bySupervisor">,
    telemetryByRootThreadId: ReadonlyMap<string, TelemetryChildSummary>,
  ): ReadonlyMap<string, MissionStats> => {
    const next = new Map<string, MissionStats>();
    for (const [supervisorId, missions] of bySupervisor) {
      const stats = { total: missions.length, live: 0, blocked: 0, failed: 0, watching: 0 };
      for (const { summary, watched } of missions) {
        const bucket = summary.settled
          ? null
          : missionBucket(
              resolveMissionStatus(summary, telemetryByRootThreadId.get(summary.thread.id)),
            );
        if (bucket !== null) stats[bucket] += 1;
        else if (watched) stats.watching += 1;
      }
      const prior = previous.get(supervisorId);
      next.set(supervisorId, prior !== undefined && shallow(prior, stats) ? prior : stats);
    }
    if (!shallow(previous, next)) previous = next;
    return previous;
  };
}

/** Whether a row belongs to a supervisor's mission view: the supervisor itself or its missions. */
export function isInMission(thread: Supervised, supervisor: Supervisor): boolean {
  return thread.id === supervisor.id || supervises(supervisor, thread);
}

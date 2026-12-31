import { shallow } from "zustand/vanilla/shallow";

import type { TelemetryChildSummary } from "../state/navSelectors.ts";
import {
  resolveThreadCardStatus,
  type FlatNavThreadsResult,
  type FlatNavThreadSummary,
  type ThreadCardStatus,
} from "../state/shellReducer.ts";

/** Loaded missions one thread launched. Settled ones only add to `total`. */
export interface MissionStats {
  readonly total: number;
  readonly live: number;
  readonly blocked: number;
  readonly failed: number;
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

/** The one count an unsettled mission adds to, in the sidebar, the header pill and the strip. */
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

/** Counts missions per launcher, keeping unchanged entries identical so memoized cards hold. */
export function createMissionStatsReader() {
  let previous: ReadonlyMap<string, MissionStats> = new Map();
  return (
    fleet: Pick<FlatNavThreadsResult, "active" | "settled">,
    telemetryByRootThreadId: ReadonlyMap<string, TelemetryChildSummary>,
  ): ReadonlyMap<string, MissionStats> => {
    const next = new Map<string, MissionStats>();
    for (const summary of [...fleet.active, ...fleet.settled]) {
      const launcherId = summary.thread.launchedByThreadId;
      if (launcherId === undefined || launcherId === summary.thread.id) continue;
      const stats = next.get(launcherId) ?? { total: 0, live: 0, blocked: 0, failed: 0 };
      const bucket = summary.settled
        ? null
        : missionBucket(
            resolveNavSummaryStatus(
              summary,
              telemetryByRootThreadId.get(summary.thread.id),
              summary.thread.lastVisitedAt ?? null,
            ),
          );
      next.set(launcherId, {
        ...stats,
        total: stats.total + 1,
        ...(bucket === null ? {} : { [bucket]: stats[bucket] + 1 }),
      });
    }
    for (const [launcherId, stats] of next) {
      const prior = previous.get(launcherId);
      if (prior !== undefined && shallow(prior, stats)) next.set(launcherId, prior);
    }
    if (!shallow(previous, next)) previous = next;
    return previous;
  };
}

/** Whether a row belongs to the launcher's mission view: the launcher itself or its missions. */
export function isInMission(
  thread: { readonly id: string; readonly launchedByThreadId?: string | undefined },
  launcherId: string,
): boolean {
  return thread.id === launcherId || thread.launchedByThreadId === launcherId;
}

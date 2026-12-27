import type { WireOrchestrationV2ThreadProjection } from "@hobotnica/contracts/cockpitWireTypes";

import { shallow } from "zustand/vanilla/shallow";
import { rootSession } from "../state/chatWorkspace.ts";
import type { CockpitStoreState } from "../state/store/types.ts";
import { selectVisibleStickyTodoPlan, type StickyTodoPlan } from "../state/threadSync.ts";

/** Primitive-only so a shallow compare skips rerenders while the stream mutates other fields. */
export interface NavPlanReadout {
  readonly planId: string;
  readonly completed: number;
  readonly total: number;
  readonly failed: number;
  readonly running: number;
  readonly state: StickyTodoPlan["overallState"];
}

type PlanSessions = Pick<
  CockpitStoreState,
  "activeThread" | "rootThreadsById" | "dismissedCompletedPlanKeyByThreadId"
>;

type PlanCache = WeakMap<
  WireOrchestrationV2ThreadProjection["runs"],
  Map<string | null, NavPlanReadout | null>
>;

// selectStickyTodoPlan reads only `plans` and `runs`, so streaming deltas that replace the
// projection but keep both arrays reuse the cached readout instead of rescanning every step.
const readoutCache = new WeakMap<WireOrchestrationV2ThreadProjection["plans"], PlanCache>();

function toReadout(plan: StickyTodoPlan | null): NavPlanReadout | null {
  if (plan === null) return null;
  return {
    planId: plan.planId,
    completed: plan.completed,
    total: plan.total,
    failed: plan.failed,
    running: plan.running,
    state: plan.overallState,
  };
}

function readNavPlanReadout(
  projection: WireOrchestrationV2ThreadProjection,
  dismissedKey: string | null,
): NavPlanReadout | null {
  let byRuns = readoutCache.get(projection.plans);
  if (byRuns === undefined) {
    byRuns = new WeakMap();
    readoutCache.set(projection.plans, byRuns);
  }
  let byDismissed = byRuns.get(projection.runs);
  if (byDismissed === undefined) {
    byDismissed = new Map();
    byRuns.set(projection.runs, byDismissed);
  }
  if (byDismissed.has(dismissedKey)) return byDismissed.get(dismissedKey) ?? null;
  const readout = toReadout(selectVisibleStickyTodoPlan(projection, dismissedKey));
  byDismissed.set(dismissedKey, readout);
  return readout;
}

/**
 * Same plan, dismissal key, and completed/total as SynapticPlanStrip, read from whichever
 * pane session holds the thread. Threads with no mounted projection report nothing.
 */
function selectNavPlanReadout(state: PlanSessions, threadId: string): NavPlanReadout | null {
  const projection = rootSession(state, threadId).projection;
  if (projection === null || projection.thread.id !== threadId) return null;
  return readNavPlanReadout(
    projection,
    state.dismissedCompletedPlanKeyByThreadId[threadId] ?? null,
  );
}

const NO_PLAN = {
  planId: "",
  completed: 0,
  total: 0,
  failed: 0,
  running: 0,
  state: "pending",
} as const satisfies NavPlanReadout;

/** Shallow-comparable selector result: `total === 0` means no visible plan. */
export function selectNavPlanReadoutOrEmpty(state: PlanSessions, threadId: string): NavPlanReadout {
  return selectNavPlanReadout(state, threadId) ?? NO_PLAN;
}

export function createNavPlanSelector(threadId: string) {
  let last: NavPlanReadout = NO_PLAN;
  return (state: PlanSessions) => {
    const next = selectNavPlanReadoutOrEmpty(state, threadId);
    if (!shallow(last, next)) last = next;
    return last.total > 0 ? last : null;
  };
}

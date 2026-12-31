import type {
  WireOrchestrationV2Notification,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";

import { shallow } from "zustand/shallow";

import { resolveThreadAttention } from "../state/attentionInbox.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  backgroundUserActions,
  findChildAttentionOwner,
  indexChildNeedsYouCounts,
  isListedOrchestratorThread,
  isLiveShellThread,
  isThreadSettled,
  resolveThreadCardStatus,
  selectChildPendingOperatorActionsForRoot,
  type ShellState,
  type ThreadCardStatus,
} from "../state/shellReducer.ts";
import { compareIsoTimestamps } from "../state/valueHelpers.ts";

/** Roster order. Only `blocked`, `failed` and `live` count as activity. */
const MISSION_GROUPS = ["blocked", "failed", "limited", "live", "idle", "settled"] as const;
export type MissionGroup = (typeof MISSION_GROUPS)[number];

export interface ChiefOfStaffMission {
  readonly id: string;
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly status: ThreadCardStatus;
  readonly group: MissionGroup;
  readonly activeSubagentCount: number;
}

export interface ChiefOfStaffMissionSummary {
  readonly blockedCount: number;
  readonly liveCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
}

type ThreadsById = ShellState["threadsById"];
type AttentionKind = "approval" | "input" | "paused";

const NO_MISSIONS: ReadonlyArray<ChiefOfStaffMission> = [];
export const NO_MISSION_SUMMARY: ChiefOfStaffMissionSummary = {
  blockedCount: 0,
  liveCount: 0,
  failedCount: 0,
  totalCount: 0,
};

function missionGroup(settled: boolean, kind: ThreadCardStatus["kind"]): MissionGroup {
  if (settled) return "settled";
  switch (kind) {
    case "approval":
    case "input":
    case "paused":
      return "blocked";
    case "preparing":
    case "goal":
    case "working":
    case "waiting":
      return "live";
    case "failed":
      return "failed";
    case "limited":
      return "limited";
    case "done":
    case "idle":
      return "idle";
  }
}

const missionsByThread = new WeakMap<WireOrchestrationV2ThreadShell, ChiefOfStaffMission>();

/** Keeps a mission's identity while its shell row and status hold, so shallow selectors settle. */
function toMission(
  shell: ShellState,
  thread: WireOrchestrationV2ThreadShell,
  childBackgroundCount: number,
): ChiefOfStaffMission {
  const activeSubagentCount = thread.activeSubagentCount ?? 0;
  const childActionCount = indexChildNeedsYouCounts(shell.threadsById).get(thread.id) ?? 0;
  const childActions =
    childActionCount > 0 ? selectChildPendingOperatorActionsForRoot(shell, thread.id) : [];
  const status = resolveThreadCardStatus(thread, {
    activeChildCount: activeSubagentCount,
    childPendingCount: childActionCount + childBackgroundCount,
    childNeedsApproval: childActions.some(({ kind }) => kind !== "question"),
    childNeedsInput:
      childBackgroundCount > 0 || childActions.some(({ kind }) => kind === "question"),
    // The index counts a child's paused tasks, which the action list leaves out.
    childHasPausedTask: childActionCount > childActions.length,
  });
  const previous = missionsByThread.get(thread);
  if (previous !== undefined && shallow(previous.status, status)) return previous;
  const mission = {
    id: thread.id,
    thread,
    status,
    group: missionGroup(isThreadSettled(thread), status.kind),
    activeSubagentCount,
  };
  missionsByThread.set(thread, mission);
  return mission;
}

function compareMissions(left: ChiefOfStaffMission, right: ChiefOfStaffMission): number {
  return (
    MISSION_GROUPS.indexOf(left.group) - MISSION_GROUPS.indexOf(right.group) ||
    // Launch order, not activity, keeps rows still while their missions stream.
    compareIsoTimestamps(right.thread.createdAt, left.thread.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

const missionIndexes = new WeakMap<
  ThreadsById,
  ReadonlyMap<string, ReadonlyArray<ChiefOfStaffMission>>
>();

/** Launched missions by Chief of Staff thread, in one pass per shell version. */
function indexMissions(shell: ShellState): ReadonlyMap<string, ReadonlyArray<ChiefOfStaffMission>> {
  const cached = missionIndexes.get(shell.threadsById);
  if (cached !== undefined) return cached;
  const launched: WireOrchestrationV2ThreadShell[] = [];
  const childBackgroundCounts = new Map<string, number>();
  for (const thread of Object.values(shell.threadsById)) {
    if (thread.launchedByThreadId != null && isListedOrchestratorThread(thread)) {
      launched.push(thread);
    } else if (isLiveShellThread(thread) && thread.lineage.relationshipToParent === "subagent") {
      const count = backgroundUserActions(thread).length;
      const owner = count > 0 ? findChildAttentionOwner(shell.threadsById, thread) : null;
      if (owner !== null) {
        childBackgroundCounts.set(owner, (childBackgroundCounts.get(owner) ?? 0) + count);
      }
    }
  }
  const index = new Map<string, ChiefOfStaffMission[]>();
  for (const thread of launched) {
    const mission = toMission(shell, thread, childBackgroundCounts.get(thread.id) ?? 0);
    const missions = index.get(thread.launchedByThreadId!);
    if (missions === undefined) index.set(thread.launchedByThreadId!, [mission]);
    else missions.push(mission);
  }
  for (const missions of index.values()) missions.sort(compareMissions);
  missionIndexes.set(shell.threadsById, index);
  return index;
}

/**
 * The missions one Chief of Staff follows, most urgent first. The header pill and the missions
 * strip both read this list, so any other source of missions is merged here.
 */
export function selectChiefOfStaffMissions(
  shell: ShellState,
  threadId: string,
): ReadonlyArray<ChiefOfStaffMission> {
  return indexMissions(shell).get(threadId) ?? NO_MISSIONS;
}

export function summarizeMissions(
  missions: ReadonlyArray<ChiefOfStaffMission>,
): ChiefOfStaffMissionSummary {
  if (missions.length === 0) return NO_MISSION_SUMMARY;
  const count = (group: MissionGroup) =>
    missions.reduce((total, mission) => total + Number(mission.group === group), 0);
  return {
    blockedCount: count("blocked"),
    liveCount: count("live"),
    failedCount: count("failed"),
    totalCount: missions.length,
  };
}

export function hasMissionActivity(summary: ChiefOfStaffMissionSummary): boolean {
  return summary.blockedCount + summary.liveCount + summary.failedCount > 0;
}

export function missionsPanelId(threadId: string): string {
  return `cos-missions-${threadId}`;
}

/** Opens a thread here, or in a pane of its own when the click held Shift. */
export function openThread(threadId: string, { shiftKey }: { readonly shiftKey: boolean }): void {
  const state = useCockpitStore.getState();
  if (shiftKey) state.openThreadBeside(threadId);
  else state.selectThread(threadId);
}

export function reviewThreadAttention(threadId: string, kind: AttentionKind): void {
  const state = useCockpitStore.getState();
  const row = resolveThreadAttention(state.shell, threadId, kind);
  state.jumpToAttention(row?.destination ?? threadId, row?.focus);
}

/** The attention a mission row can jump to; settled missions keep theirs in the thread. */
export function missionAttention({ group, status }: ChiefOfStaffMission): AttentionKind | null {
  if (group !== "blocked") return null;
  return status.kind === "approval" || status.kind === "input" || status.kind === "paused"
    ? status.kind
    : null;
}

type ThreadWatchSource = Extract<
  WireOrchestrationV2Notification["source"],
  { readonly kind: "thread_watch" }
>;

/** Whether the request a blocked wake reported still waits for the operator. */
export function isWatchRequestPending(
  threadsById: ThreadsById,
  { targetThreadId, requestId }: Pick<ThreadWatchSource, "targetThreadId" | "requestId">,
): boolean {
  const target = threadsById[targetThreadId];
  if (!isLiveShellThread(target)) return false;
  // A wake can report a request that belongs to one of the target's subagents.
  if ((indexChildNeedsYouCounts(threadsById).get(targetThreadId) ?? 0) > 0) return true;
  const known = new Set((target.pendingOperatorActions ?? []).map(({ id }) => id));
  if (target.pendingRuntimeRequest !== null) known.add(target.pendingRuntimeRequest.id);
  // The server caps the listed actions, so a higher count can hide this request.
  if ((target.pendingOperatorActionCount ?? 0) > known.size) return true;
  return requestId === undefined ? known.size > 0 : known.has(requestId);
}

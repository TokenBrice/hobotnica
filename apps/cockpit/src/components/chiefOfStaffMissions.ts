import type {
  WireOrchestrationV2Notification,
  WireOrchestrationV2ThreadShell,
} from "@hobotnica/contracts/cockpitWireTypes";

import { resolveThreadAttention, type AttentionInboxRow } from "../state/attentionInbox.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  createNavTelemetrySelector,
  createNavThreadsSelector,
  type TelemetryChildSummary,
} from "../state/navSelectors.ts";
import {
  findChildAttentionOwner,
  isLiveShellThread,
  isRuntimeRequestOperatorTargeted,
  type FlatNavThreadsResult,
  type FlatNavThreadSummary,
  type ShellState,
  type ThreadCardStatus,
} from "../state/shellReducer.ts";
import { registerSessionTeardown } from "../state/store/sessionTeardown.ts";
import type { CockpitStoreState } from "../state/store/types.ts";
import { compareIsoTimestamps } from "../state/valueHelpers.ts";
import {
  indexMissionLinks,
  missionBucket,
  resolveNavSummaryStatus,
  type MissionLink,
} from "./navMissions.ts";

/** Roster order. `idle` and `settled` missions are quiet, and count as activity only if watched. */
const MISSION_GROUPS = ["blocked", "failed", "live", "idle", "settled"] as const;
export type MissionGroup = (typeof MISSION_GROUPS)[number];

export interface ChiefOfStaffMission {
  readonly id: string;
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly status: ThreadCardStatus;
  readonly group: MissionGroup;
  readonly activeSubagentCount: number;
  /** Whether the Chief of Staff launched it. Otherwise it only watches it. */
  readonly launched: boolean;
  /** Whether the Chief of Staff has an active watch on it. */
  readonly watched: boolean;
  readonly wakeGroups: ReadonlyArray<string>;
}

/** Watched missions whose results reach the Chief of Staff in one wake, once all have settled. */
export interface MissionWakeGroup {
  readonly wakeGroup: string;
  readonly missions: ReadonlyArray<ChiefOfStaffMission>;
  /** Missions that ended their work, whatever the outcome. */
  readonly settledCount: number;
  readonly blockedCount: number;
  readonly failedCount: number;
}

export interface ChiefOfStaffMissionSummary {
  readonly blockedCount: number;
  readonly liveCount: number;
  /** Includes missions stopped by a quota limit, as the sidebar counts them. */
  readonly failedCount: number;
  /** Quiet missions under an active watch. A busy one counts under its own state instead. */
  readonly watchingCount: number;
  readonly totalCount: number;
}

type ThreadsById = ShellState["threadsById"];
type AttentionKind = "approval" | "input" | "paused";
type MissionsBySupervisor = ReadonlyMap<string, ReadonlyArray<ChiefOfStaffMission>>;

const NO_MISSIONS: ReadonlyArray<ChiefOfStaffMission> = [];
export const NO_MISSION_SUMMARY: ChiefOfStaffMissionSummary = {
  blockedCount: 0,
  liveCount: 0,
  failedCount: 0,
  watchingCount: 0,
  totalCount: 0,
};

function hasEnded({ group }: ChiefOfStaffMission): boolean {
  return group !== "blocked" && group !== "live";
}

function isAtRest({ group }: ChiefOfStaffMission): boolean {
  return group === "idle" || group === "settled";
}

/** Whether nothing happens in a mission and the Chief of Staff does not wait on it. */
export function isQuietMission(mission: ChiefOfStaffMission): boolean {
  return !mission.watched && isAtRest(mission);
}

function compareMissions(left: ChiefOfStaffMission, right: ChiefOfStaffMission): number {
  return (
    Number(isQuietMission(left)) - Number(isQuietMission(right)) ||
    MISSION_GROUPS.indexOf(left.group) - MISSION_GROUPS.indexOf(right.group) ||
    // A quota limit lifts on its own, so real failures lead their group.
    Number(left.status.kind === "limited") - Number(right.status.kind === "limited") ||
    Number(right.watched) - Number(left.watched) ||
    // Launch order, not activity, keeps rows still while their missions stream.
    compareIsoTimestamps(right.thread.createdAt, left.thread.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

/**
 * Launched and watched missions by Chief of Staff thread. It reads the sidebar's own fleet, links
 * and telemetry, so the header pill and the strip cannot disagree with the sidebar's counts.
 */
function createMissionIndexer() {
  const selectFleet = createNavThreadsSelector();
  const selectTelemetry = createNavTelemetrySelector();
  // Keeps a mission's identity while its row, telemetry and link hold, so shallow selectors settle.
  const missionsBySummary = new WeakMap<
    FlatNavThreadSummary,
    {
      readonly telemetry: TelemetryChildSummary | undefined;
      readonly missionByLink: Map<string, ChiefOfStaffMission>;
    }
  >();
  let previousFleet: FlatNavThreadsResult | undefined;
  let previousTelemetry: ReadonlyMap<string, TelemetryChildSummary> | undefined;
  let index: MissionsBySupervisor = new Map();

  const toMission = (
    { summary, launched, watched, wakeGroups }: MissionLink,
    telemetry: TelemetryChildSummary | undefined,
  ): ChiefOfStaffMission => {
    let cached = missionsBySummary.get(summary);
    if (cached === undefined || cached.telemetry !== telemetry) {
      cached = { telemetry, missionByLink: new Map() };
      missionsBySummary.set(summary, cached);
    }
    const linkKey = JSON.stringify([launched, watched, wakeGroups]);
    const known = cached.missionByLink.get(linkKey);
    if (known !== undefined) return known;
    const { thread } = summary;
    const status = resolveNavSummaryStatus(summary, telemetry, thread.lastVisitedAt ?? null);
    const mission: ChiefOfStaffMission = {
      id: thread.id,
      thread,
      status,
      group: summary.settled ? "settled" : (missionBucket(status) ?? "idle"),
      activeSubagentCount: Math.max(summary.activeSubagentCount, telemetry?.activeCount ?? 0),
      launched,
      watched,
      wakeGroups,
    };
    cached.missionByLink.set(linkKey, mission);
    return mission;
  };

  return (state: Pick<CockpitStoreState, "shell" | "subagentTelemetryByKey">) => {
    const fleet = selectFleet(state);
    const telemetryByThreadId = selectTelemetry(state);
    if (fleet === previousFleet && telemetryByThreadId === previousTelemetry) return index;
    previousFleet = fleet;
    previousTelemetry = telemetryByThreadId;
    index = new Map(
      Array.from(indexMissionLinks(fleet).bySupervisor, ([supervisorId, links]) => [
        supervisorId,
        links
          .map((link) => toMission(link, telemetryByThreadId.get(link.summary.thread.id)))
          .toSorted(compareMissions),
      ]),
    );
    return index;
  };
}

let indexMissions = createMissionIndexer();
registerSessionTeardown(() => {
  indexMissions = createMissionIndexer();
});

/**
 * The missions one Chief of Staff launched or watches, most urgent first. The header pill and the
 * missions strip both read this list.
 */
export function selectChiefOfStaffMissions(
  state: Pick<CockpitStoreState, "shell" | "subagentTelemetryByKey">,
  threadId: string,
): ReadonlyArray<ChiefOfStaffMission> {
  return indexMissions(state).get(threadId) ?? NO_MISSIONS;
}

export function summarizeMissions(
  missions: ReadonlyArray<ChiefOfStaffMission>,
): ChiefOfStaffMissionSummary {
  if (missions.length === 0) return NO_MISSION_SUMMARY;
  const count = (matches: (mission: ChiefOfStaffMission) => boolean) =>
    missions.reduce((total, mission) => total + Number(matches(mission)), 0);
  return {
    blockedCount: count(({ group }) => group === "blocked"),
    liveCount: count(({ group }) => group === "live"),
    failedCount: count(({ group }) => group === "failed"),
    watchingCount: count((mission) => mission.watched && isAtRest(mission)),
    totalCount: missions.length,
  };
}

export function hasMissionActivity(summary: ChiefOfStaffMissionSummary): boolean {
  return summary.blockedCount + summary.liveCount + summary.failedCount + summary.watchingCount > 0;
}

/**
 * The roster in its given order, with each wake group gathered where its most urgent mission
 * stands. A mission watched for two groups is listed in both, since each group waits for it.
 */
export function groupMissionRoster(
  missions: ReadonlyArray<ChiefOfStaffMission>,
): ReadonlyArray<ChiefOfStaffMission | MissionWakeGroup> {
  const members = new Map<string, ChiefOfStaffMission[]>();
  const roster: Array<ChiefOfStaffMission | string> = [];
  for (const mission of missions) {
    if (mission.wakeGroups.length === 0) roster.push(mission);
    for (const wakeGroup of mission.wakeGroups) {
      const known = members.get(wakeGroup);
      if (known !== undefined) {
        known.push(mission);
        continue;
      }
      members.set(wakeGroup, [mission]);
      roster.push(wakeGroup);
    }
  }
  return roster.map((entry) => {
    if (typeof entry !== "string") return entry;
    const grouped = members.get(entry)!;
    const { blockedCount, failedCount } = summarizeMissions(grouped);
    const settledCount = grouped.filter(hasEnded).length;
    return { wakeGroup: entry, missions: grouped, settledCount, blockedCount, failedCount };
  });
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

type WatchTarget = Pick<ThreadWatchSource, "targetThreadId" | "requestId">;
type AttentionTarget = Pick<AttentionInboxRow, "destination" | "focus">;

interface WaitingRequest {
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly id: string;
  readonly kind: NonNullable<
    WireOrchestrationV2ThreadShell["pendingOperatorActions"]
  >[number]["kind"];
}

interface WaitingRequests {
  readonly known: ReadonlyArray<WaitingRequest>;
  /** Threads that wait on more requests than their shell row names, because the server caps it. */
  readonly capped: ReadonlyArray<WireOrchestrationV2ThreadShell>;
}

const waitingRequests = new WeakMap<ThreadsById, WaitingRequests>();

/** Every request a live thread waits on, in one pass per shell version. */
function indexWaitingRequests(threadsById: ThreadsById): WaitingRequests {
  const cached = waitingRequests.get(threadsById);
  if (cached !== undefined) return cached;
  const known: WaitingRequest[] = [];
  const capped: WireOrchestrationV2ThreadShell[] = [];
  for (const thread of Object.values(threadsById)) {
    if (!isLiveShellThread(thread)) continue;
    const listed = thread.pendingOperatorActions ?? [];
    for (const { id, kind } of listed) known.push({ thread, id, kind });
    let namedCount = listed.length;
    const request = thread.pendingRuntimeRequest;
    if (request !== null && !listed.some(({ id }) => id === request.id)) {
      const kind = request.kind === "user_input" ? "question" : "approval";
      known.push({ thread, id: request.id, kind });
      if (isRuntimeRequestOperatorTargeted(thread)) namedCount += 1;
    }
    if ((thread.pendingOperatorActionCount ?? 0) > namedCount) capped.push(thread);
  }
  const index = { known, capped };
  waitingRequests.set(threadsById, index);
  return index;
}

/** Whether a thread is the watched one or a subagent working for it, at any depth. */
function worksFor(
  threadsById: ThreadsById,
  thread: WireOrchestrationV2ThreadShell,
  targetThreadId: string,
): boolean {
  if (findChildAttentionOwner(threadsById, thread) === targetThreadId) return true;
  const seen = new Set<string>();
  let current: WireOrchestrationV2ThreadShell | undefined = thread;
  while (current !== undefined && !seen.has(current.id)) {
    if (current.id === targetThreadId) return true;
    const { lineage }: WireOrchestrationV2ThreadShell = current;
    if (lineage.relationshipToParent !== "subagent" || lineage.parentThreadId === null)
      return false;
    seen.add(current.id);
    current = threadsById[lineage.parentThreadId];
  }
  return false;
}

/** Where the request a blocked wake reported still waits, or `null` once it was answered. */
export function resolveWatchPendingAttention(
  { shell }: Pick<CockpitStoreState, "shell">,
  { targetThreadId, requestId }: WatchTarget,
): AttentionTarget | null {
  const { threadsById } = shell;
  if (!isLiveShellThread(threadsById[targetThreadId])) return null;
  // A wake that names no request can only point at whatever the thread waits on now.
  if (requestId === undefined) {
    return resolveThreadAttention(shell, targetThreadId, "approval") ?? null;
  }
  const { known, capped } = indexWaitingRequests(threadsById);
  const match = known.find(
    ({ id, thread }) => id === requestId && worksFor(threadsById, thread, targetThreadId),
  );
  if (match !== undefined) {
    const { kind, thread } = match;
    const owner = findChildAttentionOwner(threadsById, thread);
    return {
      destination: owner ?? thread.id,
      focus: {
        requestId,
        childKey: owner === null ? null : thread.id,
        sourceAction: { threadId: thread.id, kind },
      },
    };
  }
  // Only the thread's own view lists a request its capped row leaves out.
  const holder = capped.find((thread) => worksFor(threadsById, thread, targetThreadId));
  if (holder === undefined) return null;
  return {
    destination: holder.id,
    focus: {
      requestId,
      childKey: null,
      sourceAction: { threadId: holder.id, kind: "approval" },
    },
  };
}

export function reviewWatchAttention(source: WatchTarget): void {
  const state = useCockpitStore.getState();
  const attention = resolveWatchPendingAttention(state, source);
  if (attention !== null) state.jumpToAttention(attention.destination, attention.focus);
}

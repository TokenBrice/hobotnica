import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2ActiveThreadWatchSummary,
  WireOrchestrationV2ThreadShell,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";

import type { CockpitStoreState } from "./cockpitStore.ts";
import { formatCompactTokens } from "./cockpitHelpers.ts";
import { isProjectActive } from "./constellationTopbarSummary.ts";
import {
  resolveRootTone,
  selectFleetIndex,
  selectFleetScope,
  type FleetIndexSourceState,
  type FleetProviderAttribution,
  type FleetRootSlice,
  type FleetRootTone,
  type FleetScope,
  type FleetSharedEditPath,
  type FleetTask,
} from "./fleetIndex.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";
import { resolveLegacyPullRequestLink } from "./legacyPullRequestLink.ts";
import type { ThreadCardStatus } from "./shellReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "./store/pendingLaunch.ts";
import { parseIsoMs } from "./valueHelpers.ts";

export type ConstellationSourceState = FleetIndexSourceState;

export interface ConstellationFilter {
  readonly projectId?: string | null | undefined;
  /** Keep settled root threads (and clusters made only of them). */
  readonly includeSettled?: boolean | undefined;
  /** Drop unsettled root threads; implies `includeSettled`. */
  readonly settledOnly?: boolean | undefined;
}

export type ConstellationThreadTone = FleetRootTone;

export interface ConstellationThreadNode {
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly status: ThreadCardStatus;
  readonly tone: ConstellationThreadTone;
  readonly settled: boolean;
  /** Active plus paused child tasks, nested delegates included. */
  readonly activeAgentCount: number;
  readonly updatedAtMs: number;
}

export interface ConstellationAgentNode {
  readonly agent: FleetAgentEntry;
  /** The listed root the seat resolves to, even when a nested delegate reported it. */
  readonly owningThreadId: string;
  /** Stable task identity (root plus subagent ID). */
  readonly taskId: string;
  /** 0 for direct children of the root, +1 per nested delegate thread. */
  readonly depth: number;
  readonly provider: FleetProviderAttribution;
  readonly cwd: string | null;
  readonly totalTokens: number | null;
  readonly colliding: boolean;
}

export interface ConstellationCollision {
  readonly threadId: string;
  readonly path: string;
  readonly seatKeys: ReadonlyArray<string>;
  readonly seatTitles: ReadonlyArray<string>;
  readonly taskIds: ReadonlyArray<string>;
  readonly workingDirectories: ReadonlyArray<string | null>;
  readonly directoryRelation: FleetSharedEditPath["directoryRelation"];
}

export interface ConstellationPullRequestBadge {
  readonly threadId: string;
  readonly number: number;
  readonly url: string;
  readonly repository: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly count: number;
}

interface ConstellationWatchPeer {
  readonly threadId: string;
  readonly title: string;
  readonly watchCount: number;
  readonly wakeGroups: ReadonlyArray<string>;
}

/** One orchestrating root thread and its orbiting subagents, without a wrapping project hub node. */
export interface ConstellationSystem {
  readonly thread: ConstellationThreadNode;
  readonly chiefOfStaffScope: "global" | "project" | null;
  readonly launchedByThreadId: string | null;
  readonly launcher: WireOrchestrationV2ThreadShell | null;
  /** Loaded roots, including settled children hidden by the current map scope. */
  readonly launchedThreadIds: ReadonlyArray<string>;
  readonly launchedThreads: ReadonlyArray<ConstellationThreadNode>;
  readonly activeWatches: ReadonlyArray<WireOrchestrationV2ActiveThreadWatchSummary>;
  readonly watchTargets: ReadonlyArray<ConstellationWatchPeer>;
  readonly watchedBy: ReadonlyArray<ConstellationWatchPeer>;
  readonly watchedByThreadIds: ReadonlyArray<string>;
  readonly projectId: string;
  readonly project: WireOrchestrationProjectShell | null;
  readonly projectTitle: string;
  readonly agents: ReadonlyArray<ConstellationAgentNode>;
  readonly collisions: ReadonlyArray<ConstellationCollision>;
  readonly pullRequest: ConstellationPullRequestBadge | null;
  readonly worktreeBranch: string | null;
  readonly worktreePath: string | null;
  readonly needsYouCount: number;
  readonly unreportedTaskCount: number;
  readonly tokenTotal: number;
}

const TONE_RANK: Readonly<Record<ConstellationThreadTone, number>> = {
  running: 0,
  needs_you: 1,
  failed: 2,
  idle: 3,
};

function compareThreadNodes(left: ConstellationThreadNode, right: ConstellationThreadNode) {
  return (
    Number(left.settled) - Number(right.settled) ||
    TONE_RANK[left.tone] - TONE_RANK[right.tone] ||
    right.updatedAtMs - left.updatedAtMs ||
    left.thread.id.localeCompare(right.thread.id)
  );
}

function normalizePath(path: string | null | undefined): string | null {
  const trimmed = path?.trim().replace(/[\\/]+$/u, "");
  return trimmed ? trimmed : null;
}

function buildThreadNode(root: FleetRootSlice): ConstellationThreadNode {
  return {
    thread: root.thread,
    status: root.status,
    tone: resolveRootTone(root.status),
    settled: root.settled,
    activeAgentCount: root.liveTasks.length,
    updatedAtMs: parseIsoMs(root.thread.updatedAt) ?? 0,
  };
}

function resolvePullRequestBadge(
  thread: WireOrchestrationV2ThreadShell,
): ConstellationPullRequestBadge | null {
  const links = thread.pullRequests ?? [];
  const legacy = links.length === 0 ? resolveLegacyPullRequestLink(thread) : null;
  const primary: WireThreadPullRequestLink | null =
    links.find((link) => link.snapshot?.state === "open") ?? links[0] ?? legacy;
  if (primary === null) return null;
  return {
    threadId: thread.id,
    number: primary.number,
    url: primary.url,
    repository: primary.repository,
    state: primary.snapshot?.state ?? "open",
    isDraft: primary.snapshot?.isDraft === true,
    count: Math.max(1, links.length),
  };
}

function toCollision(shared: FleetSharedEditPath): ConstellationCollision {
  return {
    threadId: shared.rootThreadId,
    path: shared.path,
    seatKeys: shared.seatKeys,
    seatTitles: shared.seatTitles,
    taskIds: shared.taskIds,
    workingDirectories: shared.workingDirectories,
    directoryRelation: shared.directoryRelation,
  };
}

function isTaskFailed(task: FleetTask): boolean {
  return task.agent.isFailed || task.agent.phase === "failed";
}

/**
 * Collects live tasks plus failed tasks from the root's active or latest wave so terminal
 * failures remain visible on the star map without inflating live token or collision totals.
 */
function buildAgentNodes(root: FleetRootSlice): ReadonlyArray<ConstellationAgentNode> {
  const colliding = new Set(root.sharedEditPaths.flatMap((shared) => shared.taskIds));
  const included = new Map<string, FleetTask>();
  for (const task of root.liveTasks) included.set(task.taskId, task);

  // Determine the current wave IDs: any wave with live tasks, else the root's latest wave.
  const activeWaveIds = new Set<string>();
  for (const task of root.liveTasks) {
    if (task.agent.waveId !== null) activeWaveIds.add(task.agent.waveId);
  }
  let latestWaveId: string | null = null;
  if (activeWaveIds.size === 0) {
    let latestStarted = -1;
    for (const task of root.tasks) {
      if (task.agent.waveId !== null && task.agent.startedAtMs >= latestStarted) {
        latestStarted = task.agent.startedAtMs;
        latestWaveId = task.agent.waveId;
      }
    }
  }
  for (const task of root.tasks) {
    if (included.has(task.taskId) || !isTaskFailed(task)) continue;
    const waveMatches =
      activeWaveIds.size > 0
        ? task.agent.waveId === null || activeWaveIds.has(task.agent.waveId)
        : latestWaveId === null || task.agent.waveId === latestWaveId;
    if (waveMatches) included.set(task.taskId, task);
  }

  return [...included.values()].map((task) => ({
    agent: task.agent,
    owningThreadId: root.thread.id,
    taskId: task.taskId,
    depth: task.depth,
    provider: task.provider,
    cwd: task.cwd,
    totalTokens: task.totalTokens,
    colliding: colliding.has(task.taskId),
  }));
}

/** Scoped fleet for `filter`, sharing one reconciled index across every selector. */
function selectConstellationScope(
  state: ConstellationSourceState,
  filter: ConstellationFilter = {},
): FleetScope {
  return selectFleetScope(selectFleetIndex(state), filter);
}

function computeRootNeedsYouCount(root: FleetRootSlice): number {
  const waiting = root.liveTasks.reduce(
    (count, { agent }) =>
      count +
      Math.max(
        agent.operatorPendingActionCount,
        Number(agent.isPaused || agent.phase === "awaiting_approval"),
      ),
    0,
  );
  return Math.max(root.status.attentionCount, root.ownRequestCount + waiting);
}

function resolveTaskProjectId(
  threadsById: ConstellationSourceState["shell"]["threadsById"],
  task: FleetTask,
): string | null {
  if (task.projectId !== null) return task.projectId;
  if (task.agent.childThreadId !== null) {
    return threadsById[task.agent.childThreadId]?.projectId ?? null;
  }
  return null;
}

/** Unowned live tasks belonging to non-archived projects (or with unknown project). */
export function selectVisibleUnownedTasks(
  state: ConstellationSourceState,
  filter: Pick<ConstellationFilter, "includeSettled" | "settledOnly"> = {},
): ReadonlyArray<FleetTask> {
  const scope = selectConstellationScope(state, {
    includeSettled: filter.includeSettled,
    settledOnly: filter.settledOnly,
  });
  return scope.unowned.filter((task) =>
    isProjectActive(state.shell.projectsById, resolveTaskProjectId(state.shell.threadsById, task)),
  );
}

function indexThreadWatches(
  thread: WireOrchestrationV2ThreadShell,
  activeWatches: ConstellationSystem["activeWatches"],
  threads: ConstellationSourceState["shell"]["threadsById"],
  incoming: Map<string, ConstellationWatchPeer[]>,
) {
  const groups = new Map<string, { count: number; names: Set<string> }>();
  for (const { targetThreadId, wakeGroup } of activeWatches) {
    if (targetThreadId === thread.id) continue;
    const group = groups.get(targetThreadId) ?? { count: 0, names: new Set<string>() };
    group.count++;
    if (wakeGroup) group.names.add(wakeGroup);
    groups.set(targetThreadId, group);
  }
  return [...groups.keys()].sort().map((threadId) => {
    const { count: watchCount, names } = groups.get(threadId)!;
    const wakeGroups = [...names].sort();
    const watchers = incoming.get(threadId) ?? [];
    watchers.push({
      threadId: thread.id,
      title: thread.title || thread.id,
      watchCount,
      wakeGroups,
    });
    incoming.set(threadId, watchers);
    return { threadId, title: threads[threadId]?.title || threadId, watchCount, wakeGroups };
  });
}

/** Flat orchestrator-first star systems across all projects (no project hub grouping). */
export function selectConstellationSystems(
  state: ConstellationSourceState,
  filter: Pick<ConstellationFilter, "includeSettled" | "settledOnly"> = {},
): ReadonlyArray<ConstellationSystem> {
  const index = selectFleetIndex(state);
  const scope = selectFleetScope(index, filter);
  const children = new Map<string, ConstellationThreadNode[]>();
  const { projectsById, threadsById } = state.shell;
  const visiblePeer = (id: string) =>
    isProjectActive(projectsById, threadsById[id]?.projectId ?? null);
  const outgoing = new Map<string, Pick<ConstellationSystem, "activeWatches" | "watchTargets">>();
  const incoming = new Map<string, ConstellationWatchPeer[]>();
  for (const root of index.roots) {
    const { launchedByThreadId, id, projectId, activeThreadWatches } = root.thread;
    if (!isProjectActive(projectsById, projectId)) continue;
    if (activeThreadWatches?.length) {
      const activeWatches = activeThreadWatches.filter(({ targetThreadId }) =>
        visiblePeer(targetThreadId),
      );
      outgoing.set(id, {
        activeWatches,
        watchTargets: indexThreadWatches(root.thread, activeWatches, threadsById, incoming),
      });
    }
    if (launchedByThreadId == null || launchedByThreadId === id) continue;
    const group = children.get(launchedByThreadId) ?? [];
    group.push(buildThreadNode(root));
    children.set(launchedByThreadId, group);
  }
  return scope.roots
    .filter((root) => isProjectActive(projectsById, root.thread.projectId))
    .map((root): ConstellationSystem => {
      const thread = buildThreadNode(root);
      const agents = buildAgentNodes(root);
      const project = projectsById[root.thread.projectId] ?? null;
      const origin = root.thread.launchedByThreadId;
      const launchedByThreadId = origin != null && visiblePeer(origin) ? origin : null;
      const watches = outgoing.get(root.thread.id);
      const launchedThreads = children.get(root.thread.id)?.sort(compareThreadNodes) ?? [];
      const watchedBy =
        incoming.get(root.thread.id)?.sort((a, b) => a.threadId.localeCompare(b.threadId)) ?? [];
      return {
        thread,
        chiefOfStaffScope: root.thread.chiefOfStaffScope ?? null,
        launchedByThreadId,
        launcher: launchedByThreadId === null ? null : (threadsById[launchedByThreadId] ?? null),
        launchedThreadIds: launchedThreads.map((child) => child.thread.id),
        launchedThreads,
        activeWatches: watches?.activeWatches ?? [],
        watchTargets: watches?.watchTargets ?? [],
        watchedBy,
        watchedByThreadIds: watchedBy.map((watcher) => watcher.threadId),
        projectId: root.thread.projectId,
        project,
        projectTitle: project?.title ?? root.thread.projectId,
        agents,
        collisions: root.sharedEditPaths.map(toCollision),
        pullRequest: resolvePullRequestBadge(root.thread),
        worktreeBranch: root.thread.branch,
        worktreePath: normalizePath(root.thread.worktreePath),
        needsYouCount: computeRootNeedsYouCount(root),
        unreportedTaskCount: root.unreportedTaskCount,
        tokenTotal: root.liveTasks.reduce((total, task) => total + (task.totalTokens ?? 0), 0),
      };
    })
    .toSorted(
      (left, right) =>
        Number(left.thread.settled) - Number(right.thread.settled) ||
        Number(right.collisions.length > 0) - Number(left.collisions.length > 0) ||
        compareThreadNodes(left.thread, right.thread),
    );
}

/** Formats optional token telemetry, returning "--" when unreported instead of falsely showing 0. */
export function formatConstellationTokens(tokens: number | null | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return "--";
  return formatCompactTokens(tokens);
}

/** Unarchived projects for selectors, by title. */
export function selectConstellationProjects(
  state: Pick<ConstellationSourceState, "shell">,
): ReadonlyArray<WireOrchestrationProjectShell> {
  return Object.values(state.shell.projectsById)
    .filter((project) => project.archivedAt == null)
    .toSorted((left, right) => left.title.localeCompare(right.title));
}

/* Live fiber vocabulary shared by Constellation tentacles and Synapse wave fibers. */

export type FiberPhase = "tool" | "thinking" | "gate" | "failed" | "idle";

export interface FiberPoint {
  readonly x: number;
  readonly y: number;
}

export type FiberCurve = readonly [FiberPoint, FiberPoint, FiberPoint, FiberPoint];

const FIBER_STROKE_MIN = 1.3;
const FIBER_STROKE_MAX = 3.2;
const FIBER_PACKET_COUNT = 3;
// Packets stay off the hub and seat anchors so they never sit under an endpoint glyph.
const FIBER_PACKET_START = 0.14;
const FIBER_PACKET_SPAN = 0.72;

const round = (value: number, digits: number) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/** Gates and faults outrank whatever tool is running, matching the neural tape classifier. */
export function resolveFiberPhase(
  agent: Pick<FleetAgentEntry, "phase" | "operatorPendingActionCount" | "isFailed">,
): FiberPhase {
  if (agent.isFailed || agent.phase === "failed") return "failed";
  if (agent.phase === "awaiting_approval" || agent.operatorPendingActionCount > 0) return "gate";
  if (agent.phase === "tool_running") return "tool";
  if (agent.phase === "thinking") return "thinking";
  return "idle";
}

/** Token-scaled fiber width, linear between FIBER_STROKE_MIN and FIBER_STROKE_MAX. */
export function fiberStrokeWidth(tokens: number | null | undefined, maxTokens: number): number {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0 || maxTokens <= 0) {
    return FIBER_STROKE_MIN;
  }
  const ratio = Math.min(1, tokens / maxTokens);
  return round(FIBER_STROKE_MIN + (FIBER_STROKE_MAX - FIBER_STROKE_MIN) * ratio, 2);
}

/** Three evenly spaced packet positions (0..1 along the fiber), phased by `(toolCount % 5) / 5`. */
export function fiberPacketOffsets(toolCount: number): ReadonlyArray<number> {
  const count = Number.isFinite(toolCount) ? Math.trunc(toolCount) : 0;
  const phase = (((count % 5) + 5) % 5) / 5;
  return Array.from({ length: FIBER_PACKET_COUNT }, (_, index) =>
    round(FIBER_PACKET_START + FIBER_PACKET_SPAN * ((phase + index / FIBER_PACKET_COUNT) % 1), 3),
  );
}

export function cubicBezierPoint(t: number, curve: FiberCurve): FiberPoint {
  const [p0, p1, p2, p3] = curve;
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: round(a * p0.x + b * p1.x + c * p2.x + d * p3.x, 2),
    y: round(a * p0.y + b * p1.y + c * p2.y + d * p3.y, 2),
  };
}

export function fiberCurvePath(curve: FiberCurve): string {
  const [p0, p1, p2, p3] = curve;
  return `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${p3.x} ${p3.y}`;
}

export function diamondPoints(center: FiberPoint, radius: number): string {
  const { x, y } = center;
  return `${round(x, 2)},${round(y - radius, 2)} ${round(x + radius, 2)},${round(y, 2)} ${round(x, 2)},${round(y + radius, 2)} ${round(x - radius, 2)},${round(y, 2)}`;
}

export type MissionDraftState = Pick<
  CockpitStoreState,
  "updateThreadDraft" | "selectThread" | "setSelectedProjectFilterId"
>;

export interface MissionDraftInput {
  /** Repo rosters only match inside their project, so their drafts pin the project filter. */
  readonly projectId?: string | null | undefined;
  /** Leading roster keyword the composer matches; skipped when the draft already starts with it. */
  readonly rosterKeyword?: string | null | undefined;
  /** Appended after any existing draft text, separated by a blank line. */
  readonly directive?: string | undefined;
}

/** Folds a roster tag and directive into the existing new-thread draft text. */
function composeMissionDraftText(current: string, input: MissionDraftInput): string {
  const directive = input.directive?.trim() ?? "";
  const body =
    directive.length === 0
      ? current
      : current.trim().length === 0
        ? directive
        : `${current.trimEnd()}\n\n${directive}`;
  const keyword = input.rosterKeyword?.trim() ?? "";
  if (keyword.length === 0) return body;
  const tagged = new RegExp(`^\\s*${keyword.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "iu");
  if (tagged.test(body)) return body;
  return body.trim().length === 0 ? `${keyword}: ` : `${keyword}: ${body.trimStart()}`;
}

/** Opens the new-mission draft (Synapse lens) prefilled with a roster tag and directive. */
export function openMissionDraft(state: MissionDraftState, input: MissionDraftInput): void {
  if (input.projectId) state.setSelectedProjectFilterId(input.projectId);
  state.updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
    ...current,
    text: composeMissionDraftText(current.text, input),
  }));
  state.selectThread(null);
}

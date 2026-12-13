import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
} from "@hobotnica/contracts/cockpitWireTypes";

import { rootSession } from "./chatWorkspace.ts";
import type { CockpitStoreState } from "./cockpitStore.ts";
import { selectThreadFleet, type FleetAgentEntry } from "./fleetReducer.ts";
import {
  findChildAttentionOwner,
  indexChildNeedsYouCounts,
  isListedOrchestratorThread,
  isLiveShellThread,
  isThreadSettled,
  resolveThreadCardStatus,
  selectChildPendingOperatorActionsForRoot,
  type ShellState,
  type ThreadCardStatus,
} from "./shellReducer.ts";
import { groupSharedEditPaths } from "./subagentDetails.ts";
import { resolveAgentCwd, resolveTotalTokens } from "./subagentFormat.ts";
import type { ActiveThreadState } from "./threadSync.ts";

export type FleetIndexSourceState = Pick<
  CockpitStoreState,
  "shell" | "activeThread" | "subagentTelemetryByKey" | "threadSubagentsByThreadId" | "providers"
> & {
  /** Mounted root sessions by thread ID; `activeThread` stays the fallback projection. */
  readonly rootThreadsById?: Readonly<Record<string, ActiveThreadState>> | undefined;
};

type ThreadsById = ShellState["threadsById"];

/* Provider attribution */

/** Bucket key for live work whose provider instance cannot be determined. */
const UNKNOWN_PROVIDER_BUCKET = "\u0000unknown";

export type FleetProviderAttribution =
  /** Reported instance ID matches a configured provider. */
  | { readonly kind: "exact"; readonly instanceId: string }
  /** Driver-only report with exactly one configured instance of that driver. */
  | { readonly kind: "inferred"; readonly instanceId: string; readonly driver: string }
  /** Reported instance ID that no configured provider carries; the ID is kept as reported. */
  | { readonly kind: "reported"; readonly instanceId: string }
  /** No instance and zero or several candidates for the driver. */
  | {
      readonly kind: "unknown";
      readonly driver: string | null;
      readonly candidateInstanceIds: ReadonlyArray<string>;
    };

export function attributeProvider(
  report: {
    readonly providerInstanceId: string | null;
    readonly providerDriver?: string | null | undefined;
  },
  providers: ReadonlyArray<Pick<WireProviderStatus, "instanceId" | "driver">>,
): FleetProviderAttribution {
  const instanceId = report.providerInstanceId;
  if (instanceId !== null) {
    return providers.some((provider) => provider.instanceId === instanceId)
      ? { kind: "exact", instanceId }
      : { kind: "reported", instanceId };
  }
  const driver = report.providerDriver ?? null;
  const candidateInstanceIds =
    driver === null
      ? []
      : providers.filter((provider) => provider.driver === driver).map((p) => p.instanceId);
  const [only] = candidateInstanceIds;
  return driver !== null && only !== undefined && candidateInstanceIds.length === 1
    ? { kind: "inferred", instanceId: only, driver }
    : { kind: "unknown", driver, candidateInstanceIds };
}

function providerBucketKey(attribution: FleetProviderAttribution): string {
  return attribution.kind === "unknown" ? UNKNOWN_PROVIDER_BUCKET : attribution.instanceId;
}

/* Index */

export interface FleetTask {
  /** Owning root plus subagent ID: survives runtime key changes and never merges follow-ups. */
  readonly taskId: string;
  readonly agent: FleetAgentEntry;
  /** Listed root the task resolves to; null when its ownership chain is broken. */
  readonly rootThreadId: string | null;
  /** Thread whose fleet reported the task (the root, or a nested delegate). */
  readonly owningThreadId: string;
  readonly projectId: string | null;
  /** 0 for direct children of the root, +1 per nested delegate thread. */
  readonly depth: number;
  readonly provider: FleetProviderAttribution;
  readonly cwd: string | null;
  readonly totalTokens: number | null;
}

export interface FleetChildAttention {
  /** Child approvals, questions, secrets and paused tasks owned by the root. */
  readonly childPendingCount: number;
  /** Child approvals, questions and secrets, excluding paused tasks. */
  readonly childRequestCount: number;
  readonly childNeedsApproval: boolean;
  readonly childNeedsInput: boolean;
  readonly childHasPausedTask: boolean;
}

export interface FleetSharedEditPath {
  readonly rootThreadId: string;
  readonly path: string;
  readonly taskIds: ReadonlyArray<string>;
  readonly seatKeys: ReadonlyArray<string>;
  readonly seatTitles: ReadonlyArray<string>;
  readonly workingDirectories: ReadonlyArray<string | null>;
  /** Whether the editors share one checkout; unknown when any directory is unreported. */
  readonly directoryRelation: "same" | "different" | "unknown";
}

export interface FleetRootSlice {
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly settled: boolean;
  /** Current run on the root itself. */
  readonly running: boolean;
  readonly status: ThreadCardStatus;
  readonly rootProvider: FleetProviderAttribution;
  /** The root's own approvals, questions and secrets; paused-task entries are excluded. */
  readonly ownRequestCount: number;
  /** Live children the shell reports beyond the loaded tasks; their providers are unknown. */
  readonly unreportedTaskCount: number;
  /** Every loaded task, nested delegates included. */
  readonly tasks: ReadonlyArray<FleetTask>;
  /** Active or paused tasks. */
  readonly liveTasks: ReadonlyArray<FleetTask>;
  readonly activeCount: number;
  readonly pausedCount: number;
  readonly attention: FleetChildAttention;
  /** Shared edit/write paths among active tasks of this root. */
  readonly sharedEditPaths: ReadonlyArray<FleetSharedEditPath>;
}

export interface FleetIndex {
  /** Listed, live roots of every project, settled included. */
  readonly roots: ReadonlyArray<FleetRootSlice>;
  readonly rootsById: ReadonlyMap<string, FleetRootSlice>;
  /** Live tasks whose owner chain cannot reach a known thread; never attached to a guessed root. */
  readonly unowned: ReadonlyArray<FleetTask>;
}

const NO_ATTENTION: FleetChildAttention = {
  childPendingCount: 0,
  childRequestCount: 0,
  childNeedsApproval: false,
  childNeedsInput: false,
  childHasPausedTask: false,
};

const childAttentionCache = new WeakMap<ThreadsById, ReadonlyMap<string, FleetChildAttention>>();

/** Child attention for every root, in one pass per shell version. */
function indexChildAttention(shell: ShellState): ReadonlyMap<string, FleetChildAttention> {
  const cached = childAttentionCache.get(shell.threadsById);
  if (cached !== undefined) return cached;
  const counts = indexChildNeedsYouCounts(shell.threadsById);
  const childrenByOwner = new Map<string, Record<string, WireOrchestrationV2ThreadShell>>();
  if (counts.size > 0) {
    for (const thread of Object.values(shell.threadsById)) {
      if (!isLiveShellThread(thread) || thread.lineage.relationshipToParent !== "subagent")
        continue;
      const owner = findChildAttentionOwner(shell.threadsById, thread);
      if (owner === null || !counts.has(owner)) continue;
      const children = childrenByOwner.get(owner) ?? {};
      children[thread.id] = thread;
      childrenByOwner.set(owner, children);
    }
  }
  const result = new Map<string, FleetChildAttention>();
  for (const [owner, childPendingCount] of counts) {
    const ownerThread = shell.threadsById[owner];
    if (ownerThread === undefined) continue;
    // Owner plus its own children resolve every child back to this owner, so the shared
    // selector stays the single source of action kinds without rescanning the shell per root.
    const actions = selectChildPendingOperatorActionsForRoot(
      { ...shell, threadsById: { ...childrenByOwner.get(owner), [owner]: ownerThread } },
      owner,
    );
    result.set(owner, {
      childPendingCount,
      childRequestCount: actions.length,
      childNeedsApproval: actions.some(
        (action) => action.kind === "approval" || action.kind === "secret",
      ),
      childNeedsInput: actions.some((action) => action.kind === "question"),
      // Paused tasks count toward the index but are not listed as child operator actions.
      childHasPausedTask: childPendingCount > actions.length,
    });
  }
  childAttentionCache.set(shell.threadsById, result);
  return result;
}

type OwnerResolution =
  | { readonly kind: "root"; readonly rootThreadId: string; readonly depth: number }
  | { readonly kind: "hidden" }
  | { readonly kind: "unknown" };

/** Follows subagent lineage to a listed root; a missing link is unknown, never a guessed root. */
function resolveOwnerRoot(threadsById: ThreadsById, threadId: string): OwnerResolution {
  const seen = new Set<string>();
  let id = threadId;
  let depth = 0;
  for (;;) {
    const thread = threadsById[id];
    if (thread === undefined) return { kind: "unknown" };
    if (!isLiveShellThread(thread)) return { kind: "hidden" };
    if (isListedOrchestratorThread(thread)) return { kind: "root", rootThreadId: id, depth };
    if (thread.lineage.relationshipToParent !== "subagent") return { kind: "hidden" };
    seen.add(id);
    const next =
      thread.lineage.parentThreadId ??
      (thread.lineage.rootThreadId === id ? null : thread.lineage.rootThreadId);
    if (next === null || seen.has(next)) return { kind: "unknown" };
    id = next;
    depth += 1;
  }
}

function isLiveTask(agent: FleetAgentEntry): boolean {
  return agent.isActive || agent.isPaused;
}

function collectFleetOwners(state: FleetIndexSourceState): ReadonlySet<string> {
  const owners = new Set<string>(Object.keys(state.threadSubagentsByThreadId));
  for (const entry of Object.values(state.subagentTelemetryByKey)) {
    if (entry.origin === "root") continue;
    owners.add(entry.owningThreadId);
    if (entry.parentThreadId !== null) owners.add(entry.parentThreadId);
  }
  for (const id of Object.keys(state.rootThreadsById ?? {})) owners.add(id);
  if (state.activeThread.threadId !== null) owners.add(state.activeThread.threadId);
  return owners;
}

/** Reads each owner's own mounted session; the foreground slot wins over a stale root copy. */
function selectOwnerFleet(
  state: FleetIndexSourceState,
  sessions: Parameters<typeof rootSession>[0],
  threadId: string,
): ReadonlyArray<FleetAgentEntry> {
  return selectThreadFleet(
    {
      shell: state.shell,
      subagentTelemetryByKey: state.subagentTelemetryByKey,
      threadSubagentsByThreadId: state.threadSubagentsByThreadId,
      activeThread: rootSession(sessions, threadId),
    },
    threadId,
  );
}

function ownRequestCount(thread: WireOrchestrationV2ThreadShell): number {
  const actions = thread.pendingOperatorActions;
  if (Array.isArray(actions) && actions.length > 0) {
    return actions.filter((action) => action.kind !== "paused_task").length;
  }
  if (typeof thread.pendingOperatorActionCount === "number") {
    return Math.max(0, thread.pendingOperatorActionCount);
  }
  return thread.pendingRuntimeRequest === null ? 0 : 1;
}

function directoryRelation(
  directories: ReadonlyArray<string | null>,
): FleetSharedEditPath["directoryRelation"] {
  if (directories.some((dir) => dir === null)) return "unknown";
  return new Set(directories).size === 1 ? "same" : "different";
}

function normalizeDirectory(path: string | null): string | null {
  const trimmed = path?.trim().replace(/[\\/]+$/u, "");
  return trimmed ? trimmed : null;
}

function buildSharedEditPaths(
  rootThreadId: string,
  tasks: ReadonlyArray<FleetTask>,
): ReadonlyArray<FleetSharedEditPath> {
  const editors = tasks.map((task) => ({
    task,
    isActive: task.agent.isActive,
    workingSet: task.agent.workingSet,
  }));
  return groupSharedEditPaths(editors).map(({ path, editors: group }) => {
    const workingDirectories = group.map(({ task }) => normalizeDirectory(task.cwd));
    return {
      rootThreadId,
      path,
      taskIds: group.map(({ task }) => task.taskId),
      seatKeys: group.map(({ task }) => task.agent.key),
      seatTitles: group.map(({ task }) => task.agent.title),
      workingDirectories,
      directoryRelation: directoryRelation(workingDirectories),
    };
  });
}

function buildFleetIndex(state: FleetIndexSourceState): FleetIndex {
  const { shell, providers, subagentTelemetryByKey: telemetry } = state;
  const threadsById = shell.threadsById;
  const owners = collectFleetOwners(state);
  const sessions =
    state.rootThreadsById === undefined
      ? { activeThread: state.activeThread }
      : { activeThread: state.activeThread, rootThreadsById: state.rootThreadsById };
  const attention = indexChildAttention(shell);

  const toTask = (
    agent: FleetAgentEntry,
    rootThreadId: string | null,
    projectId: string | null,
    depth: number,
  ): FleetTask => ({
    taskId: `${rootThreadId ?? agent.owningThreadId}/${agent.subagentId}`,
    agent,
    rootThreadId,
    owningThreadId: agent.owningThreadId,
    projectId,
    depth,
    provider: attributeProvider(agent, providers),
    cwd: resolveAgentCwd(agent, telemetry, threadsById),
    totalTokens: resolveTotalTokens(agent.tokenUsage),
  });

  const tasksByRoot = new Map<string, FleetTask[]>();
  const seenTaskIds = new Set<string>();
  const addTask = (rootThreadId: string, task: FleetTask) => {
    if (seenTaskIds.has(task.taskId)) return;
    seenTaskIds.add(task.taskId);
    const list = tasksByRoot.get(rootThreadId);
    if (list === undefined) tasksByRoot.set(rootThreadId, [task]);
    else list.push(task);
  };

  const rootThreads = Object.values(threadsById).filter(
    (thread) => isLiveShellThread(thread) && isListedOrchestratorThread(thread),
  );
  // Direct fleets first so a seat also reported by a nested delegate keeps the root's view.
  for (const thread of rootThreads) {
    if (!owners.has(thread.id)) continue;
    for (const agent of selectOwnerFleet(state, sessions, thread.id)) {
      addTask(thread.id, toTask(agent, thread.id, thread.projectId, 0));
    }
  }

  const unowned: FleetTask[] = [];
  for (const ownerId of [...owners].toSorted()) {
    const owner = threadsById[ownerId];
    if (owner !== undefined && isLiveShellThread(owner) && isListedOrchestratorThread(owner)) {
      continue;
    }
    const resolution = resolveOwnerRoot(threadsById, ownerId);
    if (resolution.kind === "hidden") continue;
    const fleet = selectOwnerFleet(state, sessions, ownerId);
    if (resolution.kind === "root") {
      const projectId = threadsById[resolution.rootThreadId]?.projectId ?? null;
      for (const agent of fleet) {
        addTask(
          resolution.rootThreadId,
          toTask(agent, resolution.rootThreadId, projectId, resolution.depth),
        );
      }
      continue;
    }
    for (const agent of fleet) {
      if (!isLiveTask(agent)) continue;
      const task = toTask(agent, null, owner?.projectId ?? null, 0);
      if (seenTaskIds.has(task.taskId)) continue;
      seenTaskIds.add(task.taskId);
      unowned.push(task);
    }
  }

  const roots = rootThreads.map((thread): FleetRootSlice => {
    const tasks = tasksByRoot.get(thread.id) ?? [];
    const liveTasks = tasks.filter((task) => isLiveTask(task.agent));
    const childAttention = attention.get(thread.id) ?? NO_ATTENTION;
    const status = resolveThreadCardStatus(thread, {
      activeChildCount: Math.max(liveTasks.length, thread.activeSubagentCount ?? 0),
      ...(childAttention.childPendingCount === 0
        ? {}
        : {
            childPendingCount: childAttention.childPendingCount,
            childNeedsApproval: childAttention.childNeedsApproval,
            childNeedsInput: childAttention.childNeedsInput,
            childHasPausedTask: childAttention.childHasPausedTask,
          }),
    });
    return {
      thread,
      settled: isThreadSettled(thread),
      running: thread.activeRunId !== null,
      status,
      rootProvider: attributeProvider(thread, providers),
      ownRequestCount: ownRequestCount(thread),
      unreportedTaskCount: Math.max(0, (thread.activeSubagentCount ?? 0) - liveTasks.length),
      tasks,
      liveTasks,
      activeCount: liveTasks.filter((task) => task.agent.isActive).length,
      pausedCount: liveTasks.filter((task) => task.agent.isPaused).length,
      attention: childAttention,
      sharedEditPaths: buildSharedEditPaths(thread.id, liveTasks),
    };
  });

  return { roots, rootsById: new Map(roots.map((root) => [root.thread.id, root])), unowned };
}

let lastIndex: { readonly inputs: ReadonlyArray<unknown>; readonly index: FleetIndex } | null =
  null;

/** Reconciles every root once per source change; repeated calls with the same inputs share it. */
export function selectFleetIndex(state: FleetIndexSourceState): FleetIndex {
  const inputs = [
    state.shell,
    state.activeThread,
    state.subagentTelemetryByKey,
    state.threadSubagentsByThreadId,
    state.providers,
    state.rootThreadsById,
  ];
  if (lastIndex !== null && lastIndex.inputs.every((input, index) => input === inputs[index])) {
    return lastIndex.index;
  }
  const index = buildFleetIndex(state);
  lastIndex = { inputs, index };
  return index;
}

/* Scope */

export interface FleetScopeFilter {
  readonly projectId?: string | null | undefined;
  readonly includeSettled?: boolean | undefined;
  /** Drop unsettled roots; implies `includeSettled`. */
  readonly settledOnly?: boolean | undefined;
}

export type FleetRootTone = "running" | "needs_you" | "failed" | "idle";

const RUNNING_KINDS = new Set<ThreadCardStatus["kind"]>([
  "working",
  "goal",
  "preparing",
  "waiting",
]);
const NEEDS_YOU_KINDS = new Set<ThreadCardStatus["kind"]>(["approval", "input", "paused"]);
const FAILED_KINDS = new Set<ThreadCardStatus["kind"]>(["failed", "limited"]);

export function resolveRootTone(status: ThreadCardStatus): FleetRootTone {
  if (RUNNING_KINDS.has(status.kind)) return "running";
  if (NEEDS_YOU_KINDS.has(status.kind)) return "needs_you";
  if (FAILED_KINDS.has(status.kind)) return "failed";
  return "idle";
}

export interface FleetProviderLoad {
  /** Provider instance ID, or `UNKNOWN_PROVIDER_BUCKET`. */
  readonly key: string;
  /** Scoped roots with a current run on this provider; reported apart from child seats. */
  readonly rootRunCount: number;
  readonly liveSeatCount: number;
  readonly pausedSeatCount: number;
  readonly pendingSeatCount: number;
  /** Seats counted here from a driver-only report. */
  readonly inferredSeatCount: number;
  readonly rootThreadIds: ReadonlyArray<string>;
  readonly tasks: ReadonlyArray<FleetTask>;
}

export interface FleetScopeCounts {
  /** Distinct listed roots in scope. */
  readonly rootCount: number;
  /** Roots in scope with a current run. */
  readonly runningRootCount: number;
  readonly needsYouRootCount: number;
  /** Roots with an own or child request; a paused task alone is not a request. */
  readonly pendingRootCount: number;
  readonly limitedRootCount: number;
  /** Unique active child tasks, unowned included; root runs are not seats. */
  readonly liveSeatCount: number;
  /** Paused child tasks, disjoint from `liveSeatCount`. */
  readonly pausedSeatCount: number;
  /** Live child tasks with at least one operator request. */
  readonly pendingSeatCount: number;
  /** Child approvals, questions and secrets owned by scoped roots. */
  readonly childRequestCount: number;
  /** Approvals, questions and secrets on the scoped roots themselves. */
  readonly rootRequestCount: number;
  /** Live children the shell counts but no loaded fleet reports; never attributed. */
  readonly unreportedSeatCount: number;
  /** Active seats in the unknown provider bucket. */
  readonly unknownProviderSeatCount: number;
  /** Active seats without a resolvable owning root. */
  readonly unownedSeatCount: number;
  /** All loaded tasks of scoped roots, terminal ones included; loaded, not authoritative. */
  readonly loadedTaskCount: number;
}

export interface FleetScope {
  readonly roots: ReadonlyArray<FleetRootSlice>;
  readonly unowned: ReadonlyArray<FleetTask>;
  /** Active and paused tasks of scoped roots plus scoped unowned tasks. */
  readonly liveTasks: ReadonlyArray<FleetTask>;
  readonly counts: FleetScopeCounts;
  /** Live load per provider bucket; seat counts sum to `counts.liveSeatCount`. */
  readonly providerLoad: ReadonlyMap<string, FleetProviderLoad>;
}

interface MutableLoad {
  key: string;
  rootRunCount: number;
  liveSeatCount: number;
  pausedSeatCount: number;
  pendingSeatCount: number;
  inferredSeatCount: number;
  rootThreadIds: Set<string>;
  tasks: FleetTask[];
}

export function selectFleetScope(index: FleetIndex, filter: FleetScopeFilter = {}): FleetScope {
  const settledOnly = filter.settledOnly === true;
  const includeSettled = settledOnly || filter.includeSettled === true;
  const projectId = filter.projectId ?? null;
  const roots = index.roots.filter((root) => {
    if (projectId !== null && root.thread.projectId !== projectId) return false;
    return settledOnly ? root.settled : includeSettled || !root.settled;
  });
  const unowned = settledOnly
    ? []
    : index.unowned.filter((task) => projectId === null || task.projectId === projectId);
  const liveTasks = [...roots.flatMap((root) => root.liveTasks), ...unowned];

  const loads = new Map<string, MutableLoad>();
  const loadFor = (key: string) => {
    let load = loads.get(key);
    if (load === undefined) {
      load = {
        key,
        rootRunCount: 0,
        liveSeatCount: 0,
        pausedSeatCount: 0,
        pendingSeatCount: 0,
        inferredSeatCount: 0,
        rootThreadIds: new Set(),
        tasks: [],
      };
      loads.set(key, load);
    }
    return load;
  };
  for (const root of roots) {
    if (!root.running) continue;
    const load = loadFor(providerBucketKey(root.rootProvider));
    load.rootRunCount += 1;
    load.rootThreadIds.add(root.thread.id);
  }
  for (const task of liveTasks) {
    const load = loadFor(providerBucketKey(task.provider));
    if (task.agent.isActive) load.liveSeatCount += 1;
    else load.pausedSeatCount += 1;
    if (task.agent.operatorPendingActionCount > 0) load.pendingSeatCount += 1;
    if (task.provider.kind === "inferred") load.inferredSeatCount += 1;
    if (task.rootThreadId !== null) load.rootThreadIds.add(task.rootThreadId);
    load.tasks.push(task);
  }

  const active = liveTasks.filter((task) => task.agent.isActive);
  return {
    roots,
    unowned,
    liveTasks,
    counts: {
      rootCount: roots.length,
      runningRootCount: roots.filter((root) => root.running).length,
      needsYouRootCount: roots.filter((root) => resolveRootTone(root.status) === "needs_you")
        .length,
      pendingRootCount: roots.filter(
        (root) => root.ownRequestCount > 0 || root.attention.childRequestCount > 0,
      ).length,
      limitedRootCount: roots.filter((root) => root.status.kind === "limited").length,
      liveSeatCount: active.length,
      pausedSeatCount: liveTasks.length - active.length,
      pendingSeatCount: liveTasks.filter((task) => task.agent.operatorPendingActionCount > 0)
        .length,
      childRequestCount: roots.reduce((total, root) => total + root.attention.childRequestCount, 0),
      rootRequestCount: roots.reduce((total, root) => total + root.ownRequestCount, 0),
      unreportedSeatCount: roots.reduce((total, root) => total + root.unreportedTaskCount, 0),
      unknownProviderSeatCount: active.filter((task) => task.provider.kind === "unknown").length,
      unownedSeatCount: unowned.filter((task) => task.agent.isActive).length,
      loadedTaskCount: roots.reduce((total, root) => total + root.tasks.length, 0),
    },
    providerLoad: new Map(
      [...loads.values()].map((load) => [
        load.key,
        { ...load, rootThreadIds: [...load.rootThreadIds] },
      ]),
    ),
  };
}

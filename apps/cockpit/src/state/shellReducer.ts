import type {
  WireOrchestrationProjectShell,
  WireOrchestrationV2AppThread,
  WireOrchestrationV2ChiefOfStaffScope,
  WireOrchestrationV2OlderSettledCursor,
  WireOrchestrationV2OlderSettledThreads,
  WireOrchestrationV2OlderSettledThreadsPage,
  WireOrchestrationV2PendingRuntimeRequestSummary,
  WireOrchestrationV2ShellHttpSnapshot,
  WireOrchestrationV2ShellSnapshot,
  WireOrchestrationV2ShellStreamItem,
  WireOrchestrationV2ThreadShell,
  WireThreadPullRequestLink,
} from "@hobotnica/contracts/cockpitWireTypes";

import { resolveLegacyPullRequestLink } from "./legacyPullRequestLink.ts";
import { activeOrderTier, compareOrderKey } from "./threadOrder.ts";
import { parseIsoMs } from "./valueHelpers.ts";

export interface ShellState {
  readonly cursor: number | null;
  readonly synchronized: boolean;
  readonly snapshotRequired: boolean;
  readonly projectIdentities: string | null;
  readonly projectsById: Readonly<Record<string, WireOrchestrationProjectShell>>;
  readonly threadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly archivedThreadsById: Readonly<Record<string, WireOrchestrationV2ThreadShell>>;
  readonly olderSettled: WireOrchestrationV2OlderSettledThreads | null;
  readonly olderSettledCursor: WireOrchestrationV2OlderSettledCursor | null;
  readonly olderSettledCursorsByProjectId: Readonly<
    Record<string, WireOrchestrationV2OlderSettledCursor | null>
  >;
  readonly pagedOlderSettledIds: ReadonlySet<string>;
  readonly olderSettledGeneration: number;
  readonly olderSettledLoading: boolean;
}

export interface NavThreadSummary {
  readonly thread: WireOrchestrationV2ThreadShell;
  readonly settled: boolean;
  readonly activeSubagentCount: number;
  readonly pendingOperatorActionCount: number;
  readonly primaryPullRequest: WireThreadPullRequestLink | null;
  readonly pullRequestCount: number;
}

export function createInitialShellState(): ShellState {
  return {
    cursor: null,
    synchronized: false,
    snapshotRequired: false,
    projectIdentities: null,
    projectsById: {},
    threadsById: {},
    archivedThreadsById: {},
    olderSettled: null,
    olderSettledCursor: null,
    olderSettledCursorsByProjectId: {},
    pagedOlderSettledIds: new Set(),
    olderSettledGeneration: 0,
    olderSettledLoading: false,
  };
}

function indexById<T extends { readonly id: string }>(items: ReadonlyArray<T>): Record<string, T> {
  const map: Record<string, T> = {};
  for (const item of items) {
    map[item.id] = item;
  }
  return map;
}

/** Structural equality for decoded JSON. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        sameJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
}

type ThreadRows = ShellState["threadsById"];

/** Indexes snapshot rows, keeping the previous object for each unchanged one. */
function indexThreadRows(
  previous: ThreadRows,
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
): Record<string, WireOrchestrationV2ThreadShell> {
  return indexById(
    threads.map((thread) => {
      const prior = previous[thread.id];
      return prior !== undefined && sameJson(prior, thread) ? prior : thread;
    }),
  );
}

/** The previous map when `next` holds the same rows in the same order. */
function reuseThreadRows(previous: ThreadRows, next: ThreadRows): ThreadRows {
  const previousIds = Object.keys(previous);
  const nextIds = Object.keys(next);
  return previousIds.length === nextIds.length &&
    nextIds.every((id, index) => id === previousIds[index] && next[id] === previous[id])
    ? previous
    : next;
}

function totalOlderSettledCount(
  counts: ReadonlyArray<{ readonly projectId: string; readonly count: number }> | undefined,
): number {
  if (!counts) return 0;
  let total = 0;
  for (const entry of counts) {
    total += entry.count;
  }
  return total;
}

export function olderSettledScopeKey(projectIds?: ReadonlyArray<string>): string | null {
  if (!projectIds || projectIds.length === 0) return null;
  return JSON.stringify([...new Set(projectIds)].toSorted());
}

export function selectOlderSettledCursorForScope(
  state: ShellState,
  scope: string | ReadonlyArray<string> | null | undefined,
): WireOrchestrationV2OlderSettledCursor | null {
  const scopeIds =
    typeof scope === "string" ? (scope ? [scope] : null) : scope?.length ? scope : null;
  const scopeKey = scopeIds ? olderSettledScopeKey(scopeIds) : null;
  if (scopeKey === null) return state.olderSettledCursor;
  if (scopeKey in state.olderSettledCursorsByProjectId) {
    return state.olderSettledCursorsByProjectId[scopeKey] ?? null;
  }
  if (state.olderSettled === null) return state.olderSettledCursor;
  if (
    scopeIds!.some(
      (id) =>
        state.olderSettledCursorsByProjectId[olderSettledScopeKey([id])!] !== null &&
        state.olderSettled!.counts.some((entry) => entry.projectId === id && entry.count > 0),
    )
  ) {
    return (
      state.olderSettledCursor ??
      (state.olderSettled.before.length > 0 ? { settledAt: state.olderSettled.before } : null)
    );
  }
  return null;
}

function applyAuthoritativeShellSnapshot(
  state: ShellState,
  snapshot: WireOrchestrationV2ShellSnapshot,
  projectIdentities?: string | null,
): ShellState {
  const nextThreadsById = indexThreadRows(state.threadsById, snapshot.threads);
  const nextArchivedById = indexThreadRows(state.archivedThreadsById, snapshot.archivedThreads);

  const projectsById = indexById(snapshot.projects);
  const olderSettled = snapshot.olderSettled ?? null;
  const hasOlder = olderSettled !== null && totalOlderSettledCount(olderSettled.counts) > 0;
  const sameBefore = hasOlder && state.olderSettled?.before === olderSettled.before;
  const nextCounts = new Map(
    olderSettled?.counts.map(({ projectId, count }) => [projectId, count]),
  );
  const prevCounts = new Map(
    state.olderSettled?.counts.map(({ projectId, count }) => [projectId, count]),
  );
  const changed = (id: string) => (nextCounts.get(id) ?? 0) !== (prevCounts.get(id) ?? 0);
  const countsChanged = [...nextCounts.keys(), ...prevCounts.keys()].some(changed);

  // Recent rows crossing the cutoff can mask a deletion in the older count. Re-page
  // any project that falls short of its expected count, since we can't identify the loss.
  const expectedCounts = new Map(prevCounts);
  if (hasOlder && !sameBefore && state.olderSettled && state.pagedOlderSettledIds.size > 0) {
    for (const row of Object.values(state.threadsById)) {
      if (
        isListedOrchestratorThread(row) &&
        row.settledOverride === "settled" &&
        row.settledAt !== null &&
        !isBeforeIso(row.settledAt, state.olderSettled.before) &&
        isBeforeIso(row.settledAt, olderSettled.before)
      ) {
        expectedCounts.set(row.projectId, (expectedCounts.get(row.projectId) ?? 0) + 1);
      }
    }
  }
  const pagedOlderSettledIds = new Set<string>();
  if (hasOlder) {
    for (const id of state.pagedOlderSettledIds) {
      const row = state.threadsById[id];
      if (!row || id in nextThreadsById || id in nextArchivedById) continue;
      const project = projectsById[row.projectId];
      const count = nextCounts.get(row.projectId) ?? 0;
      if (
        !project ||
        project.archivedAt != null ||
        count === 0 ||
        count < (expectedCounts.get(row.projectId) ?? 0)
      )
        continue;
      if (
        !isListedOrchestratorThread(row) ||
        row.settledOverride !== "settled" ||
        row.settledAt === null ||
        !isBeforeIso(row.settledAt, olderSettled.before)
      )
        continue;
      nextThreadsById[id] = row;
      pagedOlderSettledIds.add(id);
    }
  }

  const nextOlderSettledCursor: WireOrchestrationV2OlderSettledCursor | null = !hasOlder
    ? null
    : sameBefore &&
        !countsChanged &&
        (state.olderSettledCursor === null ||
          isBeforeIso(state.olderSettledCursor.settledAt, olderSettled.before))
      ? state.olderSettledCursor
      : { settledAt: olderSettled.before };

  const nextOlderSettledCursorsByProjectId: Record<
    string,
    WireOrchestrationV2OlderSettledCursor | null
  > = {};
  if (sameBefore) {
    for (const [scopeKey, cursor] of Object.entries(state.olderSettledCursorsByProjectId)) {
      const scopeIds = JSON.parse(scopeKey) as ReadonlyArray<string>;
      if (!scopeIds.some((id) => (nextCounts.get(id) ?? 0) > 0) || scopeIds.some(changed)) {
        continue;
      }
      if (cursor === null || isBeforeIso(cursor.settledAt, olderSettled.before)) {
        nextOlderSettledCursorsByProjectId[scopeKey] = cursor;
      }
    }
  }

  return {
    ...state,
    cursor: snapshot.snapshotSequence,
    snapshotRequired: false,
    projectIdentities:
      projectIdentities === undefined ? state.projectIdentities : projectIdentities,
    projectsById,
    threadsById: reuseThreadRows(state.threadsById, nextThreadsById),
    archivedThreadsById: reuseThreadRows(state.archivedThreadsById, nextArchivedById),
    olderSettled,
    olderSettledCursor: nextOlderSettledCursor,
    olderSettledCursorsByProjectId: nextOlderSettledCursorsByProjectId,
    pagedOlderSettledIds,
    olderSettledGeneration: state.olderSettledGeneration + 1,
    olderSettledLoading: false,
  };
}

export function applyShellHttpSnapshot(
  state: ShellState,
  snapshot: WireOrchestrationV2ShellHttpSnapshot,
): ShellState {
  return applyAuthoritativeShellSnapshot(state, snapshot, snapshot.projectIdentities ?? null);
}

export function applyOlderSettledThreadsPage(
  state: ShellState,
  page: WireOrchestrationV2OlderSettledThreadsPage,
  limit = 25,
  projectIds?: ReadonlyArray<string>,
  changes?: {
    readonly threads: ReadonlyMap<string, number>;
    readonly removedProjects: ReadonlyMap<string, number>;
  },
): ShellState {
  const pagedOlderSettledIds = new Set(state.pagedOlderSettledIds);
  const nextThreadsById: Record<string, WireOrchestrationV2ThreadShell> = { ...state.threadsById };
  for (const thread of page.threads) {
    if ((changes?.removedProjects.get(thread.projectId) ?? -1) > page.snapshotSequence) continue;
    if ((changes?.threads.get(thread.id) ?? -1) > page.snapshotSequence) {
      if (nextThreadsById[thread.id]) pagedOlderSettledIds.add(thread.id);
      continue;
    }
    nextThreadsById[thread.id] = thread;
    pagedOlderSettledIds.add(thread.id);
  }

  const scopeKey = olderSettledScopeKey(projectIds);
  const hasPageCounts = Array.isArray(page.counts) && page.counts.length > 0;

  if (limit === 0) {
    const counts = page.counts ?? [];
    if (scopeKey !== null) {
      const scopeSet = new Set(projectIds!);
      const remainingForScope = counts.reduce(
        (sum, entry) => sum + (scopeSet.has(entry.projectId) ? entry.count : 0),
        0,
      );
      const nextScopeCursor =
        remainingForScope > 0 ? selectOlderSettledCursorForScope(state, projectIds) : null;
      return {
        ...state,
        threadsById: nextThreadsById,
        pagedOlderSettledIds,
        olderSettledCursorsByProjectId: {
          ...state.olderSettledCursorsByProjectId,
          [scopeKey]: nextScopeCursor,
        },
        olderSettledLoading: false,
      };
    }

    const remainingTotal = totalOlderSettledCount(counts);
    const nextCursor = remainingTotal > 0 ? state.olderSettledCursor : null;
    const nextOlderSettled: WireOrchestrationV2OlderSettledThreads | null =
      state.olderSettled === null
        ? remainingTotal > 0 && nextCursor !== null
          ? {
              before: nextCursor.settledAt,
              asOfSequence: page.snapshotSequence,
              counts,
            }
          : null
        : {
            ...state.olderSettled,
            asOfSequence: page.snapshotSequence,
            counts,
          };
    const nextCursorsByProject =
      nextCursor === null
        ? Object.fromEntries([
            ...Object.keys(state.olderSettledCursorsByProjectId).map((key) => [key, null] as const),
            ...(state.olderSettled?.counts ?? []).map(
              (entry) => [olderSettledScopeKey([entry.projectId])!, null] as const,
            ),
          ])
        : state.olderSettledCursorsByProjectId;
    return {
      ...state,
      threadsById: nextThreadsById,
      pagedOlderSettledIds,
      olderSettled: nextOlderSettled,
      olderSettledCursor: nextCursor,
      olderSettledCursorsByProjectId: nextCursorsByProject,
      olderSettledLoading: false,
    };
  }

  const lastThread = page.threads.at(-1);
  const nextCursor: WireOrchestrationV2OlderSettledCursor | null =
    page.nextCursor !== undefined
      ? page.nextCursor
      : page.threads.length >= limit && lastThread?.settledAt != null
        ? { settledAt: lastThread.settledAt, threadId: lastThread.id }
        : null;
  const preservedCounts = hasPageCounts ? page.counts : (state.olderSettled?.counts ?? []);

  if (scopeKey !== null) {
    const nextOlderSettled: WireOrchestrationV2OlderSettledThreads | null =
      state.olderSettled === null
        ? hasPageCounts
          ? {
              before: nextCursor?.settledAt ?? lastThread?.settledAt ?? "",
              asOfSequence: page.snapshotSequence,
              counts: preservedCounts,
            }
          : null
        : {
            ...state.olderSettled,
            asOfSequence: page.snapshotSequence,
            counts: preservedCounts,
          };
    return {
      ...state,
      threadsById: nextThreadsById,
      pagedOlderSettledIds,
      olderSettled: nextOlderSettled,
      olderSettledCursorsByProjectId: {
        ...state.olderSettledCursorsByProjectId,
        [scopeKey]: nextCursor,
      },
      olderSettledLoading: false,
    };
  }

  const nextOlderSettled: WireOrchestrationV2OlderSettledThreads | null =
    state.olderSettled === null
      ? nextCursor !== null || preservedCounts.length > 0
        ? {
            before: nextCursor?.settledAt ?? lastThread?.settledAt ?? "",
            asOfSequence: page.snapshotSequence,
            counts: preservedCounts,
          }
        : null
      : {
          ...state.olderSettled,
          // Keep original `before` watermark whenever counts are preserved so selectors can subtract newly paged-in threads cleanly.
          ...(hasPageCounts && nextCursor !== null ? { before: nextCursor.settledAt } : {}),
          asOfSequence: page.snapshotSequence,
          counts: preservedCounts,
        };

  let nextCursorsByProject = state.olderSettledCursorsByProjectId;
  if (nextCursor === null) {
    const exhausted: Record<string, WireOrchestrationV2OlderSettledCursor | null> = {
      ...state.olderSettledCursorsByProjectId,
    };
    for (const key of Object.keys(exhausted)) {
      exhausted[key] = null;
    }
    for (const entry of preservedCounts) {
      exhausted[olderSettledScopeKey([entry.projectId])!] = null;
    }
    nextCursorsByProject = exhausted;
  } else if (Object.keys(state.olderSettledCursorsByProjectId).length > 0) {
    const advanced: Record<string, WireOrchestrationV2OlderSettledCursor | null> = {
      ...state.olderSettledCursorsByProjectId,
    };
    for (const [projectId, existingCursor] of Object.entries(advanced)) {
      if (existingCursor !== null && isBeforeIso(nextCursor.settledAt, existingCursor.settledAt)) {
        advanced[projectId] = nextCursor;
      }
    }
    nextCursorsByProject = advanced;
  }

  return {
    ...state,
    threadsById: nextThreadsById,
    pagedOlderSettledIds,
    olderSettled: nextOlderSettled,
    olderSettledCursor: nextCursor,
    olderSettledCursorsByProjectId: nextCursorsByProject,
    olderSettledLoading: false,
  };
}

export function applyShellStreamItem(
  state: ShellState,
  item: WireOrchestrationV2ShellStreamItem,
): ShellState {
  switch (item.kind) {
    case "synchronized":
      return {
        ...state,
        // A certified replay moves past events the server filtered out. Without a base snapshot
        // there are no rows for the cursor to describe.
        cursor:
          state.cursor === null || item.throughSequence === undefined
            ? state.cursor
            : Math.max(state.cursor, item.throughSequence),
        synchronized: true,
        snapshotRequired: false,
      };
    case "snapshot-required":
      return { ...state, synchronized: false, snapshotRequired: true };
    case "snapshot": {
      // Enrichment snapshots carry resolved repository identities with empty thread lists and must not wipe threads.
      const isEnrichmentRefresh =
        item.resolvedRepositoryIdentityRoots !== undefined &&
        item.snapshot.threads.length === 0 &&
        item.snapshot.archivedThreads.length === 0;
      if (isEnrichmentRefresh) {
        if (item.snapshot.projects.length === 0) return state;
        const projectsById: Record<string, WireOrchestrationProjectShell> = {
          ...state.projectsById,
        };
        for (const project of item.snapshot.projects) {
          projectsById[project.id] = project;
        }
        return {
          ...state,
          projectsById,
        };
      }
      return applyAuthoritativeShellSnapshot(state, item.snapshot);
    }
    case "project.updated": {
      const nextCursor = Math.max(state.cursor ?? 0, item.sequence);
      return {
        ...state,
        cursor: nextCursor,
        projectsById: {
          ...state.projectsById,
          [item.project.id]: item.project,
        },
      };
    }
    case "project.removed": {
      const nextCursor = Math.max(state.cursor ?? 0, item.sequence);
      if (!(item.projectId in state.projectsById)) {
        return nextCursor === state.cursor ? state : { ...state, cursor: nextCursor };
      }
      const { [item.projectId]: _removed, ...rest } = state.projectsById;
      return {
        ...state,
        cursor: nextCursor,
        projectsById: rest,
      };
    }
    case "thread.updated": {
      const nextCursor = Math.max(state.cursor ?? 0, item.sequence);
      if (item.location === "archive") {
        const { [item.thread.id]: _fromActive, ...activeRest } = state.threadsById;
        return {
          ...state,
          cursor: nextCursor,
          threadsById: activeRest,
          archivedThreadsById: {
            ...state.archivedThreadsById,
            [item.thread.id]: item.thread,
          },
        };
      }
      let archivedThreadsById = state.archivedThreadsById;
      if (item.thread.id in archivedThreadsById) {
        const { [item.thread.id]: _fromArchive, ...archiveRest } = archivedThreadsById;
        archivedThreadsById = archiveRest;
      }
      return {
        ...state,
        cursor: nextCursor,
        threadsById: {
          ...state.threadsById,
          [item.thread.id]: item.thread,
        },
        archivedThreadsById,
      };
    }
    case "thread.removed": {
      const nextCursor = Math.max(state.cursor ?? 0, item.sequence);
      if (item.location === "archive") {
        if (!(item.threadId in state.archivedThreadsById)) {
          return nextCursor === state.cursor ? state : { ...state, cursor: nextCursor };
        }
        const { [item.threadId]: _removed, ...rest } = state.archivedThreadsById;
        return {
          ...state,
          cursor: nextCursor,
          archivedThreadsById: rest,
        };
      }
      if (!(item.threadId in state.threadsById)) {
        return nextCursor === state.cursor ? state : { ...state, cursor: nextCursor };
      }
      const { [item.threadId]: _removed, ...rest } = state.threadsById;
      return {
        ...state,
        cursor: nextCursor,
        threadsById: rest,
      };
    }
    default:
      return state;
  }
}

export function isListedOrchestratorThread(
  thread: Pick<
    WireOrchestrationV2ThreadShell,
    "lineage" | "deletedAt" | "archivedAt" | "delegatedFrom"
  >,
): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  if (thread.delegatedFrom != null) return false;
  return (
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true &&
    thread.lineage.workflowStep !== true
  );
}

export function isThreadSettled(
  thread: Pick<WireOrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): boolean {
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return thread.settledAt !== null;
}

export function backgroundUserActions(thread: WireOrchestrationV2ThreadShell) {
  if (
    thread.activeRunId != null ||
    thread.status === "preparing" ||
    thread.status === "starting" ||
    thread.status === "running" ||
    (thread.activityRunStatus != null && thread.activityRunStatus !== "waiting")
  )
    return [];
  return thread.pendingBackgroundTasks?.filter((task) => task.needsUserAction === true) ?? [];
}

function ownPendingOperatorActionCount(thread: WireOrchestrationV2ThreadShell): number {
  if (Array.isArray(thread.pendingOperatorActions)) {
    return Math.max(
      thread.pendingOperatorActions.length,
      typeof thread.pendingOperatorActionCount === "number"
        ? Math.max(0, thread.pendingOperatorActionCount)
        : 0,
    );
  }
  if (typeof thread.pendingOperatorActionCount === "number") {
    return Math.max(0, thread.pendingOperatorActionCount);
  }
  return thread.pendingRuntimeRequest !== null ? 1 : 0;
}

/** Whether the thread's pending runtime request waits for the operator, not a parent agent. */
export function isRuntimeRequestOperatorTargeted(thread: WireOrchestrationV2ThreadShell): boolean {
  const req = thread.pendingRuntimeRequest;
  if (req === null) return false;
  if (Array.isArray(thread.pendingOperatorActions)) {
    if (thread.pendingOperatorActions.some((action) => action.id === req.id)) return true;
    const totalCount =
      typeof thread.pendingOperatorActionCount === "number" ? thread.pendingOperatorActionCount : 0;
    return thread.pendingOperatorActions.length < totalCount && req.kind !== "user_input";
  }
  if (typeof thread.pendingOperatorActionCount === "number") {
    return thread.pendingOperatorActionCount > 0 || req.kind !== "user_input";
  }
  return true;
}

/**
 * The operator request a child's capped `pendingOperatorActions` list leaves out. The server caps
 * the list but always reports the most urgent request in `pendingRuntimeRequest`.
 */
function unlistedPendingRequest(
  thread: WireOrchestrationV2ThreadShell,
): WireOrchestrationV2PendingRuntimeRequestSummary | null {
  const request = thread.pendingRuntimeRequest;
  if (request === null || !isRuntimeRequestOperatorTargeted(thread)) return null;
  return thread.pendingOperatorActions?.some((action) => action.id === request.id) === true
    ? null
    : request;
}

export function isLiveShellThread(
  thread: WireOrchestrationV2ThreadShell | undefined,
): thread is WireOrchestrationV2ThreadShell {
  return thread !== undefined && thread.archivedAt === null && thread.deletedAt === null;
}

export function findChildAttentionOwner(
  threads: ShellState["threadsById"],
  thread: WireOrchestrationV2ThreadShell,
): string | null {
  if (thread.lineage.relationshipToParent !== "subagent") return null;
  const root = threads[thread.lineage.rootThreadId];
  if (root?.id !== thread.id && isLiveShellThread(root)) return root.id;
  const parentId = thread.lineage.parentThreadId;
  return parentId !== null && parentId !== thread.id && isLiveShellThread(threads[parentId])
    ? parentId
    : null;
}

export interface ChildPendingOperatorAction {
  readonly threadId: string;
  readonly title: string;
  readonly kind: "approval" | "question" | "secret";
  readonly id: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly request: WireOrchestrationV2PendingRuntimeRequestSummary | null;
}

const childNeedsYouCounts = new WeakMap<ShellState["threadsById"], ReadonlyMap<string, number>>();

export function indexChildNeedsYouCounts(threadsById: ShellState["threadsById"]) {
  const cached = childNeedsYouCounts.get(threadsById);
  if (cached !== undefined) return cached;
  const counts = new Map<string, number>();
  for (const thread of Object.values(threadsById)) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    const root = findChildAttentionOwner(threadsById, thread);
    if (root === null) continue;
    const count = Math.max(
      ownPendingOperatorActionCount(thread),
      Number(isRuntimeRequestOperatorTargeted(thread)),
    );
    if (count > 0) counts.set(root, (counts.get(root) ?? 0) + count);
  }
  childNeedsYouCounts.set(threadsById, counts);
  return counts;
}

export function selectChildPendingOperatorActionsForRoot(
  state: ShellState,
  rootThreadId: string,
): ReadonlyArray<ChildPendingOperatorAction> {
  const results: ChildPendingOperatorAction[] = [];
  for (const thread of Object.values(state.threadsById)) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    if (findChildAttentionOwner(state.threadsById, thread) !== rootThreadId) continue;

    for (const action of thread.pendingOperatorActions ?? []) {
      if (action.kind === "paused_task") continue;
      results.push({
        threadId: thread.id,
        title: thread.title,
        kind: action.kind,
        id: action.id,
        summary: action.summary,
        createdAt: action.createdAt,
        request:
          thread.pendingRuntimeRequest?.id === action.id ? thread.pendingRuntimeRequest : null,
      });
    }

    const unlisted = unlistedPendingRequest(thread);
    if (unlisted !== null) {
      const question = unlisted.kind === "user_input";
      results.push({
        threadId: thread.id,
        title: thread.title,
        kind: question ? "question" : "approval",
        id: unlisted.id,
        summary: question ? "Question awaiting response" : "Approval required",
        createdAt: unlisted.createdAt,
        request: unlisted,
      });
    }
  }
  return results.toSorted((left, right) => {
    const timeCmp = left.createdAt.localeCompare(right.createdAt);
    if (timeCmp !== 0) return timeCmp;
    const threadCmp = left.threadId.localeCompare(right.threadId);
    if (threadCmp !== 0) return threadCmp;
    return left.id.localeCompare(right.id);
  });
}

export function selectGlobalNeedsYouCount(state: Pick<ShellState, "threadsById">): number {
  let total = 0;
  for (const thread of Object.values(state.threadsById)) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    total += ownPendingOperatorActionCount(thread) + backgroundUserActions(thread).length;
  }
  return total;
}

export function formatCockpitDocumentTitle(needsYouCount: number): string {
  return needsYouCount > 0 ? `(${needsYouCount}) Хоботница` : "Хоботница";
}

export function resolvePrimaryPullRequest(thread: WireOrchestrationV2ThreadShell): {
  readonly primary: WireThreadPullRequestLink | null;
  readonly count: number;
} {
  const links = thread.pullRequests ?? [];
  if (links.length > 0) {
    const open = links.find((link) => link.snapshot?.state === "open");
    return { primary: open ?? links[0] ?? null, count: links.length };
  }
  const primary = resolveLegacyPullRequestLink(thread);
  return { primary, count: primary === null ? 0 : 1 };
}

export type ThreadCardStatusKind =
  | "approval"
  | "input"
  | "paused"
  | "preparing"
  | "goal"
  | "working"
  | "waiting"
  | "limited"
  | "failed"
  | "done"
  | "idle";

export interface ResolveThreadCardStatusOptions {
  readonly activeChildCount?: number;
  readonly childNeedsApproval?: boolean;
  readonly childNeedsInput?: boolean;
  readonly childHasPausedTask?: boolean;
  readonly childPendingCount?: number;
  readonly lastVisitedAt?: string | null;
}

export interface ThreadCardStatus {
  readonly kind: ThreadCardStatusKind;
  readonly label: string | null;
  readonly startedAtMs: number | null;
  readonly attentionCount: number;
}

function isBeforeIso(ts: string, before: string): boolean {
  const tsMs = Date.parse(ts);
  const beforeMs = Date.parse(before);
  if (Number.isFinite(tsMs) && Number.isFinite(beforeMs)) {
    return tsMs < beforeMs;
  }
  return ts < before;
}

function compareIsoDesc(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return rightMs - leftMs;
  }
  return right.localeCompare(left);
}

export function resolveThreadCardStatus(
  thread: WireOrchestrationV2ThreadShell,
  options?: ResolveThreadCardStatusOptions,
): ThreadCardStatus {
  const ownPending = ownPendingOperatorActionCount(thread);
  const childPending =
    options?.childPendingCount !== undefined
      ? Math.max(0, options.childPendingCount)
      : options?.childNeedsApproval === true || options?.childNeedsInput === true
        ? 1
        : 0;
  const backgroundActions = backgroundUserActions(thread);
  const totalAttentionCount = ownPending + childPending + backgroundActions.length;
  const runStartedAtMs = parseIsoMs(
    thread.activityRunStartedAt ?? thread.latestRunStartedAt ?? thread.latestRunRequestedAt,
  );

  const pendingKind = thread.pendingRuntimeRequest?.kind ?? null;
  const ownOpActions = thread.pendingOperatorActions;
  const hasKnownOwnOpActions = Array.isArray(ownOpActions) && ownOpActions.length > 0;
  const hasOpApprovalOrSecret =
    ownOpActions?.some((action) => action.kind === "approval" || action.kind === "secret") ?? false;
  const hasOpQuestion = ownOpActions?.some((action) => action.kind === "question") ?? false;
  const hasOpPausedTask = ownOpActions?.some((action) => action.kind === "paused_task") ?? false;
  const hasApprovalRequest =
    hasOpApprovalOrSecret || (pendingKind !== null && pendingKind !== "user_input");
  const hasUnexplainedOperatorAction =
    ownPending > 0 && pendingKind !== "user_input" && !hasKnownOwnOpActions;

  if (hasApprovalRequest || options?.childNeedsApproval === true || hasUnexplainedOperatorAction) {
    return {
      kind: "approval",
      label: "Approval",
      startedAtMs: runStartedAtMs,
      attentionCount: Math.max(1, totalAttentionCount),
    };
  }

  if (
    pendingKind === "user_input" ||
    hasOpQuestion ||
    options?.childNeedsInput === true ||
    backgroundActions.length > 0
  ) {
    let earliestMark: number | null = null;
    for (const task of backgroundActions) {
      const at = parseIsoMs(task.needsUserActionAt);
      if (at !== null && (earliestMark === null || at < earliestMark)) earliestMark = at;
    }
    return {
      kind: "input",
      label: "Input",
      startedAtMs: earliestMark ?? runStartedAtMs,
      attentionCount: Math.max(1, totalAttentionCount),
    };
  }

  if (hasOpPausedTask || options?.childHasPausedTask === true) {
    return {
      kind: "paused",
      label: "Paused",
      startedAtMs: runStartedAtMs,
      attentionCount: Math.max(1, totalAttentionCount),
    };
  }

  if (thread.activityRunStatus === "preparing" || thread.status === "preparing") {
    return {
      kind: "preparing",
      label: "Preparing",
      startedAtMs: runStartedAtMs,
      attentionCount: 0,
    };
  }

  const isBlockedOnWait = thread.blockedOnThreadWait === true;
  const hasPendingBackgroundTasks = (thread.pendingBackgroundTasks?.length ?? 0) > 0;
  const hasActiveRun =
    thread.activityRunStatus === "starting" ||
    thread.activityRunStatus === "running" ||
    (thread.activityRunStatus === "waiting" && !hasPendingBackgroundTasks) ||
    thread.status === "starting" ||
    thread.status === "running";
  const isActivelyWorking = hasActiveRun && !isBlockedOnWait;

  if (isActivelyWorking && thread.goal?.status === "active") {
    return {
      kind: "goal",
      label: "Goal",
      startedAtMs: runStartedAtMs,
      attentionCount: 0,
    };
  }

  if (isActivelyWorking) {
    return {
      kind: "working",
      label: "Working",
      startedAtMs: runStartedAtMs,
      attentionCount: 0,
    };
  }

  const isWaitingOnBackgroundTasks =
    hasPendingBackgroundTasks &&
    (thread.activityRunStatus === null ||
      thread.activityRunStatus === undefined ||
      thread.activityRunStatus === "waiting");
  const hasActiveChildren = (options?.activeChildCount ?? 0) > 0;
  if (
    isBlockedOnWait ||
    isWaitingOnBackgroundTasks ||
    hasActiveChildren ||
    thread.status === "waiting"
  ) {
    return {
      kind: "waiting",
      label: "Waiting",
      startedAtMs: parseIsoMs(
        thread.latestRunCompletedAt ?? thread.activityRunStartedAt ?? thread.latestRunStartedAt,
      ),
      attentionCount: 0,
    };
  }

  if (thread.status === "failed" && thread.lastErrorClass === "usage_limit") {
    return {
      kind: "limited",
      label: "Limited",
      startedAtMs: null,
      attentionCount: 0,
    };
  }

  if (thread.status === "failed") {
    return {
      kind: "failed",
      label: "Failed",
      startedAtMs: null,
      attentionCount: 0,
    };
  }

  const completedAtMs = parseIsoMs(thread.latestRunCompletedAt);
  const visitedAtMs = parseIsoMs(options?.lastVisitedAt ?? thread.lastVisitedAt);
  if (completedAtMs !== null && visitedAtMs !== null && completedAtMs > visitedAtMs) {
    return {
      kind: "done",
      label: "Done",
      startedAtMs: null,
      attentionCount: 0,
    };
  }

  return {
    kind: "idle",
    label: null,
    startedAtMs: null,
    attentionCount: 0,
  };
}

export interface FlatNavThreadSummary extends NavThreadSummary {
  readonly project: WireOrchestrationProjectShell | null;
  readonly childNeedsApproval: boolean;
  readonly childNeedsInput: boolean;
  readonly childHasPausedTask: boolean;
}

export interface SelectFlatNavThreadsOptions {
  readonly projectFilterId?: string | null;
  readonly query?: string;
  /** Pending active-order keys by thread id, shown before the server confirms a reorder. */
  readonly orderKeyOverrides?: Readonly<Record<string, string>>;
}

export interface FlatNavThreadsResult {
  readonly active: ReadonlyArray<FlatNavThreadSummary>;
  readonly settled: ReadonlyArray<FlatNavThreadSummary>;
  readonly settledTotalCount: number;
  readonly unloadedSettledCount: number;
}

/** Sort rank of the pinned Chief of Staff rows: global, then project, then everything else. */
export function chiefOfStaffRank(
  thread: Pick<WireOrchestrationV2ThreadShell, "chiefOfStaffScope">,
): 0 | 1 | 2 {
  if (thread.chiefOfStaffScope === "global") return 0;
  return thread.chiefOfStaffScope === "project" ? 1 : 2;
}

/** The other loaded thread that would lose the role if `thread` took it. */
export function findOtherChiefOfStaff(
  threadsById: ShellState["threadsById"],
  thread: Pick<WireOrchestrationV2ThreadShell, "id" | "projectId">,
  scope: WireOrchestrationV2ChiefOfStaffScope,
): WireOrchestrationV2ThreadShell | null {
  return (
    Object.values(threadsById).find(
      (other) =>
        other.id !== thread.id &&
        other.chiefOfStaffScope === scope &&
        other.deletedAt === null &&
        other.archivedAt === null &&
        (scope === "global" || other.projectId === thread.projectId),
    ) ?? null
  );
}

function compareActiveFlatThreads(left: FlatNavThreadSummary, right: FlatNavThreadSummary): number {
  const leftKey = left.thread.activeOrderKey || null;
  const rightKey = right.thread.activeOrderKey || null;
  const leftTier = activeOrderTier(leftKey);
  const rightTier = activeOrderTier(rightKey);
  if (leftTier !== rightTier) return leftTier - rightTier;

  if (leftKey !== null && rightKey !== null) {
    const orderCmp = compareOrderKey(leftKey, rightKey);
    if (orderCmp !== 0) return orderCmp;
  }

  const leftAnchor = left.thread.unsettledAt ?? left.thread.createdAt;
  const rightAnchor = right.thread.unsettledAt ?? right.thread.createdAt;
  const anchorCmp = compareIsoDesc(leftAnchor, rightAnchor);
  if (anchorCmp !== 0) return anchorCmp;

  const createdCmp = compareIsoDesc(left.thread.createdAt, right.thread.createdAt);
  if (createdCmp !== 0) return createdCmp;
  return compareOrderKey(left.thread.id, right.thread.id);
}

function compareSettledFlatThreads(
  left: FlatNavThreadSummary,
  right: FlatNavThreadSummary,
): number {
  const leftTime = left.thread.settledAt ?? left.thread.updatedAt;
  const rightTime = right.thread.settledAt ?? right.thread.updatedAt;
  const timeCmp = compareIsoDesc(leftTime, rightTime);
  if (timeCmp !== 0) return timeCmp;
  return left.thread.id.localeCompare(right.thread.id);
}

export function matchesFlatNavQuery(
  summary: Pick<FlatNavThreadSummary, "thread" | "project">,
  normalizedQuery: string,
): boolean {
  if (normalizedQuery.length === 0) return true;
  if (summary.thread.title.toLowerCase().includes(normalizedQuery)) return true;
  if ((summary.project?.title ?? "").toLowerCase().includes(normalizedQuery)) return true;
  if ((summary.thread.branch ?? "").toLowerCase().includes(normalizedQuery)) return true;
  return false;
}

export function createSettledNavSummaryFromAppThread(
  thread: WireOrchestrationV2AppThread,
  project: WireOrchestrationProjectShell | null,
): FlatNavThreadSummary {
  const shellThread: WireOrchestrationV2ThreadShell = {
    ...thread,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
  };
  const pr = resolvePrimaryPullRequest(shellThread);
  return {
    thread: shellThread,
    project,
    settled: true,
    activeSubagentCount: 0,
    pendingOperatorActionCount: 0,
    childNeedsApproval: false,
    childNeedsInput: false,
    childHasPausedTask: false,
    primaryPullRequest: pr.primary,
    pullRequestCount: pr.count,
  };
}

export function selectFlatNavThreads(
  state: ShellState,
  options: SelectFlatNavThreadsOptions = {},
): FlatNavThreadsResult {
  const projectFilterId = options.projectFilterId ?? null;
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const orderKeyOverrides = options.orderKeyOverrides;
  const allThreads = Object.values(state.threadsById);

  const childPendingByRootId = new Map<string, number>();
  const childNeedsApprovalByRootId = new Set<string>();
  const childNeedsInputByRootId = new Set<string>();
  const childHasPausedTaskByRootId = new Set<string>();

  for (const thread of allThreads) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    if (thread.lineage.relationshipToParent !== "subagent") continue;
    const pending = ownPendingOperatorActionCount(thread);
    const backgroundCount = backgroundUserActions(thread).length;
    if (pending + backgroundCount === 0) continue;
    const rootId = findChildAttentionOwner(state.threadsById, thread);
    if (rootId === null) continue;
    childPendingByRootId.set(
      rootId,
      (childPendingByRootId.get(rootId) ?? 0) + pending + backgroundCount,
    );
    if (backgroundCount > 0) childNeedsInputByRootId.add(rootId);
    if (pending === 0) continue;
    if (Array.isArray(thread.pendingOperatorActions) && thread.pendingOperatorActions.length > 0) {
      if (
        unlistedPendingRequest(thread) !== null ||
        thread.pendingOperatorActions.some(
          (action) => action.kind === "approval" || action.kind === "secret",
        )
      ) {
        childNeedsApprovalByRootId.add(rootId);
      }
      if (thread.pendingOperatorActions.some((action) => action.kind === "question")) {
        childNeedsInputByRootId.add(rootId);
      }
      if (thread.pendingOperatorActions.some((action) => action.kind === "paused_task")) {
        childHasPausedTaskByRootId.add(rootId);
      }
    } else if (thread.pendingRuntimeRequest?.kind === "user_input") {
      childNeedsInputByRootId.add(rootId);
    } else {
      childNeedsApprovalByRootId.add(rootId);
    }
  }

  const active: FlatNavThreadSummary[] = [];
  const loadedSettledInScope: FlatNavThreadSummary[] = [];
  const settled: FlatNavThreadSummary[] = [];

  for (const thread of allThreads) {
    if (!isListedOrchestratorThread(thread)) continue;
    const isSettled = isThreadSettled(thread);
    // The active Global Chief of Staff coordinates every project, so no project filter hides it.
    const inScope =
      projectFilterId === null ||
      thread.projectId === projectFilterId ||
      (thread.chiefOfStaffScope === "global" && !isSettled);
    if (!inScope) continue;
    const project = state.projectsById[thread.projectId] ?? null;
    if (project?.archivedAt != null) continue;

    const override = !isSettled ? orderKeyOverrides?.[thread.id] : undefined;
    const effectiveThread =
      override === undefined ? thread : { ...thread, activeOrderKey: override };
    const pr = resolvePrimaryPullRequest(effectiveThread);
    const summary: FlatNavThreadSummary = {
      thread: effectiveThread,
      project,
      settled: isSettled,
      activeSubagentCount: effectiveThread.activeSubagentCount ?? 0,
      pendingOperatorActionCount:
        ownPendingOperatorActionCount(effectiveThread) + (childPendingByRootId.get(thread.id) ?? 0),
      childNeedsApproval: childNeedsApprovalByRootId.has(thread.id),
      childNeedsInput: childNeedsInputByRootId.has(thread.id),
      childHasPausedTask: childHasPausedTaskByRootId.has(thread.id),
      primaryPullRequest: pr.primary,
      pullRequestCount: pr.count,
    };

    if (isSettled) {
      loadedSettledInScope.push(summary);
      if (matchesFlatNavQuery(summary, normalizedQuery)) {
        settled.push(summary);
      }
      continue;
    }

    if (!matchesFlatNavQuery(summary, normalizedQuery)) continue;
    active.push(summary);
  }

  let unloadedSettledCount = 0;
  const olderSettled = state.olderSettled;
  if (olderSettled !== null && olderSettled.before.length > 0) {
    const loadedOlderByProject = new Map<string, number>();
    for (const item of loadedSettledInScope) {
      // Settled Chief of Staff threads are always included and excluded from server olderSettled counts.
      if (
        item.thread.chiefOfStaffScope === undefined &&
        item.thread.settledOverride === "settled" &&
        item.thread.settledAt !== null &&
        isBeforeIso(item.thread.settledAt, olderSettled.before)
      ) {
        loadedOlderByProject.set(
          item.thread.projectId,
          (loadedOlderByProject.get(item.thread.projectId) ?? 0) + 1,
        );
      }
    }
    for (const entry of olderSettled.counts) {
      if (projectFilterId !== null && entry.projectId !== projectFilterId) continue;
      const project = state.projectsById[entry.projectId];
      if (project?.archivedAt != null) continue;
      if (
        state.olderSettledCursor === null ||
        state.olderSettledCursorsByProjectId[olderSettledScopeKey([entry.projectId])!] === null
      ) {
        continue;
      }
      const alreadyLoaded = loadedOlderByProject.get(entry.projectId) ?? 0;
      unloadedSettledCount += Math.max(0, entry.count - alreadyLoaded);
    }
  }

  // Pinned rows have no place in the manual order, so none may sit between reorderable threads.
  const sortedActive = active.toSorted(
    (left, right) =>
      chiefOfStaffRank(left.thread) - chiefOfStaffRank(right.thread) ||
      compareActiveFlatThreads(left, right),
  );
  const sortedSettled = settled.toSorted(compareSettledFlatThreads);

  return {
    active: sortedActive,
    settled: sortedSettled,
    settledTotalCount:
      normalizedQuery.length > 0
        ? sortedSettled.length
        : sortedSettled.length + unloadedSettledCount,
    unloadedSettledCount,
  };
}

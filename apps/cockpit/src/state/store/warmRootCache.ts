import { getT } from "../../i18n/index.ts";
import { rootSession } from "../chatWorkspace.ts";
import { findChildAttentionOwner } from "../shellReducer.ts";
import type { ActiveThreadState } from "../threadSync.ts";
import type { CockpitStoreState } from "./types.ts";

export function syncingRequestRefusalMessage(): string {
  return getT("approvals")("This thread is still syncing. Try again in a moment.");
}

export type RequestSyncState = Pick<
  CockpitStoreState,
  "activeThread" | "rootThreadsById" | "shell"
>;

/**
 * Whether `threadId`, or the root that owns it, shows a cached projection that has not caught up.
 * Its pending requests may already be answered, so they stay locked until the root synchronizes.
 */
export function isAwaitingRequestSync(state: RequestSyncState, threadId: string): boolean {
  const isWarming = (id: string | null) => id !== null && rootSession(state, id).warming === true;
  if (isWarming(threadId)) return true;
  const thread = state.shell.threadsById[threadId];
  if (
    thread?.lineage.relationshipToParent === "subagent" &&
    (isWarming(thread.lineage.rootThreadId) ||
      isWarming(findChildAttentionOwner(state.shell.threadsById, thread)))
  ) {
    return true;
  }
  // The shell may not list the child, while the warming root's own projection still does.
  return [state.activeThread, ...Object.values(state.rootThreadsById)].some(
    (root) =>
      root.warming === true &&
      root.projection?.subagents.some((subagent) => subagent.childThreadId === threadId) === true,
  );
}

/** Refuses an answer to a pending request while its thread is still catching up. */
export function assertRequestsSynchronized(state: RequestSyncState, threadId: string): void {
  if (isAwaitingRequestSync(state, threadId)) {
    throw new Error(syncingRequestRefusalMessage());
  }
}

const WARM_ROOT_LIMIT = 3;
/** A longer thread reloads its bounded snapshot instead of staying in memory. */
const WARM_ROOT_MAX_ROWS = 1_500;

type WarmProjection = NonNullable<ActiveThreadState["projection"]>;

/**
 * Projections of recently released roots, newest last, so switching back paints at once and
 * replays only what was missed. A session here receives no frames: `take` marks it `warming`
 * until its new subscription confirms it is current.
 */
export function createWarmRootCache() {
  const sessions = new Map<string, ActiveThreadState & { readonly projection: WarmProjection }>();

  return {
    /** Keeps `session`, whose `lastSequence` must be the exact cursor to resume from. */
    retain(session: ActiveThreadState): void {
      const { threadId, projection } = session;
      if (threadId === null) return;
      sessions.delete(threadId);
      if (
        projection === null ||
        projection.thread.deletedAt !== null ||
        session.lastSequence === null ||
        session.unavailable ||
        session.error !== null ||
        !(session.synchronized || session.warming) ||
        Math.max(projection.visibleTurnItems.length, projection.turnItems.length) >
          WARM_ROOT_MAX_ROWS
      ) {
        return;
      }
      sessions.set(threadId, { ...session, projection });
      for (const oldest of sessions.keys()) {
        if (sessions.size <= WARM_ROOT_LIMIT) break;
        sessions.delete(oldest);
      }
    },

    /** Removes and returns the session to restore under a new `snapshotGeneration`. */
    take(threadId: string, snapshotGeneration: number): ActiveThreadState | null {
      const session = sessions.get(threadId);
      if (session === undefined) return null;
      sessions.delete(threadId);
      return {
        ...session,
        snapshotGeneration,
        synchronized: false,
        warming: true,
        // Requests from before the release belong to the old generation and never settle here.
        loadingOlderHistory: false,
        loadingDeferredWorkCursors: {},
      };
    },

    evict(matches: (threadId: string, projection: WarmProjection) => boolean): void {
      for (const [threadId, { projection }] of sessions) {
        if (matches(threadId, projection)) sessions.delete(threadId);
      }
    },

    clear: () => sessions.clear(),
  };
}

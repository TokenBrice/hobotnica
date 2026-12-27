import { getT } from "../../i18n/index.ts";
import type { ActiveThreadState } from "../threadSync.ts";

export function syncingRequestRefusalMessage(): string {
  return getT("approvals")("This thread is still syncing. Try again in a moment.");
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

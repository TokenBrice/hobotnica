import type { WireOrchestrationV2RawThreadStreamItem } from "@hobotnica/contracts/cockpitWireTypes";
import { CLIENT_THREAD_SUBSCRIPTION } from "@hobotnica/shared/orchestrationV2Transfer";
import { shallow } from "zustand/shallow";

import { CockpitHttpError } from "../../wire/httpClient.ts";
import type { CockpitRpcError } from "../../wire/rpcClient.ts";
import { ManagedRpcStream } from "../managedRpcStream.ts";
import {
  applyThreadStreamItem,
  mergeDeferredWorkPage,
  mergeOlderHistoryPage,
  type ActiveThreadState,
} from "../threadSync.ts";
import type { StoreContext } from "./context.ts";
import { isThreadNotFoundRpcError, omitKey } from "./storeHelpers.ts";
import { errorMessageOf } from "../valueHelpers.ts";
import type { CockpitStoreState } from "./types.ts";

type StatePatch = CockpitStoreState | Partial<CockpitStoreState>;

/** Where one subscribed thread lives in the store and how its stream reacts to that state. */
export interface ThreadSlot {
  readonly read: (state: CockpitStoreState) => ActiveThreadState;
  readonly write: (state: CockpitStoreState, thread: ActiveThreadState) => StatePatch;
  /** Whether frames and errors for `threadId` still belong to this slot. */
  readonly owns: (state: CockpitStoreState, threadId: string) => boolean;
  /** A fresh, empty state for `threadId` under a new snapshot generation. */
  readonly reset: (current: ActiveThreadState, threadId: string) => ActiveThreadState;
  /** Generation to use when a snapshot frame replaced the projection. */
  readonly regenerate: (applied: ActiveThreadState) => number;
  readonly shouldResume: (state: CockpitStoreState, threadId: string) => boolean;
  /**
   * Whether paging failures also raise the global `lastError`; a background session keeps them
   * on its own `error`. Defaults to true.
   */
  readonly reportsGlobalErrors?: (state: CockpitStoreState) => boolean;
  /** Extra state written alongside folded frames (fleet auto-open, error recovery). */
  readonly onFrames?: (
    state: CockpitStoreState,
    thread: ActiveThreadState,
    threadId: string,
    frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>,
  ) => Partial<CockpitStoreState>;
  readonly afterFrames?: () => void;
  readonly onStreamError?: (
    threadId: string,
    error: CockpitRpcError,
    unavailable: boolean,
  ) => Partial<CockpitStoreState>;
}

/**
 * One subscribed thread projection: its WS stream, resume cursor, and HTTP history and
 * deferred-work paging. The active thread and the inspected child each own one.
 */
export function createThreadStreamController(ctx: StoreContext, slot: ThreadSlot) {
  const { set, get } = ctx;
  const stream = new ManagedRpcStream("orchestration.subscribeThread");
  // Cursor-only frames update this resume point without publishing a new UI snapshot.
  let cursor:
    | (Pick<ActiveThreadState, "threadId" | "snapshotGeneration" | "lastSequence"> & {
        sequence: number;
      })
    | null = null;
  let historyCursorRefreshAttempted = false;
  // The session `error` a paging failure wrote, cleared again by the next successful page.
  let pagingError: string | null = null;
  const reportsGlobal = (state: CockpitStoreState) => slot.reportsGlobalErrors?.(state) ?? true;
  const clearPagingError = (thread: ActiveThreadState): ActiveThreadState => {
    const stale = pagingError;
    pagingError = null;
    return stale !== null && thread.error === stale ? { ...thread, error: null } : thread;
  };

  const readCursor = (state: ActiveThreadState) =>
    cursor?.threadId === state.threadId &&
    cursor.snapshotGeneration === state.snapshotGeneration &&
    cursor.lastSequence === state.lastSequence
      ? cursor.sequence
      : state.lastSequence;

  const fold = (
    current: ActiveThreadState,
    threadId: string,
    frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>,
  ): ActiveThreadState => {
    if (current.threadId !== threadId) return current;
    const sequence = readCursor(current);
    let next = sequence === current.lastSequence ? current : { ...current, lastSequence: sequence };
    for (const frame of frames) {
      const applied = applyThreadStreamItem(next, threadId, frame);
      next =
        applied.snapshotGeneration === next.snapshotGeneration
          ? applied
          : { ...applied, snapshotGeneration: slot.regenerate(applied) };
    }
    if (next === current) return current;
    if (
      next.projection === current.projection &&
      shallow(current, { ...next, lastSequence: current.lastSequence })
    ) {
      if (next.lastSequence !== null && next.lastSequence !== current.lastSequence) {
        cursor = {
          threadId: current.threadId,
          snapshotGeneration: current.snapshotGeneration,
          lastSequence: current.lastSequence,
          sequence: next.lastSequence,
        };
      }
      return current;
    }
    cursor = null;
    return next;
  };

  const subscribe = (threadId: string, allowResume: boolean): void => {
    const client = ctx.connectedClient();
    if (client === null) return;
    const current = slot.read(get());
    const resumeAfter = readCursor(current);
    const canResume =
      allowResume &&
      current.threadId === threadId &&
      current.projection !== null &&
      resumeAfter !== null;

    const applyFrames = (frames: ReadonlyArray<WireOrchestrationV2RawThreadStreamItem>) => {
      set((state) => {
        if (!slot.owns(state, threadId)) return state;
        const before = slot.read(state);
        const thread = fold(before, threadId, frames);
        const threadSubagentsByThreadId =
          thread.projection?.thread.deletedAt != null
            ? ctx.evictThreadSubagents(state.threadSubagentsByThreadId, threadId)
            : state.threadSubagentsByThreadId;
        const extra = slot.onFrames?.(state, thread, threadId, frames) ?? {};
        if (
          thread === before &&
          threadSubagentsByThreadId === state.threadSubagentsByThreadId &&
          Object.keys(extra).every(
            (key) =>
              extra[key as keyof CockpitStoreState] === state[key as keyof CockpitStoreState],
          )
        ) {
          return state;
        }
        return { ...slot.write(state, thread), threadSubagentsByThreadId, ...extra };
      });
      slot.afterFrames?.();
    };

    let foldFailed = false;
    stream.start(
      client,
      {
        threadId,
        ...CLIENT_THREAD_SUBSCRIPTION,
        ...(canResume ? { afterSequence: resumeAfter } : {}),
      },
      {
        onValue: (frame) => applyFrames([frame]),
        onChunkBatch: applyFrames,
        isTerminal: isThreadNotFoundRpcError,
        onEnd: () => {
          set((state) => {
            const thread = slot.read(state);
            return !slot.owns(state, threadId) ||
              thread.threadId !== threadId ||
              !thread.synchronized
              ? state
              : slot.write(state, { ...thread, synchronized: false });
          });
        },
        onError: (error) => {
          foldFailed = error.kind === "handler";
          const unavailable = isThreadNotFoundRpcError(error);
          const extra = slot.onStreamError?.(threadId, error, unavailable) ?? {};
          set((state) => {
            const thread = slot.read(state);
            if (!slot.owns(state, threadId) || thread.threadId !== threadId) {
              return Object.keys(extra).length === 0 ? state : extra;
            }
            return {
              ...slot.write(state, {
                ...(unavailable ? slot.reset(thread, threadId) : thread),
                synchronized: false,
                error: error.message,
                unavailable,
              }),
              ...extra,
            };
          });
        },
      },
      () => {
        // Resuming after a frame that failed to fold would replay it; take a snapshot instead.
        if (slot.shouldResume(get(), threadId)) subscribe(threadId, !foldFailed);
      },
    );
  };

  /** Writes `update` only while the slot still shows `threadId` at `generation`. */
  const patchIfCurrent = (
    threadId: string,
    generation: number,
    update: (thread: ActiveThreadState) => ActiveThreadState,
    extra: Partial<CockpitStoreState> = {},
  ) => {
    set((state) => {
      const thread = slot.read(state);
      if (thread.threadId !== threadId || thread.snapshotGeneration !== generation) return state;
      const next = update(thread);
      if (next === thread && Object.keys(extra).length === 0) return state;
      return { ...slot.write(state, next), ...extra };
    });
  };

  const loadOlderHistory = async (signal?: AbortSignal): Promise<void> => {
    const thread = slot.read(get());
    if (
      signal?.aborted ||
      thread.threadId === null ||
      !thread.hasMoreHistory ||
      thread.historyCursor === null ||
      thread.loadingOlderHistory
    ) {
      return;
    }
    const threadId = thread.threadId;
    const generation = thread.snapshotGeneration;
    const historyCursor = thread.historyCursor;
    const epoch = ctx.runtime.epoch;

    patchIfCurrent(threadId, generation, (current) => ({
      ...current,
      loadingOlderHistory: true,
    }));

    try {
      const page = await ctx.fetchThreadHistory(
        threadId,
        { cursor: historyCursor },
        signal ? { signal } : undefined,
      );
      if (epoch !== ctx.runtime.epoch || signal?.aborted) return;
      patchIfCurrent(threadId, generation, (current) => {
        const next = mergeOlderHistoryPage(current, generation, page);
        if (next === current) return current;
        historyCursorRefreshAttempted = false;
        return clearPagingError(next);
      });
    } catch (error) {
      if (signal?.aborted) return;
      if (epoch !== ctx.runtime.epoch) throw error;
      ctx.handleHttpAuthError(error);
      const latest = slot.read(get());
      if (latest.threadId !== threadId || latest.snapshotGeneration !== generation) throw error;
      const invalidCursor =
        error instanceof CockpitHttpError &&
        error.status === 400 &&
        (error.reason === "invalid_history_cursor" || error.code === "invalid_history_cursor");
      const refresh = invalidCursor && !historyCursorRefreshAttempted;
      if (refresh) {
        historyCursorRefreshAttempted = true;
        cursor = null;
      }
      const message = errorMessageOf(error);
      if (!refresh) pagingError = message;
      set((state) => ({
        ...slot.write(state, {
          ...slot.read(state),
          loadingOlderHistory: false,
          ...(invalidCursor ? { historyCursor: null, hasMoreHistory: false } : {}),
          ...(refresh ? { lastSequence: null, synchronized: false } : { error: message }),
        }),
        ...(refresh || !reportsGlobal(state) ? {} : { lastError: message }),
      }));
      if (refresh) {
        stream.dispose();
        subscribe(threadId, false);
        return;
      }
      throw error;
    } finally {
      if (signal?.aborted && epoch === ctx.runtime.epoch) {
        patchIfCurrent(threadId, generation, (current) => ({
          ...current,
          loadingOlderHistory: false,
        }));
      }
    }
  };

  const expandDeferredWork = async (anchorCursor: string, anchorItemId?: string): Promise<void> => {
    const thread = slot.read(get());
    if (thread.threadId === null || thread.projection === null) return;
    if (thread.loadingDeferredWorkCursors[anchorCursor]) return;
    const anchorRow = thread.projection.visibleTurnItems.find((row) =>
      anchorItemId !== undefined
        ? row.sourceItemId === anchorItemId
        : row.item.deferredWork?.cursor === anchorCursor,
    );
    const epoch = ctx.runtime.epoch;
    const resolvedAnchorItemId = anchorItemId ?? anchorRow?.sourceItemId;
    if (resolvedAnchorItemId === undefined) return;
    const threadId = thread.threadId;
    const generation = thread.snapshotGeneration;

    patchIfCurrent(threadId, generation, (current) => ({
      ...current,
      loadingDeferredWorkCursors: { ...current.loadingDeferredWorkCursors, [anchorCursor]: true },
    }));

    try {
      const page = await ctx.fetchThreadHistory(threadId, {
        cursor: anchorCursor,
        throughEntryId: resolvedAnchorItemId,
        view: "work",
      });
      if (ctx.runtime.epoch !== epoch) return;
      patchIfCurrent(threadId, generation, (current) => {
        const next = mergeDeferredWorkPage(
          current,
          generation,
          resolvedAnchorItemId,
          page,
          anchorCursor,
        );
        return next === current ? current : clearPagingError(next);
      });
    } catch (error) {
      if (ctx.runtime.epoch !== epoch) return;
      ctx.handleHttpAuthError(error);
      const latest = slot.read(get());
      // A failure for a thread the slot has since left is nobody's error.
      if (latest.threadId !== threadId || latest.snapshotGeneration !== generation) return;
      const message = errorMessageOf(error);
      const global = reportsGlobal(get());
      if (!global) pagingError = message;
      patchIfCurrent(
        threadId,
        generation,
        (current) => ({
          ...current,
          loadingDeferredWorkCursors: omitKey(current.loadingDeferredWorkCursors, anchorCursor),
          ...(global ? {} : { error: message }),
        }),
        global ? { lastError: message } : {},
      );
      throw error;
    }
  };

  return {
    stream,
    fold,
    /** `state` with its exact resume point, which cursor-only frames advance without publishing. */
    withResumeCursor: (state: ActiveThreadState): ActiveThreadState => ({
      ...state,
      lastSequence: readCursor(state),
    }),
    subscribe,
    loadOlderHistory,
    expandDeferredWork,
    /** Forgets the cursor-refresh latch so a newly selected thread may refresh once. */
    resetHistoryRefresh: () => {
      historyCursorRefreshAttempted = false;
    },
    resetCursor: () => {
      cursor = null;
      historyCursorRefreshAttempted = false;
      pagingError = null;
    },
  };
}

export type ThreadStreamController = ReturnType<typeof createThreadStreamController>;

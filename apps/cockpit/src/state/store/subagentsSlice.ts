import { newClientId } from "../cockpitHelpers.ts";
import { selectActiveRun } from "../threadSync.ts";
import type { StoreContext } from "./context.ts";
import {
  EMPTY_SUBAGENT_SUMMARIES,
  MAX_THREAD_SUBAGENT_CACHES,
  THREAD_SUBAGENTS_PAGE_LIMIT,
  applyAutoOpenFleet,
  extractRunIdFromWaveId,
  mergeSubagentSummaryPages,
} from "./storeHelpers.ts";
import { errorMessageOf, nonEmptyString } from "../valueHelpers.ts";
import type { CockpitStoreState, InspectedChildTarget, ThreadSubagentsCache } from "./types.ts";

interface SubagentRef {
  readonly subagentId: string;
  readonly childThreadId: string | null;
  readonly origin: InspectedChildTarget["origin"];
}

/** Every known subagent of `threadId`, most authoritative source first. */
function knownSubagents(state: CockpitStoreState, threadId: string): SubagentRef[] {
  const refs: SubagentRef[] = [];
  for (const entry of Object.values(state.subagentTelemetryByKey)) {
    if (entry.origin === "root") continue;
    if (entry.owningThreadId !== threadId && entry.parentThreadId !== threadId) continue;
    const { subagentId, childThreadId, origin } = entry;
    refs.push({ subagentId, childThreadId, origin });
  }
  refs.push(...(state.threadSubagentsByThreadId[threadId]?.entries ?? []));
  if (state.activeThread.threadId === threadId) {
    for (const { id, childThreadId, origin } of state.activeThread.projection?.subagents ?? []) {
      refs.push({ subagentId: id, childThreadId, origin });
    }
  }
  return refs;
}

export function resolveFocusTarget(
  state: CockpitStoreState,
  threadId: string,
  subagentId: string | null | undefined,
  childThreadId: string | null | undefined,
): { readonly target: InspectedChildTarget; readonly resolved: boolean } {
  const match = knownSubagents(state, threadId).find(
    (ref) =>
      (childThreadId != null && ref.childThreadId === childThreadId) ||
      (subagentId != null && ref.subagentId === subagentId),
  );
  if (match !== undefined) {
    const resolvedChildId = match.childThreadId ?? childThreadId ?? null;
    return {
      resolved: true,
      target: {
        key: resolvedChildId ?? match.subagentId,
        owningThreadId: threadId,
        subagentId: match.subagentId,
        childThreadId: resolvedChildId,
        origin: match.origin,
      },
    };
  }
  const resolvedChildId = childThreadId ?? null;
  const resolvedSubagentId = subagentId ?? resolvedChildId!;
  return {
    resolved: false,
    target: {
      key: resolvedChildId ?? resolvedSubagentId,
      owningThreadId: threadId,
      subagentId: resolvedSubagentId,
      childThreadId: resolvedChildId,
      origin: resolvedChildId !== null ? "app_owned" : "provider_native",
    },
  };
}

type SubagentActionKeys =
  | "loadThreadSubagents"
  | "refreshNativeChildWork"
  | "resumeDelegatedTask"
  | "stopSubagent"
  | "stopSubagentWave";

/** Paged per-thread subagent summaries, provider-native child work, and stop and resume. */
export function createSubagentsSlice(
  ctx: StoreContext,
  deps: {
    readonly requests: Map<string, symbol>;
    readonly reconcilePendingFocus: () => void;
  },
) {
  const { set, get } = ctx;
  const { requests } = deps;
  let nativeWorkRequestId = 0;

  const writeCache = (
    threadId: string,
    update: (current?: ThreadSubagentsCache) => ThreadSubagentsCache,
  ) =>
    set((state) => ({
      threadSubagentsByThreadId: {
        ...state.threadSubagentsByThreadId,
        [threadId]: update(state.threadSubagentsByThreadId[threadId]),
      },
    }));

  const settledCache = (current?: ThreadSubagentsCache): ThreadSubagentsCache => ({
    entries: current?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
    nextCursor: current?.nextCursor ?? null,
    loading: false,
    loaded: current?.loaded ?? false,
  });

  const patchInspectedNative = (key: string, patch: Partial<CockpitStoreState["inspectedChild"]>) =>
    set((state) =>
      state.inspectedChild.target?.key === key
        ? { inspectedChild: { ...state.inspectedChild, ...patch } }
        : state,
    );

  const actions: Pick<CockpitStoreState, SubagentActionKeys> = {
    loadThreadSubagents: async (threadId, options) => {
      const client = ctx.connectedClient();
      if (client === null) return;
      const reset = options?.reset === true;
      const existing = get().threadSubagentsByThreadId[threadId];
      if (!reset && (existing?.loading || (existing?.loaded && existing.nextCursor === null))) {
        return;
      }
      const cursor = reset ? undefined : (existing?.nextCursor ?? undefined);
      const epoch = ctx.runtime.epoch;
      const request = Symbol();
      requests.set(threadId, request);

      set((state) => {
        const { [threadId]: current, ...remaining } = state.threadSubagentsByThreadId;
        const cache: Record<string, ThreadSubagentsCache> = {
          ...remaining,
          [threadId]: { ...settledCache(current), loading: true },
        };
        const ids = Object.keys(cache);
        if (ids.length > MAX_THREAD_SUBAGENT_CACHES) {
          const evictId = ids.find(
            (id) =>
              id !== threadId &&
              id !== state.activeThreadId &&
              id !== state.inspectedChild.target?.owningThreadId &&
              id !== state.inspectedChild.target?.childThreadId,
          );
          if (evictId !== undefined) {
            delete cache[evictId];
            requests.delete(evictId);
          }
        }
        return { threadSubagentsByThreadId: cache };
      });

      const isCurrent = () => epoch === ctx.runtime.epoch && requests.get(threadId) === request;
      try {
        const result = await client.callUnary("orchestration.getThreadSubagents", {
          threadId,
          ...(cursor === undefined ? {} : { cursor }),
          limit: options?.limit ?? THREAD_SUBAGENTS_PAGE_LIMIT,
        });
        if (!isCurrent()) return;
        requests.delete(threadId);
        set((state) => {
          const current = state.threadSubagentsByThreadId[threadId];
          const entries = reset
            ? result.entries
            : mergeSubagentSummaryPages(
                current?.entries ?? EMPTY_SUBAGENT_SUMMARIES,
                result.entries,
              );
          const fleetOpenByThreadId =
            entries.length > 0
              ? applyAutoOpenFleet(state.fleetOpenByThreadId, [threadId])
              : state.fleetOpenByThreadId;
          return {
            threadSubagentsByThreadId: {
              ...state.threadSubagentsByThreadId,
              [threadId]: { entries, nextCursor: result.nextCursor, loading: false, loaded: true },
            },
            ...(fleetOpenByThreadId !== state.fleetOpenByThreadId ? { fleetOpenByThreadId } : {}),
          };
        });
        deps.reconcilePendingFocus();
      } catch (error) {
        if (!isCurrent()) return;
        requests.delete(threadId);
        writeCache(threadId, settledCache);
        throw error;
      }
    },

    refreshNativeChildWork: async () => {
      const target = get().inspectedChild.target;
      if (target === null || target.origin !== "provider_native" || target.childThreadId !== null) {
        return;
      }
      const client = ctx.connectedClient();
      if (client === null) return;

      const epoch = ctx.runtime.epoch;
      nativeWorkRequestId += 1;
      const reqId = nativeWorkRequestId;
      const isCurrent = () =>
        epoch === ctx.runtime.epoch &&
        reqId === nativeWorkRequestId &&
        get().inspectedChild.target?.key === target.key;
      patchInspectedNative(target.key, { nativeLoading: true, nativeError: null });

      try {
        const result = await client.callUnary("orchestration.getNativeChildWork", {
          threadId: target.owningThreadId,
        });
        if (!isCurrent()) return;
        const latestState = get();
        const telemetry = Object.values(latestState.subagentTelemetryByKey).find(
          (entry) =>
            entry.origin !== "root" &&
            (entry.owningThreadId === target.owningThreadId ||
              entry.parentThreadId === target.owningThreadId) &&
            entry.subagentId === target.subagentId,
        );
        const projSub =
          latestState.activeThread.threadId === target.owningThreadId
            ? latestState.activeThread.projection?.subagents.find(
                (candidate) => candidate.id === target.subagentId,
              )
            : undefined;
        const nativeSessionId =
          nonEmptyString(telemetry?.nativeSessionId) ??
          nonEmptyString(projSub?.nativeTaskRef?.nativeId) ??
          null;
        const matched =
          result.children.find(
            (child) =>
              (nativeSessionId !== null && child.conversationId === nativeSessionId) ||
              child.conversationId === target.subagentId,
          ) ?? null;
        patchInspectedNative(target.key, {
          nativeWork: matched,
          nativeLoading: false,
          nativeError: null,
          nativeRefreshedAtMs: Date.now(),
        });
      } catch (error) {
        if (!isCurrent()) return;
        patchInspectedNative(target.key, {
          nativeLoading: false,
          nativeError: errorMessageOf(error),
        });
        throw error;
      }
    },

    resumeDelegatedTask: async (parentThreadId, taskId, expectedSourceRunId, prompt) => {
      if (get().resumingTaskIds[taskId]) return;
      set((state) => ({ resumingTaskIds: { ...state.resumingTaskIds, [taskId]: true } }));
      const trimmed = prompt?.trim();
      try {
        await get().dispatchCommand({
          type: "thread.delegatedTask.resume",
          commandId: newClientId("cmd"),
          threadId: parentThreadId,
          taskId,
          expectedSourceRunId,
          ...(trimmed ? { prompt: trimmed } : {}),
        });
      } finally {
        set((state) => {
          const { [taskId]: _done, ...resumingTaskIds } = state.resumingTaskIds;
          return { resumingTaskIds };
        });
      }
    },

    stopSubagent: async (threadId, target) => {
      const client = ctx.client();
      const state = get();
      const requestedId = target.subagentId;
      const explicitChildThreadId = nonEmptyString(target.childThreadId);
      const explicitRunId = nonEmptyString(target.runId);
      const matchesChild = (childThreadId: string | null | undefined) =>
        childThreadId === requestedId ||
        (explicitChildThreadId !== null && childThreadId === explicitChildThreadId);

      const projSub =
        state.activeThread.threadId === threadId
          ? state.activeThread.projection?.subagents.find(
              (candidate) => candidate.id === requestedId || matchesChild(candidate.childThreadId),
            )
          : undefined;
      const summary = state.threadSubagentsByThreadId[threadId]?.entries.find(
        (candidate) =>
          candidate.subagentId === requestedId ||
          candidate.key === requestedId ||
          matchesChild(candidate.childThreadId),
      );
      const telemetry = Object.values(state.subagentTelemetryByKey).find(
        (candidate) =>
          candidate.origin !== "root" &&
          (candidate.owningThreadId === threadId || candidate.parentThreadId === threadId) &&
          (candidate.subagentId === requestedId ||
            candidate.key === requestedId ||
            matchesChild(candidate.childThreadId)),
      );

      const resolvedSubagentId =
        projSub?.id ?? summary?.subagentId ?? telemetry?.subagentId ?? requestedId;
      const childThreadId =
        explicitChildThreadId ??
        projSub?.childThreadId ??
        summary?.childThreadId ??
        telemetry?.childThreadId ??
        null;
      const parentRunId =
        explicitRunId ??
        projSub?.runId ??
        summary?.runId ??
        extractRunIdFromWaveId(telemetry?.waveId ?? summary?.waveId) ??
        null;

      if (childThreadId === null && parentRunId === null) {
        throw new Error(`Missing runId for subagent ${resolvedSubagentId}.`);
      }

      const runParentStop = async (): Promise<void> => {
        if (parentRunId === null) return;
        await client.dispatchCommandWithRetry({
          type: "subagent.stop",
          commandId: newClientId("cmd"),
          threadId,
          runId: parentRunId,
          subagentId: resolvedSubagentId,
        });
      };

      const runChildStop = async (): Promise<void> => {
        if (childThreadId === null) return;
        const latest = get();
        const childActiveRunId =
          (latest.inspectedChild.activeThread.threadId === childThreadId
            ? (selectActiveRun(latest.inspectedChild.activeThread.projection)?.id ?? null)
            : null) ??
          latest.shell.threadsById[childThreadId]?.activeRunId ??
          null;
        if (childActiveRunId !== null) {
          try {
            await client.dispatchCommandWithRetry({
              type: "run.interrupt",
              commandId: newClientId("cmd"),
              threadId: childThreadId,
              runId: childActiveRunId,
            });
            return;
          } catch {
            // The run may already be gone; fall through to the force stop.
          }
        }
        await get().forceStopThread(childThreadId);
      };

      const isPausedTask =
        projSub?.workState === "paused" ||
        summary?.workState === "paused" ||
        telemetry?.workState === "paused";
      const [parentResult, childResult] = await Promise.allSettled([
        runParentStop(),
        runChildStop(),
      ]);
      if (isPausedTask && parentResult.status === "rejected") throw parentResult.reason;
      const decisive = childThreadId !== null ? childResult : parentResult;
      if (decisive.status === "rejected") throw decisive.reason;
    },

    stopSubagentWave: async (threadId, subagentIds, waveId) => {
      if (waveId !== undefined) {
        await get().dispatchCommand({
          type: "wave.stop",
          commandId: newClientId("wave-stop"),
          threadId,
          waveId,
        });
        return { stopped: [], failed: [] };
      }
      const uniqueIds = Array.from(new Set(subagentIds));
      const settled = await Promise.allSettled(
        uniqueIds.map((subagentId) => get().stopSubagent(threadId, { subagentId })),
      );
      const stopped: string[] = [];
      const failed: Array<{ readonly subagentId: string; readonly error: string }> = [];
      settled.forEach((outcome, index) => {
        const subagentId = uniqueIds[index]!;
        if (outcome.status === "fulfilled") stopped.push(subagentId);
        else failed.push({ subagentId, error: errorMessageOf(outcome.reason) });
      });
      return { stopped, failed };
    },
  };

  return {
    actions,
    /** Drops any in-flight native-work reply (inspector target changed or session reset). */
    invalidateNativeWork: () => {
      nativeWorkRequestId += 1;
    },
  };
}

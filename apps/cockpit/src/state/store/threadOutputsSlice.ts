import {
  applyCommandOutputFrame,
  commandOutputKey,
  type CommandOutputCursor,
} from "./commandOutput.ts";
import type { StoreContext } from "./context.ts";
import { KeyedRpcStreamPool } from "./keyedRpcStreamPool.ts";
import { isTerminalWorktreePhase, omitKey } from "./storeHelpers.ts";
import { compareIsoTimestamps } from "../valueHelpers.ts";
import type { CockpitStoreState, SubscribeWorktreeSetupOptions } from "./types.ts";

interface DesiredWorktreeSetup {
  readonly ignoreTerminalBefore?: string | null;
  waitingForStart: boolean;
}

/** Live command-output tails and worktree-setup progress, each a keyed WS stream pool. */
export function createThreadOutputsSlice(ctx: StoreContext) {
  const { set } = ctx;
  const commandOutputCursors = new Map<string, CommandOutputCursor>();
  // Surfaces that expanded each (source thread, item); the stream lives while any remain.
  const commandOutputRefs = new Map<string, number>();
  // Attach token per key: frames from a replaced, dropped or pre-disconnect handle are ignored.
  const commandOutputAttach = new Map<string, number>();
  let nextCommandOutputAttach = 0;
  const reportError = (error: { readonly message: string }) => ctx.reportError(error.message);

  const commandOutputs = new KeyedRpcStreamPool<
    "orchestration.subscribeCommandOutput",
    { readonly threadId: string; readonly itemId: string }
  >({
    tag: "orchestration.subscribeCommandOutput",
    getClient: () => ctx.runtime.rpcClient,
    payload: (_key, { threadId, itemId }) => ({ threadId, itemId }),
    replaceLive: true,
    keepDesiredOnError: false,
    dropDesiredOnEnd: true,
    onReportableError: reportError,
    handlers: (key, { threadId, itemId }) => {
      const attach = ++nextCommandOutputAttach;
      commandOutputAttach.set(key, attach);
      commandOutputCursors.delete(key);
      const current = () => commandOutputAttach.get(key) === attach;
      const settle = () => {
        if (!current()) return;
        commandOutputAttach.delete(key);
        commandOutputCursors.delete(key);
        set((state) => {
          // A stream that closes before its first frame leaves an empty finished tail, so the
          // surfaces waiting on it stop loading.
          const tail = state.commandOutputsByItemId[key] ?? {
            itemId,
            threadId,
            text: "",
            truncated: false,
            running: true,
          };
          if (!tail.running) return state;
          return {
            commandOutputsByItemId: {
              ...state.commandOutputsByItemId,
              [key]: { ...tail, running: false },
            },
          };
        });
      };
      return {
        onValue: (frame) => {
          if (!current()) return;
          set((state) => {
            const { tail, cursor } = applyCommandOutputFrame(
              state.commandOutputsByItemId[key],
              commandOutputCursors.get(key),
              threadId,
              itemId,
              frame,
            );
            commandOutputCursors.set(key, cursor);
            return { commandOutputsByItemId: { ...state.commandOutputsByItemId, [key]: tail } };
          });
          if (!frame.running) commandOutputs.desired.delete(key);
        },
        onEnd: () => settle(),
        // A failed stream will not report completion, so its tail must stop claiming to run.
        onError: () => settle(),
      };
    },
  });

  const subscribeCommandOutput = (threadId: string, itemId: string) => {
    const key = commandOutputKey(threadId, itemId);
    const refs = commandOutputRefs.get(key) ?? 0;
    commandOutputRefs.set(key, refs + 1);
    // A finished tail stays cached for extra surfaces; anything else (first ref, a stream torn
    // down while still expanded) needs the desired key back.
    if (refs > 0 && commandOutputs.desired.has(key)) return;
    if (refs > 0 && ctx.get().commandOutputsByItemId[key]?.running === false) return;
    commandOutputs.want(key, { threadId, itemId });
  };

  const unsubscribeCommandOutput = (threadId: string, itemId: string) => {
    const key = commandOutputKey(threadId, itemId);
    const refs = commandOutputRefs.get(key) ?? 0;
    if (refs > 1) {
      commandOutputRefs.set(key, refs - 1);
      return;
    }
    if (refs === 0) return;
    commandOutputRefs.delete(key);
    commandOutputAttach.delete(key);
    commandOutputs.drop(key);
    commandOutputCursors.delete(key);
    if (ctx.get().commandOutputsByItemId[key] === undefined) return;
    set((state) => {
      const { [key]: _released, ...rest } = state.commandOutputsByItemId;
      return { commandOutputsByItemId: rest };
    });
  };

  const worktreeSetups = new KeyedRpcStreamPool<
    "orchestration.subscribeWorktreeSetup",
    DesiredWorktreeSetup
  >({
    tag: "orchestration.subscribeWorktreeSetup",
    getClient: () => ctx.runtime.rpcClient,
    payload: (threadId) => ({ threadId }),
    replaceLive: true,
    keepDesiredOnError: false,
    dropDesiredOnEnd: true,
    onReportableError: reportError,
    handlers: (threadId) => ({
      onValue: (snapshot) => {
        const desired = worktreeSetups.desired.get(threadId);
        // Server's forkIn calls setupTracker.begin asynchronously; do not drop before a real snapshot arrives.
        if (snapshot === null && desired !== undefined && desired.waitingForStart) return;
        const isTerminal = snapshot === null || isTerminalWorktreePhase(snapshot.phase);
        if (snapshot !== null && isTerminal && desired?.ignoreTerminalBefore != null) {
          const snapshotTs = snapshot.endedAt ?? snapshot.startedAt;
          if (
            compareIsoTimestamps(snapshotTs, desired.ignoreTerminalBefore) <= 0 ||
            compareIsoTimestamps(snapshot.startedAt, desired.ignoreTerminalBefore) <= 0
          ) {
            return;
          }
        }
        if (snapshot !== null && desired !== undefined) desired.waitingForStart = false;
        set((state) => ({
          worktreeSetupByThreadId:
            snapshot === null
              ? omitKey(state.worktreeSetupByThreadId, threadId)
              : { ...state.worktreeSetupByThreadId, [threadId]: snapshot },
        }));
        if (isTerminal) worktreeSetups.drop(threadId);
      },
    }),
  });

  const subscribeWorktreeSetup = (threadId: string, options?: SubscribeWorktreeSetupOptions) => {
    if (options?.existingOnly && worktreeSetups.desired.has(threadId)) return;
    worktreeSetups.want(threadId, {
      ...(options?.ignoreTerminalBefore === undefined
        ? {}
        : { ignoreTerminalBefore: options.ignoreTerminalBefore }),
      waitingForStart: !options?.existingOnly,
    });
  };

  const actions: Pick<
    CockpitStoreState,
    "subscribeWorktreeSetup" | "subscribeCommandOutput" | "unsubscribeCommandOutput"
  > = {
    subscribeWorktreeSetup,
    subscribeCommandOutput,
    unsubscribeCommandOutput,
  };

  return {
    actions,
    commandOutputs,
    worktreeSetups,
    subscribeWorktreeSetup,
    releaseWorktreeSetup: (threadId: string) => {
      worktreeSetups.drop(threadId);
      if (Object.hasOwn(ctx.get().worktreeSetupByThreadId, threadId)) {
        set((state) => ({
          worktreeSetupByThreadId: omitKey(state.worktreeSetupByThreadId, threadId),
        }));
      }
    },
    /**
     * Closes every output stream. Keep references only when a reconnect will reattach the existing panes.
     */
    unsubscribeAllCommandOutputs: (clearDesired: boolean) => {
      if (clearDesired) commandOutputRefs.clear();
      commandOutputs.clear(clearDesired);
      commandOutputAttach.clear();
      commandOutputCursors.clear();
    },
  };
}

import { applyCommandOutputFrame } from "./commandOutput.ts";
import type { StoreContext } from "./context.ts";
import { KeyedRpcStreamPool } from "./keyedRpcStreamPool.ts";
import { isTerminalWorktreePhase } from "./storeHelpers.ts";
import { compareIsoTimestamps } from "../valueHelpers.ts";
import type { CockpitStoreState, SubscribeWorktreeSetupOptions } from "./types.ts";

interface DesiredWorktreeSetup {
  readonly ignoreTerminalBefore?: string | null;
  waitingForStart: boolean;
}

/** Live command-output tails and worktree-setup progress, each a keyed WS stream pool. */
export function createThreadOutputsSlice(ctx: StoreContext) {
  const { set } = ctx;
  const commandOutputTrailingCr = new Map<string, boolean>();
  const reportError = (error: { readonly message: string }) => ctx.reportError(error.message);

  const commandOutputs = new KeyedRpcStreamPool<
    "orchestration.subscribeCommandOutput",
    { readonly threadId: string }
  >({
    tag: "orchestration.subscribeCommandOutput",
    getClient: () => ctx.runtime.rpcClient,
    payload: (itemId, { threadId }) => ({ threadId, itemId }),
    replaceLive: true,
    keepDesiredOnError: false,
    dropDesiredOnEnd: true,
    onReportableError: reportError,
    handlers: (itemId, { threadId }) => ({
      onValue: (frame) => {
        set((state) => {
          const { tail, trailingCr } = applyCommandOutputFrame(
            state.commandOutputsByItemId[itemId],
            commandOutputTrailingCr.get(itemId) ?? false,
            threadId,
            itemId,
            frame,
          );
          commandOutputTrailingCr.set(itemId, trailingCr);
          return { commandOutputsByItemId: { ...state.commandOutputsByItemId, [itemId]: tail } };
        });
        if (!frame.running) commandOutputs.desired.delete(itemId);
      },
      onEnd: () => {
        commandOutputTrailingCr.delete(itemId);
        set((state) => {
          const current = state.commandOutputsByItemId[itemId];
          if (current === undefined || !current.running) return state;
          return {
            commandOutputsByItemId: {
              ...state.commandOutputsByItemId,
              [itemId]: { ...current, running: false },
            },
          };
        });
      },
    }),
  });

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
          worktreeSetupByThreadId: { ...state.worktreeSetupByThreadId, [threadId]: snapshot },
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
    subscribeCommandOutput: (threadId, itemId) => commandOutputs.want(itemId, { threadId }),
    unsubscribeCommandOutput: (itemId) => {
      commandOutputs.drop(itemId);
      commandOutputTrailingCr.delete(itemId);
    },
  };

  return {
    actions,
    commandOutputs,
    worktreeSetups,
    subscribeWorktreeSetup,
    unsubscribeAllCommandOutputs: (clearDesired: boolean) => {
      commandOutputs.clear(clearDesired);
      commandOutputTrailingCr.clear();
    },
  };
}

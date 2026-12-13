import { newClientId } from "../cockpitHelpers.ts";
import type { StoreContext } from "./context.ts";
import {
  EARLIER_LAUNCH_NOTICE,
  NEW_THREAD_DRAFT_KEY,
  isPreAcceptanceLaunchError,
  launchFingerprint,
  persistPendingLaunches,
  readPendingLaunches,
  sameDraftAttachments,
} from "./pendingLaunch.ts";
import { errorMessageOf } from "../valueHelpers.ts";
import type { CockpitStoreState, PendingLaunch } from "./types.ts";

/**
 * Thread launches with a tab-session receipt per project, so a reload or reconnect replays a
 * launch whose acceptance is unknown under the same command and thread ids.
 */
export function createLaunchSlice(
  ctx: StoreContext,
  deps: {
    readonly isShellReady: () => boolean;
    readonly subscribeWorktreeSetup: (threadId: string) => void;
  },
) {
  const { set, get } = ctx;
  const pendingLaunches = readPendingLaunches();
  let newThreadDraftProjectId: string | null = null;

  const latestPendingLaunch = () => [...pendingLaunches.values()].at(-1) ?? null;

  const rememberPendingLaunch = (projectId: string, pending: PendingLaunch | null) => {
    pendingLaunches.delete(projectId);
    if (pending !== null) pendingLaunches.set(projectId, pending);
    persistPendingLaunches(pendingLaunches);
    set({ pendingLaunch: pending ?? latestPendingLaunch() });
  };

  const draftSlotHasWork = () => {
    const { draftsByThreadId, pendingUploadsByDraftKey } = get();
    const draft = draftsByThreadId[NEW_THREAD_DRAFT_KEY];
    return (
      (draft !== undefined && (draft.text.trim() !== "" || draft.attachments.length > 0)) ||
      (pendingUploadsByDraftKey[NEW_THREAD_DRAFT_KEY]?.length ?? 0) > 0
    );
  };

  // Never overwrite a live pane and never move focus the user placed elsewhere mid-launch.
  const openLaunched = (
    threadId: string,
    origin: { readonly fromDraft: boolean; readonly sourcePane: string | null | undefined },
  ) => {
    const state = get();
    const { workspace, activeThreadId } = state;
    if (workspace.order.includes(threadId)) {
      if (activeThreadId === origin.sourcePane) state.selectThread(threadId);
      return;
    }
    if (!draftSlotHasWork() && (origin.fromDraft || activeThreadId === null)) {
      state.completeDraftLaunch(threadId);
    } else if (
      !origin.fromDraft &&
      activeThreadId !== null &&
      activeThreadId === origin.sourcePane &&
      workspace.order.length === 1
    ) {
      state.selectThread(threadId);
    } else if (
      origin.sourcePane === undefined ||
      origin.sourcePane !== activeThreadId ||
      origin.fromDraft
    ) {
      state.addBackgroundThread(threadId);
    } else {
      state.openThreadBeside(threadId);
    }
  };

  const executePendingLaunch = async (pending: PendingLaunch, replay = false) => {
    const { input } = pending;
    const epoch = ctx.runtime.epoch;
    const fromDraft = pending.draft !== undefined;
    // A replay has no live gesture: `undefined` never matches a pane, so it cannot claim focus.
    const sourcePane = replay ? undefined : get().activeThreadId;
    const openResult = (threadId: string) => openLaunched(threadId, { fromDraft, sourcePane });
    let current = pending;
    const markMayHaveCommitted = () => {
      if (epoch !== ctx.runtime.epoch || current.mayHaveCommitted) return;
      current = { ...current, mayHaveCommitted: true };
      rememberPendingLaunch(input.projectId, current);
    };
    set({ launchingThreadId: input.threadId });
    rememberPendingLaunch(input.projectId, pending);
    try {
      let result;
      try {
        result = await ctx.client().callUnaryWithRetry("orchestration.launchThread", input, {
          onRetry: markMayHaveCommitted,
        });
      } catch (error) {
        if (epoch === ctx.runtime.epoch) {
          if (!current.mayHaveCommitted && isPreAcceptanceLaunchError(error)) {
            rememberPendingLaunch(input.projectId, null);
          } else {
            markMayHaveCommitted();
          }
          if (replay) set({ lastError: errorMessageOf(error) });
        }
        throw error;
      }
      if (epoch !== ctx.runtime.epoch) return result;
      rememberPendingLaunch(input.projectId, null);
      if (pending.edited && result.resumed) {
        openResult(result.threadId);
        set({ lastError: EARLIER_LAUNCH_NOTICE });
        throw new Error(EARLIER_LAUNCH_NOTICE);
      }
      const draft = get().draftsByThreadId[NEW_THREAD_DRAFT_KEY];
      if (
        pending.draft !== undefined &&
        (newThreadDraftProjectId === null || newThreadDraftProjectId === input.projectId) &&
        draft?.text === pending.draft.text &&
        sameDraftAttachments(draft, pending.draft.attachmentIds) &&
        !get().pendingUploadsByDraftKey[NEW_THREAD_DRAFT_KEY]?.length
      ) {
        get().clearSubmittedDraft(NEW_THREAD_DRAFT_KEY, pending.draft);
      }
      if (replay) set({ lastError: null });
      openResult(result.threadId);
      if (input.workspaceStrategy.type === "worktree") {
        deps.subscribeWorktreeSetup(result.threadId);
      }
      return result;
    } finally {
      if (epoch === ctx.runtime.epoch) set({ launchingThreadId: null });
    }
  };

  const replayPendingLaunches = async () => {
    const epoch = ctx.runtime.epoch;
    for (const pending of Array.from(pendingLaunches.values())) {
      if (epoch !== ctx.runtime.epoch || !deps.isShellReady() || get().launchingThreadId !== null) {
        return;
      }
      if (pendingLaunches.get(pending.input.projectId) === pending) {
        await executePendingLaunch(pending, true).catch(() => undefined);
      }
    }
  };

  const actions: Pick<CockpitStoreState, "launchThread" | "setNewThreadDraftProjectId"> = {
    launchThread: async (input) => {
      const { launchingThreadId, shell, draftsByThreadId } = get();
      if (launchingThreadId !== null) throw new Error("A thread launch is already in progress.");
      const pendingLaunch = pendingLaunches.get(input.projectId);
      const fingerprint = launchFingerprint(input);
      const draft = draftsByThreadId[NEW_THREAD_DRAFT_KEY];
      const message = input.initialMessage;
      const attachmentIds = message?.attachments.map(({ id }) => id).toSorted() ?? [];
      const submittedDraft =
        draft !== undefined &&
        draft.text.trim() === message?.text &&
        sameDraftAttachments(draft, attachmentIds)
          ? { text: draft.text, attachmentIds }
          : undefined;
      const withDraft = submittedDraft === undefined ? {} : { draft: submittedDraft };
      if (pendingLaunch !== undefined) {
        if (pendingLaunch.fingerprint === fingerprint) {
          return executePendingLaunch({ ...pendingLaunch, ...withDraft });
        }
        const threadId = pendingLaunch.input.threadId;
        if (
          Object.hasOwn(shell.threadsById, threadId) ||
          Object.hasOwn(shell.archivedThreadsById, threadId)
        ) {
          rememberPendingLaunch(input.projectId, null);
          openLaunched(threadId, {
            fromDraft: submittedDraft !== undefined,
            sourcePane: get().activeThreadId,
          });
          set({ lastError: EARLIER_LAUNCH_NOTICE });
          throw new Error(EARLIER_LAUNCH_NOTICE);
        }
      }
      return executePendingLaunch({
        input: {
          ...input,
          commandId: pendingLaunch?.input.commandId ?? input.commandId ?? newClientId("cmd"),
          threadId: pendingLaunch?.input.threadId ?? input.threadId ?? newClientId("thread"),
          ...(message === undefined
            ? {}
            : {
                initialMessage: {
                  ...message,
                  messageId:
                    pendingLaunch?.input.initialMessage?.messageId ??
                    message.messageId ??
                    newClientId("msg"),
                },
              }),
        },
        fingerprint,
        mayHaveCommitted: pendingLaunch?.mayHaveCommitted ?? false,
        ...(pendingLaunch === undefined ? {} : { edited: true }),
        ...withDraft,
      });
    },

    setNewThreadDraftProjectId: (projectId) => {
      newThreadDraftProjectId = projectId;
    },
  };

  return {
    actions,
    latestPendingLaunch,
    replayPendingLaunches,
    /** Retain the persisted receipts so launches can replay after a reload. */
    clear: () => {
      pendingLaunches.clear();
      newThreadDraftProjectId = null;
    },
  };
}

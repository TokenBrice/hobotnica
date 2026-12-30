import { newClientId } from "../cockpitHelpers.ts";
import type { StoreContext } from "./context.ts";
import {
  EARLIER_LAUNCH_NOTICE,
  NEW_THREAD_DRAFT_KEY,
  isLaunchRejection,
  isPreAcceptanceLaunchError,
  launchFingerprint,
  persistPendingLaunches,
  readPendingLaunches,
  sameDraftAttachments,
} from "./pendingLaunch.ts";
import { errorMessageOf } from "../valueHelpers.ts";
import type { CockpitStoreState, MissionLaunchOrigin, PendingLaunch } from "./types.ts";

/**
 * Thread launches with a tab-session receipt per project, so a reload or reconnect replays a
 * launch whose acceptance is unknown under the same command and thread ids.
 */
export function createLaunchSlice(
  ctx: StoreContext,
  deps: {
    readonly isShellReady: () => boolean;
    readonly subscribeWorktreeSetup: CockpitStoreState["subscribeWorktreeSetup"];
  },
) {
  const { set, get } = ctx;
  const pendingLaunches = readPendingLaunches();
  // `undefined` until a draft registers; `null` is a draft on a Scratch workspace not created yet.
  let newThreadDraftProjectId: string | null | undefined;

  const latestPendingLaunch = () => [...pendingLaunches.values()].at(-1) ?? null;

  const failedLaunches = () =>
    [...pendingLaunches.values()].filter((pending) => pending.rejection !== undefined);

  const rememberPendingLaunch = (projectId: string, pending: PendingLaunch | null) => {
    pendingLaunches.delete(projectId);
    if (pending !== null) pendingLaunches.set(projectId, pending);
    persistPendingLaunches(pendingLaunches);
    set({ pendingLaunch: pending ?? latestPendingLaunch(), failedLaunches: failedLaunches() });
  };

  const forgetProjects = (projectIds: ReadonlySet<string>) => {
    for (const projectId of projectIds) {
      if (pendingLaunches.has(projectId)) rememberPendingLaunch(projectId, null);
    }
  };

  const draftSlotHasWork = () => {
    const { draftsByThreadId, pendingUploadsByDraftKey } = get();
    const draft = draftsByThreadId[NEW_THREAD_DRAFT_KEY];
    return (
      (draft !== undefined && (draft.text.trim() !== "" || draft.attachments.length > 0)) ||
      (pendingUploadsByDraftKey[NEW_THREAD_DRAFT_KEY]?.length ?? 0) > 0
    );
  };

  const matchesDraftProject = (id: string) =>
    newThreadDraftProjectId === undefined || newThreadDraftProjectId === id;

  const openLaunched = (
    threadId: string,
    projectId: string,
    fromDraft: boolean,
    origin: MissionLaunchOrigin | null,
  ) => {
    const state = get();
    const { workspace, activeThreadId, activeLens } = state;
    const unchanged =
      origin !== null &&
      origin.activeThreadId === activeThreadId &&
      origin.activeLens === activeLens;
    const emptyDraft = workspace.order.includes(null) && !draftSlotHasWork();
    if (fromDraft && emptyDraft && matchesDraftProject(projectId)) {
      state.completeDraftLaunch(threadId);
      return;
    }
    if (workspace.order.includes(threadId)) {
      if (!fromDraft && unchanged) state.selectThread(threadId);
      return;
    }
    // A replay can occupy the initial blank workspace, never a new draft beside another chat.
    if (
      !fromDraft &&
      origin === null &&
      workspace.order.length === 1 &&
      emptyDraft &&
      matchesDraftProject(projectId)
    ) {
      state.completeDraftLaunch(threadId);
    } else if (fromDraft || !unchanged) {
      state.addBackgroundThread(threadId);
    } else if (workspace.order.length === 1 && (activeThreadId !== null || emptyDraft)) {
      state.selectThread(threadId);
    } else {
      state.openThreadBeside(threadId);
    }
  };

  const executePendingLaunch = async (
    pending: PendingLaunch,
    origin: MissionLaunchOrigin | null,
  ) => {
    const { rejection: priorRejection, ...receipt } = pending;
    const input = { ...pending.input, compactReceipt: true as const };
    const epoch = ctx.runtime.epoch;
    const replay = origin === null;
    const openResult = (threadId: string) =>
      openLaunched(threadId, input.projectId, pending.draft !== undefined, origin);
    let current: PendingLaunch = { ...receipt, input };
    /** False when the receipt was discarded, or its project removed, while this attempt ran. */
    const update = (next: PendingLaunch | null): boolean => {
      if (epoch !== ctx.runtime.epoch || pendingLaunches.get(input.projectId) !== current) {
        return false;
      }
      if (next !== null) current = next;
      rememberPendingLaunch(input.projectId, next);
      return true;
    };
    const markMayHaveCommitted = () => {
      if (!current.mayHaveCommitted) update({ ...current, mayHaveCommitted: true });
    };
    set({ launchingThreadId: input.threadId });
    rememberPendingLaunch(input.projectId, current);
    try {
      let result;
      try {
        result = await ctx.client().callUnaryWithRetry("orchestration.launchThread", input, {
          onRetry: markMayHaveCommitted,
        });
      } catch (error) {
        if (epoch === ctx.runtime.epoch) {
          const preAcceptance = isPreAcceptanceLaunchError(error);
          const message = errorMessageOf(error);
          const rejected =
            preAcceptance || ((replay || priorRejection !== undefined) && isLaunchRejection(error));
          if (!current.mayHaveCommitted && preAcceptance) update(null);
          else if (rejected) update({ ...current, mayHaveCommitted: true, rejection: message });
          else markMayHaveCommitted();
          if (replay) {
            set({ lastError: rejected ? `Pending launch failed. ${message}` : message });
          }
        }
        throw error;
      }
      if (!update(null)) return result;
      if (pending.edited && result.resumed) {
        openResult(result.threadId);
        set({ lastError: EARLIER_LAUNCH_NOTICE });
        throw new Error(EARLIER_LAUNCH_NOTICE);
      }
      const draft = get().draftsByThreadId[NEW_THREAD_DRAFT_KEY];
      if (
        pending.draft !== undefined &&
        matchesDraftProject(input.projectId) &&
        draft?.text === pending.draft.text &&
        sameDraftAttachments(draft, pending.draft.attachmentIds) &&
        !get().pendingUploadsByDraftKey[NEW_THREAD_DRAFT_KEY]?.length
      ) {
        get().clearSubmittedDraft(NEW_THREAD_DRAFT_KEY, pending.draft);
      }
      if (replay) set({ lastError: null });
      openResult(result.threadId);
      if (input.workspaceStrategy.type === "worktree") {
        deps.subscribeWorktreeSetup(result.threadId, {
          existingOnly:
            result.resumed &&
            !("preparing" in result
              ? result.preparing
              : result.projection.runs.some((run) => run.status === "preparing")),
        });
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
      if (
        pending.rejection === undefined &&
        pendingLaunches.get(pending.input.projectId) === pending
      ) {
        await executePendingLaunch(pending, null).catch(() => undefined);
      }
    }
  };

  const actions: Pick<
    CockpitStoreState,
    "launchThread" | "retryFailedLaunch" | "discardFailedLaunch" | "setNewThreadDraftProjectId"
  > = {
    retryFailedLaunch: async (projectId) => {
      const failed = pendingLaunches.get(projectId);
      if (failed?.rejection === undefined) return;
      if (get().launchingThreadId !== null) {
        throw new Error("A thread launch is already in progress.");
      }
      const { activeThreadId, activeLens } = get();
      await executePendingLaunch(failed, { activeThreadId, activeLens });
    },

    discardFailedLaunch: (projectId) => {
      if (pendingLaunches.get(projectId)?.rejection !== undefined) {
        rememberPendingLaunch(projectId, null);
      }
    },

    launchThread: async (input, source) => {
      const { launchingThreadId, shell, draftsByThreadId, activeThreadId, activeLens } = get();
      const mission = source !== undefined && !("draft" in source) ? source : undefined;
      const origin = mission ?? { activeThreadId, activeLens };
      if (launchingThreadId !== null) throw new Error("A thread launch is already in progress.");
      const pendingLaunch = pendingLaunches.get(input.projectId);
      const fingerprint = launchFingerprint(input);
      const draft = draftsByThreadId[NEW_THREAD_DRAFT_KEY];
      const message = input.initialMessage;
      const attachmentIds = message?.attachments.map(({ id }) => id).toSorted() ?? [];
      const inferredDraft =
        source === undefined &&
        draft !== undefined &&
        draft.text.trim() === message?.text &&
        sameDraftAttachments(draft, attachmentIds)
          ? { text: draft.text, attachmentIds }
          : undefined;
      const submittedDraft =
        source !== undefined && "draft" in source
          ? { text: source.draft.text, attachmentIds: source.draft.attachmentIds.toSorted() }
          : inferredDraft;
      const withDraft = submittedDraft === undefined ? {} : { draft: submittedDraft };
      if (pendingLaunch !== undefined) {
        if (pendingLaunch.fingerprint === fingerprint) {
          return executePendingLaunch({ ...pendingLaunch, ...withDraft }, origin);
        }
        const threadId = pendingLaunch.input.threadId;
        if (
          Object.hasOwn(shell.threadsById, threadId) ||
          Object.hasOwn(shell.archivedThreadsById, threadId)
        ) {
          rememberPendingLaunch(input.projectId, null);
          openLaunched(threadId, input.projectId, submittedDraft !== undefined, origin);
          set({ lastError: EARLIER_LAUNCH_NOTICE });
          throw new Error(EARLIER_LAUNCH_NOTICE);
        }
      }
      return executePendingLaunch(
        {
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
        },
        origin,
      );
    },

    setNewThreadDraftProjectId: (projectId) => {
      newThreadDraftProjectId = projectId;
    },
  };

  return {
    actions,
    latestPendingLaunch,
    failedLaunches,
    replayPendingLaunches,
    forgetProjects,
    /** Retain the persisted receipts so launches can replay after a reload. */
    clear: () => {
      pendingLaunches.clear();
      newThreadDraftProjectId = undefined;
    },
  };
}

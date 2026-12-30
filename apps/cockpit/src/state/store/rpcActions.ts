import type { WireServerDrainState } from "@hobotnica/contracts/cockpitWireTypes";

import { assertRequestsSynchronized } from "../approvalResolution.ts";
import { forward, type StoreContext } from "./context.ts";
import { withDrainState } from "./storeHelpers.ts";
import type { CockpitStoreState } from "./types.ts";

type RpcActionKeys =
  | "requestDrainAndRestart"
  | "cancelDrain"
  | "getQuotaSwitchOffer"
  | "switchQuotaAndContinue"
  | "getQuotaPools"
  | "getVoiceStatus"
  | "testVoiceEndpoint"
  | "skipVoiceCleanup"
  | "stopVoiceCapture"
  | "cancelVoiceCapture"
  | "focusInClaudeVille"
  | "searchThreads"
  | "getPullRequestSummary"
  | "getPullRequestChecks"
  | "runPullRequestAction"
  | "cancelWorktreeSetup"
  | "answerSecretRequest"
  | "deletePendingAttachment"
  | "mintMarkdownMediaUrls"
  | "mintAssetUrl"
  | "openInEditor"
  | "openExternal"
  | "mutateProject"
  | "ensureScratchProject"
  | "createNewProject"
  | "lookupRepository"
  | "cancelProjectClone"
  | "listVcsRefs"
  | "browseDirectories"
  | "forceStopThread";

/** Actions that are one unary RPC each, with at most an argument reshape. */
export function createRpcActions(ctx: StoreContext): Pick<CockpitStoreState, RpcActionKeys> {
  const { call, set } = ctx;
  const applyDrainState = async (request: Promise<WireServerDrainState>) => {
    const epoch = ctx.runtime.epoch;
    const drainState = await request;
    if (epoch === ctx.runtime.epoch) {
      set((state) => ({ serverConfig: withDrainState(state.serverConfig, drainState) }));
    }
    return drainState;
  };

  return {
    requestDrainAndRestart: (input) =>
      applyDrainState(call("system.requestDrainAndRestart", input)),
    cancelDrain: () => applyDrainState(call("system.cancelDrain", {})),
    getQuotaSwitchOffer: (threadId) => call("orchestration.getQuotaSwitchOffer", { threadId }),
    switchQuotaAndContinue: (input) =>
      ctx.client().callUnaryWithRetry("orchestration.switchQuotaAndContinue", input),
    getQuotaPools: () => call("orchestration.getQuotaPools", {}),
    getVoiceStatus: forward(ctx, "voice.getStatus"),
    testVoiceEndpoint: forward(ctx, "voice.testEndpoint"),
    skipVoiceCleanup: forward(ctx, "voice.skipCleanup"),
    stopVoiceCapture: forward(ctx, "voice.stopCapture"),
    cancelVoiceCapture: forward(ctx, "voice.cancelCapture"),
    focusInClaudeVille: forward(ctx, "claudeville.focus"),
    searchThreads: forward(ctx, "orchestration.searchThreads"),
    getPullRequestSummary: forward(ctx, "pullRequests.summary"),
    getPullRequestChecks: forward(ctx, "pullRequests.checks"),
    runPullRequestAction: forward(ctx, "pullRequests.runAction"),
    cancelWorktreeSetup: (threadId) => call("orchestration.worktreeSetup.cancel", { threadId }),
    answerSecretRequest: async (input) => {
      assertRequestsSynchronized(ctx.get(), input.threadId);
      return call("secrets.answerRequest", input);
    },
    deletePendingAttachment: (attachmentId) => call("attachments.delete", { attachmentId }),
    mintMarkdownMediaUrls: forward(ctx, "assets.createMarkdownMediaUrls"),
    mintAssetUrl: forward(ctx, "assets.createUrl"),
    openInEditor: forward(ctx, "shell.openInEditor"),
    openExternal: (url) => call("shell.openExternal", { url }),
    mutateProject: forward(ctx, "projects.mutate"),
    ensureScratchProject: () => call("projects.ensureScratch", {}),
    createNewProject: forward(ctx, "projects.createNew"),
    lookupRepository: forward(ctx, "sourceControl.lookupRepository"),
    cancelProjectClone: (projectId) => call("projectClone.cancel", { projectId }),
    listVcsRefs: (cwd, options = {}) => call("vcs.listRefs", { cwd, ...options }),
    browseDirectories: (partialPath, cwdOrOptions) => {
      const options =
        typeof cwdOrOptions === "string" ? { cwd: cwdOrOptions } : (cwdOrOptions ?? {});
      return call("filesystem.browse", {
        partialPath,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.showHidden === undefined ? {} : { showHidden: options.showHidden }),
      });
    },
    forceStopThread: (threadId, runId) =>
      call("orchestration.forceStopThread", {
        threadId,
        ...(runId === undefined ? {} : { runId }),
      }),
  };
}

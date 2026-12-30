import type { OrchestrationV2DomainEvent } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { OrchestratorProjectionError, reject, type OrchestratorV2Error } from "./errors.ts";
import {
  type RuntimeRequestCommands,
  type RuntimeRequestCommandsDeps,
  makeRuntimeRequestCommands,
} from "./runtimeRequestCommands.ts";
import {
  type SubagentFollowup,
  type SubagentFollowupDeps,
  makeSubagentFollowup,
} from "./subagentFollowup.ts";
import {
  type ThreadLifecycleMutation,
  type ThreadLifecycleCommandsDeps,
  makeThreadLifecycleCommands,
} from "./threadLifecycleCommands.ts";
import {
  type ThreadPrIssueMutation,
  type ThreadPrIssueCommandsDeps,
  makeThreadPrIssueCommands,
} from "./threadPrIssueCommands.ts";
import {
  type ThreadRuntimeConfigCommands,
  type ThreadRuntimeConfigMutation,
  type ThreadRuntimeConfigCommandsDeps,
  makeThreadRuntimeConfigCommands,
} from "./threadRuntimeConfigCommands.ts";

export { questionAnswerProblem } from "./runtimeRequestCommands.ts";

type ThreadMutation = ThreadLifecycleMutation | ThreadPrIssueMutation | ThreadRuntimeConfigMutation;

/** The mutation router; module commands that end in a mutation re-enter it. */
export interface ThreadMutationDispatch {
  readonly dispatchThreadMutation: (
    command: ThreadMutation,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: { readonly pruneQueuedPullRequestWakes?: boolean },
  ) => Effect.Effect<void, OrchestratorV2Error>;
}

/** What the root supplies: every module's needs except the ones the modules meet for each other. */
type ThreadCommandsDeps = SubagentFollowupDeps &
  Omit<RuntimeRequestCommandsDeps, keyof SubagentFollowup> &
  Omit<ThreadPrIssueCommandsDeps, keyof ThreadMutationDispatch> &
  Omit<ThreadRuntimeConfigCommandsDeps, keyof SubagentFollowup | keyof ThreadMutationDispatch> &
  Omit<
    ThreadLifecycleCommandsDeps,
    keyof RuntimeRequestCommands | keyof ThreadRuntimeConfigCommands | keyof ThreadMutationDispatch
  >;

/** Thread lifecycle, links, configuration and runtime request commands. */
export const makeThreadCommands = (ctx: ThreadCommandsDeps) => {
  const mutations: ThreadMutationDispatch = {
    dispatchThreadMutation: (...args) => dispatchThreadMutation(...args),
  };
  const followup = makeSubagentFollowup(ctx);
  const requests = makeRuntimeRequestCommands({ ...ctx, ...followup });
  const links = makeThreadPrIssueCommands({ ...ctx, ...mutations });
  const config = makeThreadRuntimeConfigCommands({ ...ctx, ...followup, ...mutations });
  const lifecycle = makeThreadLifecycleCommands({
    ...ctx,
    dispatchRuntimeRequestRespond: requests.dispatchRuntimeRequestRespond,
    detachProviderSessions: config.detachProviderSessions,
    ...mutations,
  });

  const dispatchThreadMutation = Effect.fn("orchestrationV2.dispatch.threadMutation")(function* (
    command: ThreadMutation,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: { readonly pruneQueuedPullRequestWakes?: boolean },
  ): Effect.fn.Return<void, OrchestratorV2Error> {
    const thread = yield* ctx.projectionStore.getThread(command.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorProjectionError({
            threadId: command.threadId,
            cause,
          }),
      ),
    );
    if (thread.deletedAt !== null) {
      return yield* reject(command, "not_found", `Thread ${command.threadId} is deleted.`);
    }
    switch (command.type) {
      case "thread.settle":
      case "thread.unsettle":
      case "thread.auto-settle.set":
      case "thread.active.reorder":
      case "thread.mark-unread":
        return yield* lifecycle.mutateThreadLifecycle(command, thread, events, effects);
      case "thread.metadata.update":
      case "thread.title.regeneration.complete":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        return yield* config.mutateThreadRuntimeConfig(command, thread, events, effects);
      default:
        return yield* links.mutateThreadLinks(command, thread, events, options);
    }
  });

  return {
    recordSubagentFollowup: followup.recordSubagentFollowup,
    ...requests,
    dispatchPullRequestWatchSync: links.dispatchPullRequestWatchSync,
    dispatchThreadMutation,
    dispatchThreadMetadataUpdate: config.dispatchThreadMetadataUpdate,
    dispatchProviderSessionDetach: config.dispatchProviderSessionDetach,
    dispatchThreadProjectAdoptFolder: config.dispatchThreadProjectAdoptFolder,
    dispatchThreadQuotaSwitch: config.dispatchThreadQuotaSwitch,
    getQuotaSwitchOffer: config.getQuotaSwitchOffer,
    switchQuotaAndContinue: config.switchQuotaAndContinue,
    autoSwitchLimitRecovery: config.autoSwitchLimitRecovery,
    autoArmLimitRecovery: config.autoArmLimitRecovery,
    createThread: lifecycle.createThread,
    dispatchThreadVisit: lifecycle.dispatchThreadVisit,
    dispatchThreadAutoSettle: lifecycle.dispatchThreadAutoSettle,
    planThreadDelete: lifecycle.planThreadDelete,
    dispatchWorktreeCleanupRecord: lifecycle.dispatchWorktreeCleanupRecord,
    dispatchQueueStart: lifecycle.dispatchQueueStart,
    dispatchThreadFork: lifecycle.dispatchThreadFork,
  };
};

export type ThreadCommands = ReturnType<typeof makeThreadCommands>;

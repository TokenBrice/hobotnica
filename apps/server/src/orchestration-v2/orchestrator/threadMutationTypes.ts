import type {
  CommandId,
  OrchestrationV2DomainEvent,
  OrchestrationV2LimitRecoveryUpdate,
  OrchestrationV2ServerCommand,
  QuotaSwitchInput,
  QuotaSwitchOffer,
  QuotaSwitchResult,
  ThreadId,
} from "@hobotnica/contracts";
import type * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import type { ProjectionLimitRecoveryCandidate } from "../ProjectionStore.ts";
import type { OrchestratorV2Error } from "./errors.ts";
import type { ObservedQuotaFailure } from "./helpers.ts";

export type ThreadLifecycleMutation = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.settle"
      | "thread.unsettle"
      | "thread.auto-settle.set"
      | "thread.active.reorder"
      | "thread.mark-unread";
  }
>;

export type ThreadPrIssueMutation = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.pull-request.link"
      | "thread.pull-request.unlink"
      | "thread.pull-request-link.sync"
      | "thread.issue.link"
      | "thread.issue.unlink"
      | "thread.pull-request.watch"
      | "thread.pull-request-watch.sync"
      | "thread.pull-request-watch.checks-reopen"
      | "thread.pull-request.sync";
  }
>;

export type ThreadMetadataUpdate = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.metadata.update" }
>;
export type ThreadMetadataMutation =
  | ThreadMetadataUpdate
  | Extract<OrchestrationV2ServerCommand, { readonly type: "thread.title.regeneration.complete" }>;
export type ThreadProviderMutation = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.runtime-mode.set"
      | "thread.interaction-mode.set"
      | "thread.model-selection.set"
      | "provider.switch";
  }
>;
export type ThreadRuntimeConfigMutation = ThreadMetadataMutation | ThreadProviderMutation;

export type ThreadMutation =
  | ThreadLifecycleMutation
  | ThreadPrIssueMutation
  | ThreadRuntimeConfigMutation;

/** The mutation router; module commands that end in a mutation re-enter it. */
export interface ThreadMutationDispatch {
  readonly dispatchThreadMutation: (
    command: ThreadMutation,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: { readonly pruneQueuedPullRequestWakes?: boolean },
  ) => Effect.Effect<void, OrchestratorV2Error>;
}

/** The quota switches the root service exposes from the runtime configuration commands. */
export interface ThreadQuotaCommands {
  readonly getQuotaSwitchOffer: (
    threadId: ThreadId,
  ) => Effect.Effect<QuotaSwitchOffer, OrchestratorV2Error>;
  readonly switchQuotaAndContinue: (
    input: QuotaSwitchInput & ObservedQuotaFailure,
  ) => Effect.Effect<QuotaSwitchResult, OrchestratorV2Error>;
  readonly autoSwitchLimitRecovery: (
    input: ProjectionLimitRecoveryCandidate,
  ) => Effect.Effect<boolean, OrchestratorV2Error>;
  readonly autoArmLimitRecovery: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  }) => Effect.Effect<void, OrchestratorV2Error>;
}

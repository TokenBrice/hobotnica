import { type OrchestrationV2Subagent, ThreadId } from "@hobotnica/contracts";
import * as KeyedLock from "../../lib/KeyedLock.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ProjectStore from "../ProjectStore.ts";
import { CommandPolicyV2 } from "../CommandPolicy.ts";
import { CommandReceiptStoreV2 } from "../CommandReceiptStore.ts";
import { ContextHandoffServiceV2 } from "../ContextHandoffService.ts";
import { EventSinkV2 } from "../EventSink.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import { ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "../ProviderSwitchService.ts";
import { RuntimePolicyV2 } from "../RuntimePolicy.ts";
import { ThreadForkServiceV2 } from "../ThreadForkService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { OrchestratorV2Error } from "./errors.ts";
import type { OrchestratorDispatchCommand, OrchestratorV2DispatchResult } from "./helpers.ts";

/** The services every orchestrator module reads from its context, acquired in layer order. */
export const acquireOrchestratorServices = Effect.gen(function* () {
  const commandPolicy = yield* CommandPolicyV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const eventSink = yield* EventSinkV2;
  const commandReceipts = yield* CommandReceiptStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const wakeGroups = yield* projectionStore.wakeGroups;
  const taskTimeouts = yield* projectionStore.taskTimeouts;
  const scope = yield* Effect.scope;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const providerSessions = yield* ProviderSessionManagerV2;
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const quotaProviders = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
  );
  const runtimePolicy = yield* RuntimePolicyV2;
  const threadForkService = yield* ThreadForkServiceV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const messageIntake = yield* KeyedLock.make<ThreadId>();
  return {
    commandPolicy,
    contextHandoffService,
    eventSink,
    commandReceipts,
    idAllocator,
    projects,
    worktreeSetupTracker,
    projectionStore,
    wakeGroups,
    taskTimeouts,
    scope,
    effectOutbox,
    providerAdapters,
    continuationRequests,
    providerSessions,
    providerSwitchService,
    serverSettings,
    quotaProviders,
    runtimePolicy,
    threadForkService,
    threadDispatch,
    messageIntake,
  };
});

export type OrchestratorServices = Effect.Success<typeof acquireOrchestratorServices>;

/** Receipt dispatch runs every module's handlers, and some handlers re-enter it. */
export interface ReceiptDispatch {
  readonly dispatchWithReceiptEffect: (
    command: OrchestratorDispatchCommand,
    sideChatIds?: ReadonlyArray<ThreadId>,
    cancelledTask?: OrchestrationV2Subagent,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
}

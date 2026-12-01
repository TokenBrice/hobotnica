import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as Layer from "effect/Layer";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as SubagentActivityHub from "./SubagentActivityHub.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as CheckpointOperations from "./CheckpointOperations.ts";
import * as TurnCheckpointService from "./TurnCheckpointService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";

export const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);

const layerWorkspaceFoldersProvided = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.merge(ProjectStore.layer, TaskFolderStore.layer)),
);

const layerRuntimePolicyProvided = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(layerWorkspaceFoldersProvided),
  Layer.provide(GitVcsDriver.layer),
  Layer.provide(ProjectStore.layer),
);

const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provide(layerEventInfrastructure),
);
const layerCommandReceiptStoreProvided = CommandReceiptStore.layerFromApplicationReceipts.pipe(
  Layer.provide(layerEventInfrastructure),
);

const layerStores = Layer.mergeAll(
  layerEventInfrastructure,
  layerEventStoreProvided,
  ProjectionStore.layer,
  ProjectStore.layer,
  layerCommandReceiptStoreProvided,
  EffectOutbox.layer,
  TurnItemPositionStore.layer,
);

// The server provides this same layer to thread subscriptions; memoized, they share one registry.
export const layerEventSink = EventSink.layerFromStores.pipe(
  Layer.provide(Layer.merge(layerStores, ThreadViewers.layer)),
);
const layerTurnCheckpointServiceProvided = TurnCheckpointService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      GitVcsDriver.layerVcs,
    ),
  ),
);
const layerCheckpointOperationsProvided = CheckpointOperations.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      ProjectionStore.layer,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
      TaskFolderStore.layer,
      layerCommandReceiptStoreProvided,
      layerRuntimePolicyProvided,
      GitVcsDriver.layerVcs,
    ),
  ),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerStores),
);

export const layerProjectService = ProjectService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, layerEventSink, IdAllocator.layer),
  ),
);

const layerSubagentActivityHubProvided = SubagentActivityHub.layer.pipe(
  Layer.provide(Layer.mergeAll(layerEventSink, ProjectStore.layer)),
);

const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer,
      layerSubagentActivityHubProvided,
    ),
  ),
);

const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
);

const layerProviderSwitchServiceProvided = ProviderSwitchService.layer.pipe(
  Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
);

const layerCommandOutputHubProvided = CommandOutputHub.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer)),
);

const layerProviderSessionManagerProvided = ProviderSessionManager.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCommandOutputHubProvided,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      ProjectionStore.layer,
      ProviderInstallationGate.layer,
    ),
  ),
);

const layerProviderAuthServiceProvided = ProviderAuthService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);

const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      PreviewAgentActivity.layer,
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      TurnItemPositionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);

const layerProviderTurnStartServiceProvided = ProviderTurnStartService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerContextHandoffServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectionStore.layer,
      layerProviderSessionManagerProvided,
      layerProviderAuthServiceProvided,
      layerRunExecutionServiceProvided,
      layerRuntimePolicyProvided,
      TurnItemPositionStore.layer,
      TaskFolderStore.layer,
      // The same instance as thread management's, which hands over send-time recreations.
      layerThreadWorktreeRestore,
    ),
  ),
);

const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerEventSink, ProjectionStore.layer, layerProviderSessionManagerProvided),
  ),
);
const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStore.layer, layerProviderSessionManagerProvided)),
);
const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
  Layer.provide(Layer.mergeAll(ProjectionStore.layer, layerEventSink, GitVcsDriver.layer)),
);

const layerOrchestratorProvided = Orchestrator.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandPolicy.layer,
      layerStores,
      layerEventSink,
      layerCommandReceiptStoreProvided,
      layerContextHandoffServiceProvided,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      // Reuse the continuation worker's layer reference so memoization shares one request queue.
      ProviderContinuationRequests.layer,
      layerProviderEventIngestorProvided,
      layerRuntimePolicyProvided,
      layerProviderSessionManagerProvided,
      layerProviderSwitchServiceProvided,
      layerRunExecutionServiceProvided,
      ThreadForkService.layer,
    ),
  ),
);

const layerThreadManagementProvided = ThreadManagementService.layerWithWorktreeRestore.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerOrchestratorProvided,
      layerCommandReceiptStoreProvided,
      layerProviderSessionManagerProvided,
      layerThreadWorktreeRestore,
    ),
  ),
);
export const layerWorktreeSetupRunner = WorktreeSetupRunner.layer.pipe(
  Layer.provide(layerProjectService),
  // Whether a thread came from a linked environment, which skips setup.
  Layer.provide(ProjectionStore.layer),
  Layer.provide(layerCommandOutputHubProvided),
);
const layerManagedProjectFoldersProvided = ManagedProjectFolders.layer.pipe(
  Layer.provide(layerProjectService),
);
const layerThreadLaunchProvided = ThreadLaunchService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerWorktreeSetupRunner,
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerCommandReceiptStoreProvided,
      layerEventSink,
      ProjectionStore.layer,
      IdAllocator.layer,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerSecretRequestsProvided = SecretRequests.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
const layerProviderContinuationWorkerProvided = ProviderContinuationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProviderContinuationRequests.layer,
      layerThreadManagementProvided,
      IdAllocator.layer,
    ),
  ),
);
const layerThreadTitleRegenerationProvided = ThreadTitleRegenerationService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      ProjectStore.layer,
      TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
    ),
  ),
);
const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerRunFinalizationServiceProvided,
      layerProviderSessionManagerProvided,
      layerProviderTurnControlServiceProvided,
      layerProviderTurnStartServiceProvided,
      layerRuntimeRequestServiceProvided,
      layerThreadTitleRegenerationProvided,
      layerThreadManagementProvided,
      ProjectionStore.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);
const makeWorkerLayer = <R>(
  executor: Layer.Layer<EffectWorker.OrchestrationEffectExecutorV2, never, R>,
) => EffectWorker.layer.pipe(Layer.provide(Layer.merge(layerStores, executor)));

const makeRecoveryLayer = <R>(
  worker: Layer.Layer<EffectWorker.OrchestrationEffectWorkerV2, never, R>,
) =>
  ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(worker, layerStores, layerEventSink, IdAllocator.layer, ProjectionStore.layer),
    ),
  );

const worker = makeWorkerLayer(layerEffectExecutorProvided);
const productionWorker = makeWorkerLayer(
  layerEffectExecutorProvided.pipe(Layer.provide(layerThreadLaunchProvided)),
);
const coreLayer = Layer.mergeAll(
  layerCommandOutputHubProvided,
  layerSubagentActivityHubProvided,
  layerOrchestratorProvided,
  layerThreadManagementProvided,
  layerProviderSessionManagerProvided,
  layerProviderAuthServiceProvided,
  layerProjectionMaintenanceProvided,
);

export const layer = Layer.mergeAll(coreLayer, worker, makeRecoveryLayer(worker));

export const layerProduction = Layer.mergeAll(
  WorktreeBranchSync.layer.pipe(
    Layer.provide(Layer.merge(layerThreadManagementProvided, ProjectionStore.layer)),
  ),
  coreLayer,
  layerRunExecutionServiceProvided,
  EffectOutbox.layer,
  productionWorker,
  makeRecoveryLayer(productionWorker),
  layerManagedProjectFoldersProvided,
  layerThreadLaunchProvided,
  layerSecretRequestsProvided,
  UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStore.layer,
        layerThreadManagementProvided,
        layerOrchestratorProvided,
      ),
    ),
  ),
  layerProviderContinuationWorkerProvided,
  EffectOutbox.layerPruneWorker.pipe(Layer.provide(EffectOutbox.layer)),
).pipe(
  Layer.provideMerge(layerCheckpointOperationsProvided),
  Layer.provideMerge(layerTurnCheckpointServiceProvided),
  Layer.provide(ResourceCleanupService.layer),
  Layer.provide(
    ThreadSettlementService.layerCleanup.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerWorktreeSetupRunner,
          ProjectionStore.layer,
          ProjectStore.layer,
          EffectOutbox.layer,
          layerSecretRequestsProvided,
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerProjectService),
  Layer.provideMerge(layerEventInfrastructure),
);

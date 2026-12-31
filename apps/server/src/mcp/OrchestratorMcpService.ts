import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  type NodeId,
  type OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateWaveInput,
  type OrchestratorMcpDelegateWaveResult,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpTaskResumeInput,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskStatusInput,
  type OrchestratorMcpTaskStatusResult,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadPage,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  type ThreadMetadataMcpUpdateInput,
  type ThreadMetadataMcpUpdateResult,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadWatchReactor from "../orchestration-v2/ThreadWatchReactor.ts";
import * as ThreadWatchStore from "../orchestration-v2/ThreadWatchStore.ts";
import { SubagentActivityHub } from "../orchestration-v2/SubagentActivityHub.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { makeAccess } from "./orchestrator/access.ts";
import { makeRequestSecret } from "./orchestrator/secretRequest.ts";
import { makeTargets } from "./orchestrator/targets.ts";
import { makeTaskResults } from "./orchestrator/taskResults.ts";
import { makeTaskStatus } from "./orchestrator/taskStatus.ts";
import { makeDelegation } from "./orchestrator/delegation.ts";
import { makeThreads } from "./orchestrator/threads.ts";

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateWave: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateWaveInput,
  ) => Effect.Effect<OrchestratorMcpDelegateWaveResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly resumeTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskResumeInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: {
    (
      scope: McpInvocationScope,
      input: {
        readonly taskId: NodeId;
        readonly taskIds?: never;
        readonly waveId?: never;
        readonly cursor?: never;
      },
    ): Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
    (
      scope: McpInvocationScope,
      input: OrchestratorMcpTaskStatusInput,
    ): Effect.Effect<OrchestratorMcpTaskStatusResult, OrchestratorMcpFailure>;
  };
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadPage, OrchestratorMcpFailure>;
  readonly updateThread: (
    scope: McpInvocationScope,
    input: ThreadMetadataMcpUpdateInput,
  ) => Effect.Effect<ThreadMetadataMcpUpdateResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("hobotnica/mcp/OrchestratorMcpService") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  // Optional: MCP-only harnesses run without an outbox, and then never shorten a wait.
  const outbox = Option.getOrUndefined(yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2));
  // Optional for the same harnesses, which then refuse to watch.
  const threadWatches = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadWatchStore.ThreadWatchStore),
  );
  const threadWatchReactor = Option.getOrUndefined(
    yield* Effect.serviceOption(ThreadWatchReactor.ThreadWatchReactor),
  );
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const activity = yield* SubagentActivityHub;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectFiles = yield* ProjectFileLoader.ProjectFileLoader;
  const access = makeAccess({ random, threadManagement, projects });
  const requestSecret = yield* makeRequestSecret({ random, threadManagement }, access);
  const targets = makeTargets(
    {
      threadManagement,
      providerRegistry,
      providerAdapters,
      projects,
      gitDriver,
      serverSettings,
      projectFiles,
    },
    access,
  );
  const taskResults = makeTaskResults(threadManagement, access);
  const taskStatus = makeTaskStatus({ threadManagement, activity }, access, taskResults);
  const delegation = makeDelegation(
    { outbox, threadManagement, threadLaunch, gitDriver, providerAdapters },
    access,
    targets,
    taskResults,
    taskStatus,
  );
  const threads = makeThreads(
    { threadManagement, threadWatches, threadWatchReactor },
    access,
    taskResults,
  );

  return OrchestratorMcpService.of({
    requestSecret,
    capabilities: targets.capabilities,
    delegateWave: delegation.delegateWave,
    delegateTask: delegation.delegateTask,
    resumeTask: delegation.resumeTask,
    taskStatus: taskStatus.taskStatus,
    cancelTask: taskStatus.cancelTask,
    listThreads: threads.listThreads,
    readThread: threads.readThread,
    updateThread: threads.updateThread,
    sendToThread: threads.sendToThread,
    waitForThread: threads.waitForThread,
    interruptThread: threads.interruptThread,
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | SubagentActivityHub
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
> = Layer.effect(OrchestratorMcpService, make).pipe(
  Layer.provide(ProjectFileLoader.layer),
  Layer.provide([NodeFileSystem.layer, NodePath.layer]),
);

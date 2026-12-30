import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { mockGit } from "../testUtils/mockGit.ts";
import * as ServerConfig from "../config.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ModelManifestTestkit from "../provider/ModelManifest.testkit.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@hobotnica/provider-core/server/driver";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimeLayerTestkit from "./runtimeLayer.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { layerNodePlatform, makeStubAdapter } from "../testUtils/layers.ts";

export const layerPlatformTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(NodeServices.layer)),
  Layer.mock(WorktreeSetupRunner.WorktreeSetupRunner)({
    runForThread: () => Effect.succeed({ status: "no-script" }),
    isActive: () => Effect.succeed(false),
  }),
  layerNodePlatform,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

export const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
});

export const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
export const alternateInstanceId = ProviderInstanceId.make("codex_alternate");

export const layerGitTest = Layer.merge(
  mockGit({
    pruneWorktrees: () => Effect.void,
    createWorktree: () => Effect.succeed({} as never),
  }),
  layerNoTaskFolders,
);
export const layerProjectServiceTest = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeedNone,
});

export const driver = ProviderDriverKind.make("codex");
export const orchestrationAdapter = makeStubAdapter("sessions are not used by lifecycle tests", {
  instanceId: modelSelection.instanceId,
});
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test:alternate",
  },
  displayName: "Codex alternate test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: alternateInstanceId,
  },
} satisfies ProviderInstance;
export const shadowInstanceId = ProviderInstanceId.make("codex_shadow");
export const shadowProviderInstance = {
  ...providerInstance,
  instanceId: shadowInstanceId,
  orchestrationAdapter: { ...orchestrationAdapter, instanceId: shadowInstanceId },
} satisfies ProviderInstance;
export const claudeInstanceId = ProviderInstanceId.make("claude_test");
export const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeProviderInstance = {
  ...providerInstance,
  instanceId: claudeInstanceId,
  driverKind: claudeDriver,
  continuationIdentity: { driverKind: claudeDriver, continuationKey: "claude:test" },
  displayName: "Claude test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: claudeInstanceId,
    driver: claudeDriver,
  },
} satisfies ProviderInstance;

export const antigravityInstanceId = ProviderInstanceId.make("antigravity_test");
const antigravityDriver = ProviderDriverKind.make("antigravity");
const antigravityProviderInstance = {
  ...providerInstance,
  instanceId: antigravityInstanceId,
  driverKind: antigravityDriver,
  continuationIdentity: { driverKind: antigravityDriver, continuationKey: "antigravity:test" },
  displayName: "Antigravity test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: antigravityInstanceId,
    driver: antigravityDriver,
    getCapabilities: () =>
      Effect.succeed({
        ...CodexProviderCapabilitiesV2,
        turns: { ...CodexProviderCapabilitiesV2.turns, supportsNativeGoals: true },
      }),
  },
} satisfies ProviderInstance;

export const acpInstanceId = ProviderInstanceId.make("acp_test");
const acpDriver = ProviderDriverKind.make("acp");
const acpProviderInstance = {
  ...providerInstance,
  instanceId: acpInstanceId,
  driverKind: acpDriver,
  continuationIdentity: { driverKind: acpDriver, continuationKey: "acp:test" },
  displayName: "ACP test",
  orchestrationAdapter: { ...orchestrationAdapter, instanceId: acpInstanceId, driver: acpDriver },
} satisfies ProviderInstance;

export const testProviderInstances = [
  providerInstance,
  alternateProviderInstance,
  claudeProviderInstance,
  antigravityProviderInstance,
  acpProviderInstance,
];
export const makeTestProviderInstanceRegistry = (instances: readonly ProviderInstance[]) =>
  Layer.merge(
    ModelManifestTestkit.layerTest,
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instances.find((instance) => instanceId === instance.instanceId)),
      listInstances: Effect.succeed(instances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );
export const layerTestProviderInstanceRegistry =
  makeTestProviderInstanceRegistry(testProviderInstances);

export const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

export const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
);

export const makeLayerTest = (
  settings = ServerSettings.layerTest({
    providerInstances: {
      [claudeInstanceId]: { driver: claudeDriver },
      [antigravityInstanceId]: { driver: antigravityDriver, enabled: true },
      [acpInstanceId]: { driver: acpDriver },
    },
  }),
  providers = layerTestProviderInstanceRegistry,
  sqliteLayer: typeof SqliteTestkit.layerMemory = SqliteTestkit.layerMemoryFreshMigrations,
) =>
  Layer.mergeAll(
    RuntimeLayerTestkit.layer,
    CommandReceiptStore.layer,
    layerProjectionReplayTest,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(sqliteLayer),
    Layer.provideMerge(layerServerConfig),
    Layer.provide(settings),
    Layer.provide(providers),
    Layer.provide(layerGitTest),
    Layer.provide(layerProjectServiceTest),
    Layer.provideMerge(layerPlatformTest),
  );

export const layerTest = makeLayerTest();

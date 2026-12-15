import { afterAll, assert } from "@effect/vitest";
import * as DocumentText from "../provider/DocumentText.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { ProviderInstance } from "@hobotnica/provider-core/server/driver";
import * as ModelManifestTestkit from "../provider/ModelManifest.testkit.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimeLayerTestkit from "./runtimeLayer.testkit.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import {
  commands,
  events as testEvents,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  threadFixture,
} from "./testkit/OrchestrationBuilders.ts";
import { makeDelegatedTaskLifecycleOracle } from "./testkit/delegatedTaskLifecycleOracle.ts";
import { makeStubAdapter } from "../testUtils/layers.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, ProviderRegistryMock.layer()),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

export const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

export const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = makeStubAdapter(
  "sessions are not used by delegated completion tests",
  { instanceId: modelSelection.instanceId },
);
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

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifestTestkit.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

export const layerSql = SqliteTestkit.layerMemory;
export const layerSqlFreshMigrations = SqliteTestkit.layerMemoryFreshMigrations;

export function layerOrchestratorOverSql(
  lifecycleOracle: ReturnType<typeof makeDelegatedTaskLifecycleOracle>,
) {
  // The runtime's EventSink closes over its own memoized ProjectionStore layer.
  const layerLifecycleOracle = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      Object.assign(store, lifecycleOracle.wrapProjectionStore(store, sink.waves));
    }),
  ).pipe(Layer.provide(Layer.merge(ProjectionStore.layer, RuntimeLayer.layerEventSink)));

  return Layer.mergeAll(
    RuntimeLayerTestkit.layer,
    RuntimeLayer.layerEventSink,
    ProjectionStore.layer,
    ThreadCommandExecutor.layer,
    EffectOutbox.layer,
  ).pipe(
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provide(DocumentText.layer.pipe(Layer.provide(NodeServices.layer))),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
        peek: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        request: () => Effect.void,
        readRepositoryIdentity: () => Effect.succeed(null),
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
        refreshRepositoryIdentity: () => Effect.void,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(layerLifecycleOracle),
    Layer.provide(layerVcsDriverRegistryTest),
    Layer.provide(layerServerConfig),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerTestProviderInstanceRegistry),
    Layer.provide(layerPlatformTest),
  );
}

export function makeDelegatedCompletionDeliveryTest(options?: {
  readonly freshMigrations?: boolean;
}) {
  const lifecycleOracle = makeDelegatedTaskLifecycleOracle();
  afterAll(() => {
    assert.isAbove(lifecycleOracle.observedEvents, 0);
    lifecycleOracle.assertLegal();
  });
  const baseLayer = layerOrchestratorOverSql(lifecycleOracle);
  const layerTest = baseLayer.pipe(
    Layer.provideMerge(options?.freshMigrations ? layerSqlFreshMigrations : layerSql),
  );
  const layerTestFreshMigrations = baseLayer.pipe(Layer.provideMerge(layerSqlFreshMigrations));
  return { lifecycleOracle, layerTest, layerTestFreshMigrations };
}

export const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly taskStatus?: "failed";
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly workspaceRoot?: string;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* projects.create({
      commandId: CommandId.make(`command:seed-project:${input.threadId}`),
      projectId: input.projectId,
      title: "Delegated completion delivery",
      workspaceRoot: input.workspaceRoot ?? `/workspace/${input.projectId}`,
    });

    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make(`command:seed-create:${input.threadId}`),
        threadId: input.threadId,
        projectId: input.projectId,
        title: "Delegated completion delivery",
        modelSelection,
      }),
    );

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        testEvents.providerThreadUpdated({
          id: `event:seed-provider-thread:${input.threadId}`,
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: providerThreadFixture({
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            createdAt: input.now,
          }),
        }),
        testEvents.runUpdated({
          id: `event:seed-run:${input.threadId}`,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: runFixture({
            id: input.runId,
            threadId: input.threadId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: input.parentRunStatus === "completed" ? input.now : null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          }),
        }),
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) =>
          testEvents.subagentUpdated({
            id: `event:seed-task:${input.threadId}:${task.id}`,
            runId: input.runId,
            nodeId: task.id,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: input.now,
            payload: subagentFixture({
              id: task.id,
              threadId: input.threadId,
              runId: input.runId,
              parentNodeId: input.rootNodeId,
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver,
              providerInstanceId: modelSelection.instanceId,
              prompt: "Inspect the delivered ownership edge.",
              completionWake: input.completionWake ?? "settled_only",
              completionDelivery: {
                state: task.deliveryState,
                observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
              },
              status: task.id === input.taskId ? (input.taskStatus ?? "completed") : "completed",
              result: "child finished",
              startedAt: input.now,
              completedAt: input.now,
              updatedAt: input.now,
            }),
          }),
        ),
      ],
    });
  });

export const reconcileCommandId = (name: string) =>
  CommandId.make(`command:runtime-reconcile:${name}`);

export const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

export const setupWithWorkspace = Effect.fnUntraced(function* (workspaceRoot?: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const groups = yield* projection.wakeGroups;
  const timeouts = yield* projection.taskTimeouts;
  const parentThreadId = ThreadId.make("thread:group-parent");
  const parentRunId = RunId.make("run:group-parent");
  const parentNodeId = NodeId.make("node:group-parent");
  yield* seedParentWithTerminalTask({
    threadId: parentThreadId,
    projectId: ProjectId.make("project:group-parent"),
    runId: parentRunId,
    rootNodeId: parentNodeId,
    taskId: NodeId.make("node:group-seed"),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    deliveryState: "delivered",
    now: yield* DateTime.now,
  });
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      testEvents.nodeUpdated({
        id: "event:group-parent:node",
        runId: parentRunId,
        occurredAt: now,
        payload: {
          id: parentNodeId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId: null,
          rootNodeId: parentNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: true,
          providerTurnId: null,
          providerThreadId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      }),
    ],
  });
  const request = (name: string, wakeGroup = "Batch", executionTimeoutMs?: number) => ({
    type: "delegated_task.request" as const,
    commandId: CommandId.make(`command:group:${name}`),
    parentThreadId,
    parentRunId,
    parentNodeId,
    task: name,
    createdBy: "agent" as const,
    creationSource: "mcp" as const,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    wakeGroup,
    ...(executionTimeoutMs === undefined ? {} : { executionTimeoutMs }),
  });
  const delegate = (
    command: Extract<
      Parameters<typeof orchestrator.dispatch>[0],
      { type: "delegated_task.request" }
    >,
  ) =>
    orchestrator
      .dispatch(command)
      .pipe(
        Effect.map(
          ({ storedEvents }) =>
            storedEvents.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload] : [],
            )[0]!,
        ),
      );
  const setChildRun = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    status: "running" | "completed" | "interrupted" | "failed" | "rolled_back",
    selectedRunId?: RunId,
  ) {
    const { runs, attempts } = yield* orchestrator.getThreadRecords(childThreadId, [
      "runs",
      "attempts",
    ]);
    const run =
      selectedRunId === undefined ? runs[0]! : runs.find((row) => row.id === selectedRunId)!;
    const attempt = attempts.find((row) => row.id === run.activeAttemptId)!;
    const now = yield* DateTime.now;
    const events: Array<OrchestrationV2DomainEvent> = [
      {
        ...runEvent({
          threadId: childThreadId,
          runId: run.id,
          ordinal: run.ordinal,
          status,
          now,
        }),
        payload: {
          ...run,
          status,
          startedAt: now,
          completedAt: status === "running" ? null : now,
        },
      },
      {
        type: "run-attempt.updated" as const,
        id: EventId.make(`event:${attempt.id}:${status}`),
        threadId: childThreadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...attempt,
          status: status === "rolled_back" ? "cancelled" : status,
          startedAt: now,
          completedAt: status === "running" ? null : now,
        },
      },
    ];
    if (status === "running")
      events.push(
        ProviderTurnStartServiceTestkit.rootTurnRunning(childThreadId, attempt, run.ordinal, now),
      );
    yield* sink.write({ commandId: reconcileCommandId(`${run.id}:${status}`), events });
    return run.id;
  });
  const settle = Effect.fnUntraced(function* (childThreadId: ThreadId, sourceRunId: RunId) {
    yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId });
  });
  const group = groups.get(parentThreadId, parentRunId, "Batch");
  return {
    orchestrator,
    sink,
    projection,
    timeouts,
    groups,
    parentThreadId,
    parentRunId,
    parentNodeId,
    request,
    delegate,
    setChildRun,
    settle,
    group,
  };
});

export const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        testEvents.threadCreated({
          id: `event:${input.name}:thread`,
          occurredAt: input.now,
          payload: threadFixture({
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            modelSelection,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
          }),
        }),
        testEvents.subagentUpdated({
          id: `event:${input.name}:task`,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: subagentFixture({
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            childThreadId,
            prompt: `Run ${input.name}.`,
            completionWake: input.completionWake,
            status: "running",
            startedAt: input.now,
            updatedAt: input.now,
          }),
        }),
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

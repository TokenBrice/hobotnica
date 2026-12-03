import * as DocumentText from "../provider/DocumentText.ts";
import * as Exit from "effect/Exit";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it, vi } from "@effect/vitest";
import {
  ChatAttachmentId,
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
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { ProviderInstance } from "@hobotnica/provider-core/server/driver";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as WakeGroups from "./WakeGroups.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { continueRestartedRun, restartStopRequested } from "./RestartContinuation.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { PROVIDER_STOP_REASON_SIGNAL } from "@hobotnica/provider-core/server/subagentProjection";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import {
  commands,
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import { makeDelegatedTaskLifecycleOracle } from "./testkit/delegatedTaskLifecycleOracle.ts";

const lifecycleOracle = makeDelegatedTaskLifecycleOracle();
afterAll(lifecycleOracle.assertLegal);

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, ProviderRegistryMock.layer()),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by delegated completion tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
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
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

// The runtime's EventSink closes over its own memoized ProjectionStore layer.
const layerLifecycleOracle = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    Object.assign(store, lifecycleOracle.wrapProjectionStore(store));
  }),
).pipe(Layer.provide(ProjectionStore.layer));

const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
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
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerVcsDriverRegistryTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

// ProviderContinuationService consumes the orchestrator's continuation queue, as in production.
const layerContinuationWorkerTest = ProviderContinuationService.layer.pipe(
  Layer.provide(Layer.merge(ProviderContinuationRequests.layer, IdAllocator.layer)),
  Layer.provideMerge(layerTest),
);

const seedParentWithTerminalTask = (input: {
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

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect(
    "interrupting a completion wake disposes both cohorts without reviving them on late results",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("stop-wake-parent");
        const originRunId = RunId.make("stop-wake-origin");
        const incomingTaskId = NodeId.make("stop-wake-incoming");
        const beforeSeed = lifecycleOracle.observedEvents;
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make("stop-wake-project"),
          runId: originRunId,
          rootNodeId: NodeId.make("stop-wake-origin-root"),
          taskId: incomingTaskId,
          deliveryState: "claimed",
          deliveryTaskIds: [incomingTaskId],
          completionWake: "always",
          now,
        });
        assert.isAbove(lifecycleOracle.observedEvents, beforeSeed);
        const origin = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* sink.write({
          events: [
            {
              ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
              payload: { ...origin, status: "completed", completedAt: now },
            },
          ],
        });
        const delivery = origin.delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make("stop-wake-start"),
            threadId,
            messageId: delivery.messageId,
            text: "Delegated task completed",
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              parentRunId: originRunId,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
          }),
        );
        yield* orchestrator.resumeQueuedRuns;
        const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === delivery.messageId,
        )!;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("stop-wake-delegate"),
          parentThreadId: threadId,
          parentRunId: wake.id,
          parentNodeId: wake.rootNodeId!,
          task: "Do the next round",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
        });
        const delegated = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.runId === wake.id,
        )!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop-wake-interrupt"),
          threadId,
          runId: wake.id,
        });
        const stopped = yield* orchestrator.getThreadProjection(threadId);
        for (const runId of [originRunId, wake.id]) {
          const run = stopped.runs.find((row) => row.id === runId)!;
          assert.equal(run.delegatedCompletion?.disposition, "stopped");
          assert.isNull(run.delegatedCompletion?.delivery);
        }
        assert.equal(stopped.runs.find((run) => run.id === wake.id)?.status, "interrupted");
        for (const taskId of [incomingTaskId, delegated.id]) {
          assert.equal(
            stopped.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
            "disposed",
          );
        }
        assert.equal(
          stopped.subagents.find((task) => task.id === incomingTaskId)?.result,
          "child finished",
        );

        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("stop-wake-newer-work"),
            threadId,
            messageId: MessageId.make("stop-wake-newer-work"),
            text: "Start unrelated work",
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        yield* orchestrator.resumeQueuedRuns;
        const newer = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(newer.runs.at(-1)?.status, "starting");

        const childThreadId = delegated.childThreadId!;
        const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const afterSequence = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              ...runEvent({
                threadId: childThreadId,
                runId: childRun.id,
                ordinal: childRun.ordinal,
                status: "completed",
                now,
              }),
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
        yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === delegated.id &&
              stored.event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        const finished = yield* orchestrator.getThreadProjection(threadId);
        const lateTask = finished.subagents.find((task) => task.id === delegated.id)!;
        assert.equal(lateTask.status, "completed");
        assert.isNotNull(lateTask.result);
        assert.equal(lateTask.completionDelivery?.state, "disposed");
        assert.deepEqual(finished.runs, newer.runs);
        assert.deepEqual(finished.messages, newer.messages);
      }),
  );

  it.effect("acceptance batches pending siblings without acknowledging their results", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-batch");
      const runId = RunId.make("mailbox-parent");
      const taskId = NodeId.make("mailbox-first");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-project"),
        rootNodeId: NodeId.make("mailbox-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const pendingIds = [NodeId.make("mailbox-second"), NodeId.make("mailbox-third")];
      yield* sink.write({
        events: [
          testEvents.messageUpdated({
            id: "mailbox-message",
            runId,
            occurredAt: now,
            payload: messageFixture({
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
              text: "Background task finished",
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            }),
          }),
          ...pendingIds.map((id) =>
            testEvents.subagentUpdated({
              id: `event:${id}`,
              threadId,
              runId,
              nodeId: id,
              occurredAt: now,
              payload: {
                ...task,
                id,
                completionDelivery: { state: "pending" as const, observedByRunId: null },
              },
            }),
          ),
        ],
      });
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("accept-first"),
        threadId,
        messageId,
      });
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        accepted.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
        "delivered",
      );
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, pendingIds);
      assert.equal(cohort?.delivery?.generation, 2);
      for (const id of pendingIds) {
        assert.deepEqual(accepted.subagents.find((row) => row.id === id)?.completionDelivery, {
          state: "claimed",
          observedByRunId: null,
        });
      }
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("repeat-old-acceptance"),
        threadId,
        messageId,
      });
      const duplicate = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(duplicate.runs.find((row) => row.id === runId)?.delegatedCompletion, cohort);
    }),
  );

  it.effect("acceptance batches a settled_only sibling once its spawning run ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-mixed");
      const runId = RunId.make("mailbox-mixed-parent");
      const taskId = NodeId.make("mailbox-mixed-always");
      const siblingId = NodeId.make("mailbox-mixed-settled-only");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-mixed-project"),
        rootNodeId: NodeId.make("mailbox-mixed-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const spawningRun = projection.runs.find((row) => row.id === runId)!;
      yield* sink.write({
        events: [
          {
            ...runEvent({ threadId, runId, ordinal: 1, status: "cancelled", now }),
            payload: { ...spawningRun, status: "cancelled" as const, completedAt: now },
          },
          runEvent({
            threadId,
            runId: RunId.make("mailbox-mixed-continuation"),
            ordinal: 2,
            status: "running",
            now,
          }),
          testEvents.messageUpdated({
            id: "mailbox-mixed-message",
            runId,
            occurredAt: now,
            payload: messageFixture({
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
              text: "Background task finished",
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            }),
          }),
          testEvents.subagentUpdated({
            id: `event:${siblingId}`,
            threadId,
            runId,
            nodeId: siblingId,
            occurredAt: now,
            payload: {
              ...task,
              id: siblingId,
              completionWake: "settled_only" as const,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            },
          }),
        ],
      });
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("accept-mixed"),
        threadId,
        messageId,
      });
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, [siblingId]);
      assert.equal(
        accepted.subagents.find((row) => row.id === siblingId)?.completionDelivery?.state,
        "claimed",
      );
    }),
  );

  it.effect("builds completion text and metadata from the same live cohort", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delegated-delivery-live-cohort");
      const projectId = ProjectId.make("project:delegated-delivery-live-cohort");
      const runId = RunId.make("run:delegated-delivery-live-cohort");
      const rootNodeId = NodeId.make("node:delegated-delivery-live-cohort-root");
      const firstTaskId = NodeId.make("node:delegated-delivery-live-cohort-first");
      const secondTaskId = NodeId.make("node:delegated-delivery-live-cohort-second");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);

      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: firstTaskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        now,
      });

      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:delegated-delivery-live-cohort"),
          threadId,
          messageId,
          text: `Delegated task ${firstTaskId} reached a terminal state.`,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: runId,
            generation: 1,
            taskIds: [firstTaskId],
          },
        }),
      );

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const message = projection.messages.find((candidate) => candidate.id === messageId);
      assert.deepEqual(message?.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
      assert.include(message?.text ?? "", String(firstTaskId));
      assert.include(message?.text ?? "", String(secondTaskId));
      assert.notInclude(message?.text ?? "", "Use task_status with taskId for full results.");
      assert.include(message?.text ?? "", "child finished");
    }),
  );

  it.effect("counts already delivered siblings in the completion notice", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delegated-delivery-notice-count");
      const runId = RunId.make("run:delegated-delivery-notice-count");
      const firstTaskId = NodeId.make("node:delegated-delivery-notice-count-first");
      const secondTaskId = NodeId.make("node:delegated-delivery-notice-count-second");

      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make("project:delegated-delivery-notice-count"),
        runId,
        rootNodeId: NodeId.make("node:delegated-delivery-notice-count-root"),
        taskId: firstTaskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        parentRunStatus: "completed",
        siblingTasks: [
          { id: secondTaskId, deliveryState: "claimed" },
          {
            id: NodeId.make("node:delegated-delivery-notice-count-earlier"),
            deliveryState: "delivered",
          },
        ],
        now,
      });

      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:delegated-delivery-notice-count"),
          threadId,
          messageId: MessageId.make(`message:delegated-delivery:${threadId}`),
          text: "Delegated tasks reached a terminal state.",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [firstTaskId] },
        }),
      );

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const notice = projection.turnItems.find((item) => item.type === "notification");
      assert.match(
        notice?.type === "notification" ? notice.summary : "",
        /^2 of 3 delegated tasks finished:/,
      );
    }),
  );

  it.effect.each([
    { name: "no result is waiting", delivery: "none", compacts: true },
    { name: "a result is waiting to be sent", delivery: "pending", compacts: false },
    { name: "a result was just sent", delivery: "sent", compacts: false },
  ] as const)("compacts before the cache expires only when $name", ({ delivery, compacts }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:idle-compaction-delivery-${delivery}`);
      const runId = RunId.make(`run:idle-compaction-delivery-${delivery}`);
      const taskId = NodeId.make(`node:idle-compaction-delivery-${delivery}-task`);

      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make(`project:idle-compaction-delivery-${delivery}`),
        runId,
        rootNodeId: NodeId.make(`node:idle-compaction-delivery-${delivery}-root`),
        taskId,
        deliveryState: delivery === "none" ? "delivered" : "claimed",
        completionWake: "always",
        parentRunStatus: "completed",
        ...(delivery === "none" ? {} : { deliveryTaskIds: [taskId] }),
        now,
      });
      if (delivery === "sent") {
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`command:idle-compaction-delivery-${delivery}`),
            threadId,
            messageId: MessageId.make(`message:delegated-delivery:${threadId}`),
            text: `Delegated task ${taskId} reached a terminal state.`,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
          }),
        );
      }

      const compactionId = MessageId.make(`idle-compact:${threadId}:${runId}`);
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
          threadId,
          messageId: compactionId,
          text: "/compact",
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
        }),
      );

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.messages.some((message) => message.id === compactionId),
        compacts,
      );
    }),
  );

  it.effect.each([
    {
      name: "oversized UTF-8 result",
      first: "界".repeat(6_000),
      second: "small result",
      inlineFirst: false,
      inlineSecond: true,
    },
    {
      name: "combined results",
      first: "a".repeat(10_000),
      second: "b".repeat(10_000),
      inlineFirst: true,
      inlineSecond: false,
    },
  ])("uses task_status for $name beyond the inline budget", (testCase) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:inline-budget:${testCase.name}`);
      const runId = RunId.make(`run:inline-budget:${testCase.name}`);
      const firstTaskId = NodeId.make(`node:inline-first:${testCase.name}`);
      const secondTaskId = NodeId.make(`node:inline-second:${testCase.name}`);
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make(`project:inline-budget:${testCase.name}`),
        runId,
        rootNodeId: NodeId.make(`node:inline-budget:${testCase.name}`),
        taskId: firstTaskId,
        deliveryState: "claimed",
        taskStatus: "failed",
        completionWake: "always",
        deliveryTaskIds: [firstTaskId, secondTaskId],
        now,
      });
      const parent = yield* orchestrator.getThreadProjection(threadId);
      const task = parent.subagents[0]!;
      yield* sink.write({
        events: [
          { id: firstTaskId, result: testCase.first, status: "failed" as const },
          { id: secondTaskId, result: testCase.second, status: "cancelled" as const },
        ].map(({ id, result, status }) =>
          testEvents.subagentUpdated({
            id: `event:inline-budget:${id}`,
            threadId,
            runId,
            nodeId: id,
            occurredAt: now,
            payload: {
              ...task,
              id,
              result,
              status,
              title: "Inspect regression",
              structuredResult: {
                status: "accepted",
                sourceRunId: RunId.make(`run:${id}`),
                value: result,
              },
              childThreadId: ThreadId.make(`thread:inline-budget-child:${id}`),
            },
          }),
        ),
      });
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:inline-budget:${testCase.name}`),
          threadId,
          messageId,
          text: "Delegated tasks completed.",
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: runId,
            generation: 1,
            taskIds: [firstTaskId, secondTaskId],
          },
        }),
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const message = projection.messages.find((candidate) => candidate.id === messageId)!;
      const details = message.text
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line));
      for (const [index, [taskId, value, inline]] of (
        [
          [firstTaskId, testCase.first, testCase.inlineFirst],
          [secondTaskId, testCase.second, testCase.inlineSecond],
        ] as const
      ).entries()) {
        const sourceRunId = `run:${taskId}`;
        assert.equal(details[index]?.taskId, taskId);
        assert.include(details[index]?.link, `thread:inline-budget-child:${taskId}`);
        assert.deepEqual(
          details[index]?.structuredResult,
          inline
            ? { status: "accepted", sourceRunId, value }
            : { status: "accepted", sourceRunId, valueOmitted: true },
        );
        assert.equal(details[index]?.summary, value.slice(0, 1500));
      }
      assert.isAtMost(Buffer.byteLength(message.text), 16_000);
      const deferredTaskId = testCase.inlineFirst ? secondTaskId : firstTaskId;
      assert.deepEqual(message.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
      assert.equal(
        projection.subagents.find((candidate) => candidate.id === deferredTaskId)?.result,
        testCase.inlineFirst ? testCase.second : testCase.first,
      );
    }),
  );

  it.effect("does not re-offer when wake-policy upgrades after delivered ownership settled", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delegated-delivery-a1");
      const projectId = ProjectId.make("project:delegated-delivery-a1");
      const runId = RunId.make("run:delegated-delivery-a1");
      const rootNodeId = NodeId.make("node:delegated-delivery-a1-root");
      const taskId = NodeId.make("node:delegated-delivery-a1-task");

      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId,
        deliveryState: "delivered",
        completionWake: "settled_only",
        now,
      });

      const upgrade = yield* orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make("command:delegated-delivery-a1:wake-policy"),
        parentThreadId: threadId,
        taskId,
        completionWake: "always",
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents.find((candidate) => candidate.id === taskId);
      const parentRun = projection.runs.find((candidate) => candidate.id === runId);

      assert.equal(task?.completionWake, "always");
      assert.deepEqual(task?.completionDelivery, {
        state: "delivered",
        observedByRunId: null,
      });
      assert.deepEqual(parentRun?.delegatedCompletion, {
        disposition: "open",
        nextGeneration: 2,
        delivery: null,
      });
      assert.isFalse(
        upgrade.storedEvents.some(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.completionDelivery?.state === "claimed",
        ),
      );
      assert.isFalse(
        upgrade.storedEvents.some(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.payload.id === runId &&
            stored.event.payload.delegatedCompletion?.delivery !== null &&
            stored.event.payload.delegatedCompletion?.delivery !== undefined,
        ),
      );
    }),
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as successful no-ops",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:delegated-delivery-a2");
        const projectId = ProjectId.make("project:delegated-delivery-a2");
        const runId = RunId.make("run:delegated-delivery-a2");
        const rootNodeId = NodeId.make("node:delegated-delivery-a2-root");
        const taskId = NodeId.make("node:delegated-delivery-a2-task");

        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId,
          deliveryState: "delivered",
          completionWake: "always",
          now,
        });

        const firstAck = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-task-status"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });
        const secondAck = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-thread-read"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });

        const firstAckTask = firstAck.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondAckTask = secondAck.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        assert.isDefined(firstAckTask);
        assert.isDefined(secondAckTask);
        if (
          firstAckTask?.event.type !== "subagent.updated" ||
          secondAckTask?.event.type !== "subagent.updated"
        ) {
          return yield* Effect.die(new Error("Acknowledge events missing."));
        }
        assert.equal(firstAckTask.event.payload.completionDelivery?.state, "acknowledged");
        assert.equal(secondAckTask.event.payload.completionDelivery?.state, "acknowledged");
        assert.deepEqual(
          secondAckTask.event.payload.completionDelivery,
          firstAckTask.event.payload.completionDelivery,
        );
        assert.deepEqual(
          secondAckTask.event.payload.updatedAt,
          firstAckTask.event.payload.updatedAt,
        );
        assert.equal(secondAck.storedEvents.length, 1);

        const afterAck = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterAck.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
          {
            state: "acknowledged",
            observedByRunId: runId,
          },
        );

        const firstDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:delegated-delivery-a2:dispose-task-status"),
          parentThreadId: threadId,
          taskId,
        });
        const secondDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:delegated-delivery-a2:dispose-thread-read"),
          parentThreadId: threadId,
          taskId,
        });

        const firstDisposeTask = firstDispose.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondDisposeTask = secondDispose.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        assert.isDefined(firstDisposeTask);
        assert.isDefined(secondDisposeTask);
        if (
          firstDisposeTask?.event.type !== "subagent.updated" ||
          secondDisposeTask?.event.type !== "subagent.updated"
        ) {
          return yield* Effect.die(new Error("Dispose events missing."));
        }
        assert.equal(firstDisposeTask.event.payload.completionDelivery?.state, "disposed");
        assert.equal(secondDisposeTask.event.payload.completionDelivery?.state, "disposed");
        assert.deepEqual(
          secondDisposeTask.event.payload.completionDelivery,
          firstDisposeTask.event.payload.completionDelivery,
        );
        assert.equal(secondDispose.storedEvents.length, 1);

        const afterDispose = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterDispose.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
          {
            state: "disposed",
            observedByRunId: null,
          },
        );

        const acknowledgeAfterDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-after-dispose"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });
        const acknowledgedTask = acknowledgeAfterDispose.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        if (acknowledgedTask?.event.type !== "subagent.updated") {
          return yield* Effect.die(new Error("Acknowledge-after-dispose event missing."));
        }
        assert.deepEqual(acknowledgedTask.event.payload.completionDelivery, {
          state: "disposed",
          observedByRunId: null,
        });
        assert.equal(acknowledgeAfterDispose.storedEvents.length, 1);

        const afterStaleAcknowledge = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterStaleAcknowledge.subagents.find((candidate) => candidate.id === taskId)
            ?.completionDelivery,
          {
            state: "disposed",
            observedByRunId: null,
          },
        );
      }),
  );

  it.effect("acknowledging a queued wake's results rewrites it, then cancels it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("queued-wake-ack-parent");
      const runId = RunId.make("queued-wake-ack-origin");
      const taskId = NodeId.make("queued-wake-ack-first");
      const siblingId = NodeId.make("queued-wake-ack-sibling");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make("queued-wake-ack-project"),
        runId,
        rootNodeId: NodeId.make("queued-wake-ack-root"),
        taskId,
        deliveryState: "claimed",
        deliveryTaskIds: [taskId, siblingId],
        siblingTasks: [{ id: siblingId, deliveryState: "claimed" }],
        completionWake: "always",
        now,
      });
      const delivery = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!
        .delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("queued-wake-ack-wake"),
          threadId,
          messageId: delivery.messageId,
          text: "Delegated tasks completed",
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId: runId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
        }),
      );
      const acknowledge = (id: NodeId) =>
        orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`queued-wake-ack:${id}`),
          parentThreadId: threadId,
          taskId: id,
          observedByRunId: runId,
        });

      yield* acknowledge(taskId);
      const rewritten = yield* orchestrator.getThreadProjection(threadId);
      const wake = rewritten.runs.find((run) => run.userMessageId === delivery.messageId)!;
      assert.equal(wake.status, "queued");
      const message = rewritten.messages.find((row) => row.id === delivery.messageId);
      assert.deepEqual(message?.delegatedCompletion?.taskIds, [siblingId]);
      assert.include(message?.text, `"taskId":"${siblingId}"`);
      assert.include(message?.text, `"summary":"child finished"`);

      yield* acknowledge(siblingId);
      const cancelled = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(cancelled.runs.find((run) => run.id === wake.id)?.status, "cancelled");
      assert.equal(
        cancelled.nodes.find((node) => node.id === wake.rootNodeId)?.status,
        "cancelled",
      );
      assert.isNull(cancelled.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery);
    }),
  );

  it.effect.each([
    { command: "acknowledge", before: "running", after: "failed" },
    { command: "acknowledge", before: "waiting", after: "completed" },
    { command: "accept", before: "waiting", after: "completed" },
    { command: "wake-policy", before: "running", after: "completed" },
  ] as const)(
    "keeps a $after run that settled between $command's read and commit",
    ({ command, before, after }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const race = `${command}-settle-race-${after}`;
        const threadId = ThreadId.make(`thread:${race}`);
        const runId = RunId.make(`run:${race}`);
        const taskId = NodeId.make(`node:${race}-task`);
        const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
        const commandType = {
          acknowledge: "delegated_task.completion-delivery.acknowledge",
          accept: "notification.delivery.accept",
          "wake-policy": "delegated_task.wake-policy",
        }[command];
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make(`project:${race}`),
          runId,
          rootNodeId: NodeId.make(`node:${race}-root`),
          taskId,
          ...(command === "wake-policy"
            ? { deliveryState: "pending" }
            : { deliveryState: "claimed", deliveryTaskIds: [taskId] }),
          now,
        });
        const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: `event:${race}-before`,
              threadId,
              runId,
              occurredAt: now,
              payload: { ...parent, status: before },
            }),
            testEvents.messageUpdated({
              id: `event:${race}-message`,
              runId,
              occurredAt: now,
              payload: messageFixture({
                id: messageId,
                threadId,
                runId,
                nodeId: parent.rootNodeId,
                text: "Background task finished",
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
              }),
            }),
          ],
        });
        const { delegatedCompletion: _cohort, ...settledRun } = parent;
        const commit = sink.commitCommand;
        let settled = false;
        let planned: OrchestrationV2Run["delegatedCompletion"];
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            vi.spyOn(sink, "commitCommand").mockImplementation((input) =>
              Effect.gen(function* () {
                if (!settled && input.commandType === commandType) {
                  settled = true;
                  const plannedRun = input.events.find((event) => event.type === "run.updated");
                  planned =
                    plannedRun?.type === "run.updated"
                      ? plannedRun.payload.delegatedCompletion
                      : undefined;
                  // The provider turn ends after the command read the run.
                  yield* commit({
                    commandId: CommandId.make(`command:${race}`),
                    threadId,
                    commandType: "provider.event",
                    acceptedAt: now,
                    effects: [],
                    events: [
                      testEvents.runUpdated({
                        id: `event:${race}-settled`,
                        threadId,
                        runId,
                        occurredAt: now,
                        payload: {
                          ...settledRun,
                          status: after,
                          completedAt: now,
                        },
                      }),
                    ],
                  });
                }
                return yield* commit(input);
              }),
            ),
          ),
          () =>
            orchestrator.dispatch(
              command === "accept"
                ? {
                    type: "notification.delivery.accept",
                    commandId: CommandId.make(`command:${race}:accept`),
                    threadId,
                    messageId,
                  }
                : command === "wake-policy"
                  ? {
                      type: "delegated_task.wake-policy",
                      commandId: CommandId.make(`command:${race}:wake-policy`),
                      parentThreadId: threadId,
                      taskId,
                      completionWake: "always",
                    }
                  : {
                      type: "delegated_task.completion-delivery.acknowledge",
                      commandId: CommandId.make(`command:${race}:task-status`),
                      parentThreadId: threadId,
                      taskId,
                      observedByRunId: runId,
                    },
            ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        assert.isTrue(settled);
        const finished = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          finished.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
          { acknowledge: "acknowledged", accept: "delivered", "wake-policy": "claimed" }[command],
        );
        const run = finished.runs.find((candidate) => candidate.id === runId)!;
        assert.deepEqual(
          {
            status: run.status,
            completedAt: run.completedAt,
            delegatedCompletion: run.delegatedCompletion,
          },
          {
            status: after,
            completedAt: now,
            delegatedCompletion: planned,
          },
        );
      }),
  );
});

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const parentProviderThreadId = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${String(threadId).replace("thread:", "")}`);

const runEvent = (input: {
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

const seedRestartCancelledChild = (input: {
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

// Parent spawned two always-wake tasks: the incoming one's completion wake is queued behind a busy
// run while the sibling's child run is still going.
const queueCompletionWakeBesideRunningSibling = (key: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`${key}-parent`);
    const originRunId = RunId.make(`${key}-origin`);
    const originRootId = NodeId.make(`${key}-origin-root`);
    const incomingTaskId = NodeId.make(`${key}-incoming`);
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make(`${key}-project`),
      runId: originRunId,
      rootNodeId: originRootId,
      taskId: incomingTaskId,
      deliveryState: "claimed",
      deliveryTaskIds: [incomingTaskId],
      completionWake: "always",
      now,
    });
    yield* sink.write({
      events: [
        testEvents.nodeUpdated({
          id: `event:${key}-origin-root`,
          runId: originRunId,
          nodeId: originRootId,
          occurredAt: now,
          payload: {
            id: originRootId,
            threadId,
            runId: originRunId,
            parentNodeId: null,
            rootNodeId: originRootId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        }),
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`${key}-sibling`),
      parentThreadId: threadId,
      parentRunId: originRunId,
      parentNodeId: originRootId,
      task: "Keep working",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const seeded = yield* orchestrator.getThreadProjection(threadId);
    const origin = seeded.runs.find((run) => run.id === originRunId)!;
    const sibling = seeded.subagents.find((task) => task.id !== incomingTaskId)!;
    // The coordinator finished its spawning turn but is busy with another run, so the wake queues.
    yield* sink.write({
      events: [
        {
          ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
          payload: { ...origin, status: "completed", completedAt: now },
        },
        runEvent({
          threadId,
          runId: RunId.make(`${key}-busy`),
          ordinal: 2,
          status: "running",
          now,
        }),
      ],
    });
    const delivery = origin.delegatedCompletion!.delivery!;
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make(`${key}-wake`),
        threadId,
        messageId: delivery.messageId,
        text: "Delegated task completed",
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: {
          parentRunId: originRunId,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
      }),
    );
    const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === delivery.messageId,
    )!;
    assert.equal(wake.status, "queued");
    const completeSibling = Effect.gen(function* () {
      const childRun = (yield* orchestrator.getThreadProjection(sibling.childThreadId!)).runs[0]!;
      const afterSequence = yield* sink.latestSequence();
      yield* sink.write({
        events: [
          {
            ...runEvent({
              threadId: sibling.childThreadId!,
              runId: childRun.id,
              ordinal: childRun.ordinal,
              status: "completed",
              now,
            }),
            payload: { ...childRun, status: "completed", completedAt: now },
          },
        ],
      });
      return afterSequence;
    });
    return {
      orchestrator,
      sink,
      now,
      threadId,
      originRunId,
      incomingTaskId,
      sibling,
      delivery,
      wake,
      completeSibling,
    };
  });

it.layer(layerContinuationWorkerTest)("interrupted completion wakes", (it) => {
  it.effect.each([
    { name: "an interrupt keeps", holdQueue: false, siblingFinishesFirst: false },
    { name: "Stop disposes", holdQueue: true, siblingFinishesFirst: false },
    { name: "an interrupt reserves", holdQueue: false, siblingFinishesFirst: true },
  ])("$name a completion wake's other siblings", ({ holdQueue, siblingFinishesFirst }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const key = holdQueue
        ? "sibling-stop"
        : siblingFinishesFirst
          ? "sibling-finished-interrupt"
          : "sibling-interrupt";
      const threadId = ThreadId.make(`${key}-parent`);
      const originRunId = RunId.make(`${key}-origin`);
      const incomingTaskId = NodeId.make(`${key}-incoming`);
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make(`${key}-project`),
        runId: originRunId,
        rootNodeId: NodeId.make(`${key}-origin-root`),
        taskId: incomingTaskId,
        deliveryState: "claimed",
        deliveryTaskIds: [incomingTaskId],
        completionWake: "always",
        now,
      });
      const originRootId = NodeId.make(`${key}-origin-root`);
      yield* sink.write({
        events: [
          testEvents.nodeUpdated({
            id: `event:${key}-origin-root`,
            runId: originRunId,
            nodeId: originRootId,
            occurredAt: now,
            payload: {
              id: originRootId,
              threadId,
              runId: originRunId,
              parentNodeId: null,
              rootNodeId: originRootId,
              kind: "root_turn",
              status: "running",
              countsForRun: true,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          }),
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`${key}-sibling`),
        parentThreadId: threadId,
        parentRunId: originRunId,
        parentNodeId: originRootId,
        task: "Keep working",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const seeded = yield* orchestrator.getThreadProjection(threadId);
      const origin = seeded.runs.find((run) => run.id === originRunId)!;
      const sibling = seeded.subagents.find((task) => task.id !== incomingTaskId)!;
      yield* sink.write({
        events: [
          {
            ...runEvent({ threadId, runId: originRunId, ordinal: 1, status: "completed", now }),
            payload: { ...origin, status: "completed", completedAt: now },
          },
        ],
      });
      const delivery = origin.delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`${key}-wake`),
          threadId,
          messageId: delivery.messageId,
          text: "Delegated task completed",
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId: originRunId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
        }),
      );
      yield* orchestrator.resumeQueuedRuns;
      const wake = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === delivery.messageId,
      )!;
      const childRun = (yield* orchestrator.getThreadProjection(sibling.childThreadId!)).runs[0]!;
      const completeSibling = Effect.gen(function* () {
        const afterSequence = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              ...runEvent({
                threadId: sibling.childThreadId!,
                runId: childRun.id,
                ordinal: childRun.ordinal,
                status: "completed",
                now,
              }),
              payload: { ...childRun, status: "completed", completedAt: now },
            },
          ],
        });
        return yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === sibling.id &&
              stored.event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.as(afterSequence),
        );
      });
      if (siblingFinishesFirst) {
        yield* completeSibling;
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === sibling.id,
          )?.completionDelivery?.state,
          "pending",
        );
      }
      const beforeInterrupt = yield* sink.latestSequence();
      const interrupted = yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${key}-interrupt`),
        threadId,
        runId: wake.id,
        ...(holdQueue ? { holdQueue } : {}),
      });
      // The wake's terminal may claim the sibling right after commit, so read what the interrupt
      // itself wrote rather than a later projection.
      const interruptDelivery = new Map(
        interrupted.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated"
            ? [[event.payload.id, event.payload.completionDelivery?.state] as const]
            : [],
        ),
      );
      const interruptCohort = interrupted.storedEvents.flatMap(({ event }) =>
        event.type === "run.updated" && event.payload.id === originRunId
          ? [event.payload.delegatedCompletion]
          : [],
      );
      assert.equal(interruptDelivery.get(incomingTaskId), "disposed");
      assert.equal(interruptCohort.at(-1)?.disposition, holdQueue ? "stopped" : "open");
      if (holdQueue) {
        assert.equal(interruptDelivery.get(sibling.id), "disposed");
        return;
      }
      assert.isFalse(interruptDelivery.has(sibling.id));

      const afterSequence = siblingFinishesFirst ? beforeInterrupt : yield* completeSibling;
      // The wake's terminal, or the sibling's own completion, reserves the successor.
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === sibling.id &&
            stored.event.payload.completionDelivery?.state === "claimed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const woken = yield* orchestrator.getThreadProjection(threadId);
      const successor = woken.runs.find((run) => run.id === originRunId)?.delegatedCompletion
        ?.delivery;
      assert.equal(successor?.generation, delivery.generation + 1);
      assert.deepEqual(successor?.taskIds, [sibling.id]);
      assert.notEqual(successor?.messageId, delivery.messageId);

      // ProviderContinuationService consumes the claim's offer and dispatches the successor.
      yield* sink.stream({ afterSequence, eventType: "message.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "message.updated" &&
            stored.event.payload.id === successor!.messageId,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      // Repeated recovery re-offers every open delivery; none may wake the parent twice.
      yield* orchestrator.resumeQueuedRuns;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.resumeQueuedRuns;
      const delivered = yield* orchestrator.getThreadProjection(threadId);
      const cohort = delivered.runs.find((run) => run.id === originRunId)?.delegatedCompletion;
      assert.equal(cohort?.disposition, "open");
      assert.equal(cohort?.nextGeneration, delivery.generation + 2);
      assert.deepEqual(cohort?.delivery, successor);
      assert.deepEqual(
        delivered.messages
          .filter((message) => message.delegatedCompletion?.parentRunId === originRunId)
          .map((message) => [message.id, message.delegatedCompletion]),
        [
          [
            delivery.messageId,
            {
              parentRunId: originRunId,
              generation: delivery.generation,
              taskIds: [incomingTaskId],
            },
          ],
          [
            successor!.messageId,
            { parentRunId: originRunId, generation: successor!.generation, taskIds: [sibling.id] },
          ],
        ],
      );
      const successorRuns = delivered.runs.filter(
        (run) => run.userMessageId === successor!.messageId,
      );
      assert.equal(successorRuns.length, 1);
      assert.equal(successorRuns[0]?.status, "starting");
      assert.equal(
        delivered.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
        "claimed",
      );
    }),
  );

  it.effect("cancelling a queued completion wake keeps its other siblings", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        threadId,
        originRunId,
        incomingTaskId,
        sibling,
        delivery,
        wake,
        completeSibling,
      } = yield* queueCompletionWakeBesideRunningSibling("sibling-queued-cancel");
      const cancelled = yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("sibling-queued-cancel-cancel"),
        threadId,
        runId: wake.id,
      });
      const cancelDelivery = new Map(
        cancelled.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated"
            ? [[event.payload.id, event.payload.completionDelivery?.state] as const]
            : [],
        ),
      );
      assert.equal(cancelDelivery.get(incomingTaskId), "disposed");
      assert.notEqual(
        cancelDelivery.get(sibling.id),
        "disposed",
        "cancelling the wake must not dispose a still-running sibling it did not carry",
      );
      const afterCancel = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterCancel.runs.find((run) => run.id === originRunId)?.delegatedCompletion?.disposition,
        "open",
      );

      const afterSequence = yield* completeSibling;
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === sibling.id &&
            stored.event.payload.completionDelivery?.state === "claimed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const successor = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === originRunId,
      )?.delegatedCompletion?.delivery;
      assert.deepEqual(successor?.taskIds, [sibling.id]);
      assert.notEqual(successor?.messageId, delivery.messageId);
    }),
  );

  it.effect("settling with a queued completion wake disposes its running siblings", () =>
    Effect.gen(function* () {
      const { orchestrator, sink, now, threadId, originRunId, sibling, wake, completeSibling } =
        yield* queueCompletionWakeBesideRunningSibling("sibling-settle");
      const busy = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.status === "running",
      )!;
      yield* sink.write({
        events: [
          {
            ...runEvent({
              threadId,
              runId: busy.id,
              ordinal: busy.ordinal,
              status: "cancelled",
              now,
            }),
            payload: { ...busy, status: "cancelled", completedAt: now },
          },
          {
            ...runEvent({ threadId, runId: wake.id, ordinal: wake.ordinal, status: "queued", now }),
            payload: { ...wake, queueHeld: true },
          },
        ],
      });

      const settled = yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("sibling-settle-settle"),
        threadId,
      });
      assert.deepEqual(
        settled.storedEvents.flatMap(({ event }) =>
          event.type === "run.updated" && event.payload.id === wake.id
            ? [event.payload.status]
            : [],
        ),
        ["cancelled"],
      );
      const afterSettle = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterSettle.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
        "disposed",
      );

      const afterSequence = yield* completeSibling;
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === sibling.id &&
            stored.event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const afterLateResult = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterLateResult.subagents.find((task) => task.id === sibling.id)?.completionDelivery?.state,
        "disposed",
      );
      assert.deepEqual(
        afterLateResult.runs.map((run) => run.id),
        afterSettle.runs.map((run) => run.id),
      );
      assert.equal(
        afterLateResult.runs.find((run) => run.id === originRunId)?.delegatedCompletion
          ?.disposition,
        "disposed",
      );
      assert.equal(afterLateResult.thread.settledOverride, "settled");
    }),
  );
});

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    it.effect("a late unobserved read wakes a pending result without restarting", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:late-read-live");
        const runId = RunId.make("run:late-read-live");
        const taskId = NodeId.make("task:late-read-live");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make("project:late-read-live"),
          runId,
          rootNodeId: NodeId.make("root:late-read-live"),
          taskId,
          deliveryState: "pending",
          now,
        });
        const acknowledge = (key: string) =>
          orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make(`command:late-read-live:${key}`),
            parentThreadId: threadId,
            taskId,
            observedByRunId: null,
          });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const liveRead = yield* acknowledge("live");
        assert.lengthOf(liveRead.storedEvents, 0);
        const parent = before.runs.find((run) => run.id === runId)!;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:late-read-live:parent-ended",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...parent, status: "completed", completedAt: now },
            }),
          ],
        });
        yield* acknowledge("ended");
        const wake = yield* requests.take;
        assert.equal(wake.threadId, threadId);
        assert.equal(wake.delegatedCompletion?.parentRunId, runId);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
          "claimed",
        );
        assert.deepEqual(
          after.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery?.taskIds,
          [taskId],
        );
        const repeated = yield* acknowledge("repeated");
        assert.lengthOf(repeated.storedEvents, 0);
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), after);
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:late-read-live:dispose"),
          parentThreadId: threadId,
          taskId,
        });
      }),
    );

    it.effect("recovers a reserved delivery without loading conversation history", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:bounded-delivery-recovery");
        const runId = RunId.make("run:bounded-delivery-recovery");
        const taskId = NodeId.make("task:bounded-delivery-recovery");
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId,
          projectId: ProjectId.make("project:bounded-delivery-recovery"),
          rootNodeId: NodeId.make("node:bounded-delivery-recovery"),
          deliveryState: "claimed",
          deliveryTaskIds: [taskId],
          completionWake: "always",
          now,
        });
        for (const suffix of ["first", "second"]) {
          yield* sink.write({
            events: [
              testEvents.messageUpdated({
                id: `event:bounded-delivery-history:${suffix}`,
                occurredAt: now,
                payload: messageFixture({
                  id: MessageId.make(`message:bounded-delivery-history:${suffix}`),
                  threadId,
                  text: "Unrelated historical input",
                  createdAt: now,
                }),
              }),
            ],
          });
        }
        const statements: string[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query === "string") statements.push(query);
            };
            return span;
          },
        });
        yield* orchestrator.recoverDelegatedTasks.pipe(Effect.withTracer(tracer));
        assert.isFalse(statements.some((query) => query.includes("MIN(ordinal)")));
        const messageReads = statements.filter((query) =>
          query.includes("FROM orchestration_v2_projection_messages"),
        );
        assert.isNotEmpty(messageReads);
        assert.isTrue(messageReads.every((query) => query.includes("message_id IN")));
        const wake = yield* requests.take;
        assert.equal(wake.delegatedCompletion?.parentRunId, runId);
      }),
    );
    it.effect("keeps a run completion committed between finalize's read and write", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:completion-capture-race");
        const projectId = ProjectId.make("project:completion-capture-race");
        const runId = RunId.make("run:completion-capture-race");
        const rootNodeId = NodeId.make("node:completion-capture-race");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:completion-capture-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const waiting = { ...parent, status: "waiting" as const };
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:completion-capture-waiting",
              threadId,
              runId,
              occurredAt: now,
              payload: waiting,
            }),
          ],
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "completion-capture-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const write = sink.writeWithEffects;
        let captured = false;
        const committedParentRuns: Array<OrchestrationV2Run> = [];
        yield* Effect.acquireUseRelease(
          Effect.sync(() =>
            vi.spyOn(sink, "writeWithEffects").mockImplementation((input) =>
              Effect.gen(function* () {
                if (
                  !captured &&
                  input.events.some(
                    (event) =>
                      event.type === "run.updated" &&
                      event.payload.id === runId &&
                      event.payload.delegatedCompletion?.delivery != null,
                  )
                ) {
                  captured = true;
                  // Commit completion after finalize planned its stale waiting snapshot.
                  const { delegatedCompletion: _cohort, ...captureRun } = waiting;
                  yield* sink.commitCommand({
                    commandId: CommandId.make("command:completion-capture-race"),
                    threadId,
                    commandType: "provider.event",
                    acceptedAt: now,
                    effects: [],
                    events: [
                      testEvents.runUpdated({
                        id: "event:completion-capture-completed",
                        threadId,
                        runId,
                        occurredAt: now,
                        payload: {
                          ...captureRun,
                          status: "completed",
                          completedAt: now,
                        },
                      }),
                    ],
                  });
                }
                const stored = yield* write(input);
                for (const { event } of stored) {
                  if (event.type === "run.updated" && event.payload.id === runId) {
                    committedParentRuns.push(event.payload);
                  }
                }
                return stored;
              }),
            ),
          ),
          () => orchestrator.recoverDelegatedTasks,
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        assert.isTrue(captured);
        assert.equal(committedParentRuns.length, 1);
        const committedParentRun = committedParentRuns[0];
        assert.equal(committedParentRun?.status, "completed");
        assert.deepEqual(committedParentRun?.completedAt, now);
        assert.deepEqual(committedParentRun?.delegatedCompletion?.delivery?.taskIds, [
          child.taskId,
        ]);
        const finished = yield* orchestrator.getThreadProjection(threadId);
        const completed = finished.runs.find((run) => run.id === runId)!;
        assert.equal(completed.status, "completed");
        assert.deepEqual(completed.completedAt, now);
        assert.deepEqual(completed.delegatedCompletion?.delivery?.taskIds, [child.taskId]);
        const wake = yield* requests.take;
        assert.equal(wake.delegatedCompletion?.parentRunId, runId);
        const delivery = completed.delegatedCompletion!.delivery!;
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make("command:completion-capture-delivery"),
            threadId,
            messageId: delivery.messageId,
            text: "Child finished",
            delegatedCompletion: {
              parentRunId: runId,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const delivered = yield* orchestrator.getThreadProjection(threadId);
        const deliveryRun = delivered.runs.find((run) => run.userMessageId === delivery.messageId);
        assert.isDefined(deliveryRun);
        assert.notEqual(deliveryRun?.status, "queued");
      }),
    );
    it.effect("pauses queued follow-up cards and resumes them", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:held-followup-parent");
        const projectId = ProjectId.make("project:held-followup");
        const parentRunId = RunId.make("run:held-followup-parent");
        const rootNodeId = NodeId.make("node:held-followup-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:held-followup-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "held-followup-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const send = (name: string) =>
          orchestrator.dispatch(
            commands.messageDispatch({
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:held-followup:${name}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId: MessageId.make(`message:held-followup:${name}`),
              text: name,
              dispatchMode: { type: "queue_after_active" },
            }),
          );
        yield* send("active");
        yield* send("queued");
        const before = yield* orchestrator.getThreadProjection(child.childThreadId);
        const active = before.runs.find((run) => run.ordinal === 2)!;
        const queued = before.runs.find((run) => run.ordinal === 3)!;
        assert.equal(queued.status, "queued");
        const waitForStatus = (afterSequence: number, status: string) =>
          eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === queued.delegatedTaskId &&
                stored.event.payload.status === status,
            ),
            Stream.take(1),
            Stream.runHead,
          );
        const afterSequence = yield* eventSink.latestSequence();
        yield* orchestrator.dispatch({
          type: "thread.stop",
          threadId: child.childThreadId,
          commandId: CommandId.make("command:held-followup:stop"),
        });
        yield* waitForStatus(afterSequence, "idle");
        const paused = yield* orchestrator.getThreadProjection(parentThreadId);
        const task = paused.subagents.find((row) => row.id === queued.delegatedTaskId)!;
        assert.equal(task.status, "idle");
        assert.isNull(task.result);
        assert.equal(paused.nodes.find((row) => row.id === task.id)?.status, "idle");
        assert.equal(
          paused.turnItems.find((row) => row.type === "subagent" && row.subagentId === task.id)
            ?.status,
          "idle",
        );
        const endedSequence = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: "event:held-followup-active-ended",
              threadId: child.childThreadId,
              runId: active.id,
              occurredAt: now,
              payload: { ...active, status: "interrupted", startedAt: now, completedAt: now },
            }),
          ],
        });
        const activeTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === active.delegatedTaskId,
        )!;
        if (activeTask.result === null) {
          yield* eventSink
            .stream({ afterSequence: endedSequence, eventType: "subagent.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === active.delegatedTaskId &&
                  stored.event.payload.status === "interrupted",
              ),
              Stream.take(1),
              Stream.runHead,
            );
        }
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (row) => row.id === parentThreadId,
        )!;
        assert.isFalse((shell.pendingBackgroundTasks ?? []).some((row) => row.taskId === task.id));
        const resumeSequence = yield* eventSink.latestSequence();
        yield* orchestrator.dispatch({
          type: "queue.resume",
          threadId: child.childThreadId,
          commandId: CommandId.make("command:held-followup:resume"),
        });
        yield* waitForStatus(resumeSequence, "running");
        const resumed = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(resumed.subagents.find((row) => row.id === task.id)?.status, "running");
        assert.isNull(resumed.subagents.find((row) => row.id === task.id)?.result);

        const started = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.id === queued.id,
        )!;
        const waitingSequence = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: "event:held-followup-waiting",
              threadId: child.childThreadId,
              runId: started.id,
              occurredAt: now,
              payload: { ...started, status: "waiting" },
            }),
          ],
        });
        yield* waitForStatus(waitingSequence, "waiting");
        const waiting = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(waiting.subagents.find((row) => row.id === task.id)?.status, "waiting");
        assert.equal(waiting.nodes.find((row) => row.id === task.id)?.status, "waiting");
      }),
    );

    it.effect("checkpoint retry releases a pending sibling after its wake offer failed", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:checkpoint-own-delivery");
        const originRunId = RunId.make("run:checkpoint-own-delivery:origin");
        const firstId = NodeId.make("node:checkpoint-own-delivery:first");
        const siblingId = NodeId.make("node:checkpoint-own-delivery:sibling");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make("project:checkpoint-own-delivery"),
          runId: originRunId,
          rootNodeId: NodeId.make("node:checkpoint-own-delivery:root"),
          taskId: firstId,
          deliveryState: "claimed",
          deliveryTaskIds: [firstId],
          parentRunStatus: "completed",
          now,
        });
        const original = yield* orchestrator.getThreadProjection(threadId);
        const first = original.subagents.find((task) => task.id === firstId)!;
        const delivery = original.runs.find((run) => run.id === originRunId)!.delegatedCompletion!
          .delivery!;
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "server",
            commandId: reconcileCommandId("checkpoint-own-delivery-wake"),
            threadId,
            messageId: delivery.messageId,
            text: "First result",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              parentRunId: originRunId,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
          }),
        );
        const started = yield* orchestrator.getThreadProjection(threadId);
        const run = started.runs.find(
          (candidate) => candidate.userMessageId === delivery.messageId,
        )!;
        const scopeId = started.nodes.find(
          (node) => node.id === run.rootNodeId,
        )!.checkpointScopeId!;
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "The delivery turn already completed.",
        });
        const commandId = reconcileCommandId("checkpoint-own-delivery-finished");
        yield* sink.writeWithEffects({
          commandId,
          events: [
            testEvents.subagentUpdated({
              id: "event:checkpoint-own-delivery:sibling",
              threadId,
              runId: originRunId,
              nodeId: siblingId,
              occurredAt: now,
              payload: {
                ...first,
                id: siblingId,
                completionDelivery: { state: "pending", observedByRunId: null },
              },
            }),
            testEvents.runUpdated({
              id: "event:checkpoint-own-delivery:finished",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                ...run,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            }),
          ],
          effects: [
            {
              id: "effect:checkpoint-own-delivery",
              commandId,
              threadId,
              request: { type: "run.finalize", runId: run.id, scopeId },
            },
          ],
        });
        using offer = vi
          .spyOn(requests, "offer")
          .mockImplementationOnce(() => Effect.die("successor wake offer failed"));
        const firstAttempt = yield* Effect.exit(
          orchestrator.recoverDelegatedTask(threadId, { completedRunId: run.id }),
        );
        assert.isTrue(Exit.isFailure(firstAttempt));
        const reserved = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === originRunId,
        )!.delegatedCompletion!.delivery!;
        assert.deepEqual(reserved.taskIds, [siblingId]);
        yield* worker.drain();
        assert.lengthOf(offer.mock.calls, 2);
        const completed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          completed.subagents.find((task) => task.id === firstId)?.completionDelivery?.state,
          "delivered",
        );
        assert.equal(
          completed.subagents.find((task) => task.id === siblingId)?.completionDelivery?.state,
          "claimed",
        );
        assert.deepEqual(
          completed.runs.find((candidate) => candidate.id === originRunId)?.delegatedCompletion
            ?.delivery?.taskIds,
          [siblingId],
        );
        let wake = yield* requests.take;
        while (wake.threadId !== threadId) wake = yield* requests.take;
        assert.equal(wake.delegatedCompletion?.generation, delivery.generation + 1);
      }),
    );

    it.effect.each(["live", "checkpoint-retry", "checkpoint-offer-retry"] as const)(
      "delivers the run a background command's wake starts after the original result (%s)",
      (delivery) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(`thread:background-wake-parent-${delivery}`);
          const projectId = ProjectId.make(`project:background-wake-${delivery}`);
          const parentRunId = RunId.make(`run:background-wake-parent-${delivery}`);
          const rootNodeId = NodeId.make(`node:background-wake-parent-${delivery}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:background-wake-seed-${delivery}`),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `background-wake-child-${delivery}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;
          let firstWake = yield* requests.take;
          while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make(`command:background-wake-ack-${delivery}`),
            parentThreadId,
            taskId: child.taskId,
            observedByRunId: parentRunId,
          });
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
            (run) => run.id === parentRunId,
          )!;
          yield* eventSink.write({
            commandId: reconcileCommandId(`background-wake-parent-finished-${delivery}`),
            events: [
              testEvents.runUpdated({
                id: `event:background-wake-parent-finished-${delivery}`,
                threadId: parentThreadId,
                runId: parentRunId,
                occurredAt: now,
                payload: { ...parentRun, status: "completed", completedAt: now },
              }),
            ],
          });

          // The shape ProviderContinuationService dispatches when the provider
          // reports a background command (wire kind `background_command`) ended.
          const wakeMessageId = MessageId.make(`message:background-wake-${delivery}`);
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              createdBy: "agent",
              creationSource: "provider",
              commandId:
                delivery === "live"
                  ? CommandId.make(`command:background-wake-${delivery}`)
                  : reconcileCommandId(`background-wake-${delivery}`),
              threadId: child.childThreadId,
              messageId: wakeMessageId,
              text: "Background activity updated", // A monitor that ends is finished work too; only its per-line updates are progress.
              notification:
                delivery === "live"
                  ? {
                      source: { kind: "monitor" },
                      outcome: "completed",
                      summary: 'Monitor "sleep 60" finished',
                    }
                  : {
                      source: { kind: "command" },
                      outcome: "completed",
                      summary: 'Command "sleep 60" finished',
                    },
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
          const run = childProjection.runs.find((row) => row.userMessageId === wakeMessageId)!;
          const scopeId = childProjection.nodes.find(
            (node) => node.id === run.rootNodeId,
          )!.checkpointScopeId!;
          const commandId =
            delivery === "live"
              ? CommandId.make(`command:background-wake-finished-${delivery}`)
              : reconcileCommandId(`background-wake-finished-${delivery}`);
          if (delivery !== "live") {
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            yield* outbox.cancelUnsettled({
              threadId: child.childThreadId,
              effectTypes: ["provider-turn.start"],
              reason: "The turn already finished before its checkpoint retry.",
            });
          }
          const afterSequence = yield* eventSink.latestSequence();
          assert.isDefined(run.delegatedTaskId);
          yield* eventSink.writeWithEffects({
            commandId,
            effects:
              delivery === "live"
                ? []
                : [
                    {
                      id: `effect:background-wake-checkpoint-retry-${delivery}`,
                      commandId,
                      threadId: child.childThreadId,
                      request: { type: "run.finalize", runId: run.id, scopeId },
                    },
                  ],
            events: [
              testEvents.messageUpdated({
                id: `event:background-wake-result-${delivery}`,
                runId: run.id,
                occurredAt: now,
                payload: messageFixture({
                  id: MessageId.make(`message:background-wake-result-${delivery}`),
                  threadId: child.childThreadId,
                  runId: run.id,
                  role: "assistant",
                  text: "The background command finished cleanly.",
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                }),
              }),
              testEvents.runUpdated({
                id: `event:background-wake-finished-${delivery}`,
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  ...run,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              }),
            ],
          });
          if (delivery !== "live") {
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            if (delivery === "checkpoint-offer-retry") {
              using offer = vi
                .spyOn(requests, "offer")
                .mockImplementationOnce(() => Effect.die("wake offer failed"));
              const first = yield* Effect.exit(
                orchestrator.recoverDelegatedTask(child.childThreadId),
              );
              assert.isTrue(Exit.isFailure(first));
              const committed = (yield* orchestrator.getThreadProjection(
                parentThreadId,
              )).subagents.find((task) => task.id === run.delegatedTaskId)!;
              assert.equal(committed.result, "The background command finished cleanly.");
              yield* worker.drain();
              assert.lengthOf(offer.mock.calls, 2);
            } else {
              yield* worker.drain();
            }
          } else {
            yield* eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === run.delegatedTaskId &&
                  stored.event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          }
          const completed = yield* orchestrator.getThreadProjection(parentThreadId);
          const followup = completed.subagents.find((task) => task.id === run.delegatedTaskId)!;
          assert.lengthOf(
            completed.contextTransfers.filter(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === child.childThreadId,
            ),
            2,
          );
          assert.equal(followup.status, "completed");
          assert.equal(followup.result, "The background command finished cleanly.");
          assert.equal(followup.completionDelivery?.state, "claimed");
          let wake = yield* requests.take;
          while (
            wake.threadId !== parentThreadId ||
            wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
          ) {
            wake = yield* requests.take;
          }
          assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
        }),
    );

    // The child's follow-up run sends `t3_thread_send` to its own thread before it ends.
    const startSelfQueuedFollowup = (name: string) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make(`thread:${name}-parent`);
        const projectId = ProjectId.make(`project:${name}`);
        const parentRunId = RunId.make(`run:${name}-parent`);
        const rootNodeId = NodeId.make(`node:${name}-parent`);
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make(`node:${name}-seed`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: `${name}-child`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        let firstWake = yield* requests.take;
        while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`command:${name}-ack`),
          parentThreadId,
          taskId: child.taskId,
          observedByRunId: parentRunId,
        });
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        )!;
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-parent-finished`),
          events: [
            testEvents.runUpdated({
              id: `event:${name}-parent-finished`,
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parentRun, status: "completed", completedAt: now },
            }),
          ],
        });
        const followupMessageId = MessageId.make(`message:${name}`);
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`command:${name}`),
            threadId: child.childThreadId,
            senderThreadId: parentThreadId,
            messageId: followupMessageId,
            text: "Check the same work again.",
          }),
        );
        const queuedRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (row) => row.userMessageId === followupMessageId,
        )!;
        const followupTaskId = queuedRun.delegatedTaskId;
        assert.isDefined(followupTaskId);
        const followupRun = { ...queuedRun, status: "running" as const, startedAt: now };
        yield* eventSink.write({
          commandId: reconcileCommandId(`${name}-running`),
          events: [
            testEvents.runUpdated({
              id: `event:${name}-running`,
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: followupRun,
            }),
          ],
        });
        const selfQueuedMessageId = MessageId.make(`message:${name}-self-send`);
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`command:${name}-self-send`),
            threadId: child.childThreadId,
            senderThreadId: child.childThreadId,
            messageId: selfQueuedMessageId,
            text: "Finish the work after this turn.",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const selfQueuedRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((row) => row.userMessageId === selfQueuedMessageId)!;
        assert.equal(selfQueuedRun.status, "queued");
        const finishRun = (step: string, run: OrchestrationV2Run, text: string) =>
          eventSink.write({
            commandId: reconcileCommandId(`${name}-${step}`),
            events: [
              testEvents.messageUpdated({
                id: `event:${name}-${step}:result`,
                runId: run.id,
                occurredAt: now,
                payload: messageFixture({
                  id: MessageId.make(`message:${name}-${step}:result`),
                  threadId: child.childThreadId,
                  runId: run.id,
                  role: "assistant",
                  text,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                }),
              }),
              testEvents.runUpdated({
                id: `event:${name}-${step}:finished`,
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              }),
            ],
          });
        const removeSelfQueuedRun = orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:${name}-remove-self-send`),
          threadId: child.childThreadId,
          runId: selfQueuedRun.id,
        });
        const readFollowup = Effect.gen(function* () {
          yield* orchestrator.recoverDelegatedTasks;
          return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === followupTaskId,
          )!;
        });
        return {
          parentThreadId,
          parentRunId,
          childThreadId: child.childThreadId,
          firstWake,
          followupRun,
          selfQueuedRun,
          finishRun,
          removeSelfQueuedRun,
          readFollowup,
        };
      });

    it.effect("holds a follow-up open while the child's own subagent still runs", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-grandchild-parent");
        const projectId = ProjectId.make("project:followup-grandchild");
        const parentRunId = RunId.make("run:followup-grandchild-parent");
        const rootNodeId = NodeId.make("node:followup-grandchild-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-grandchild-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-grandchild-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )?.status,
          "completed",
        );

        const followupMessageId = MessageId.make("message:followup-grandchild-send");
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("command:followup-grandchild-send"),
            threadId: child.childThreadId,
            senderThreadId: parentThreadId,
            messageId: followupMessageId,
            text: "Now delegate the next step.",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const followupRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((run) => run.userMessageId === followupMessageId)!;
        assert.isDefined(followupRun.delegatedTaskId);
        const followupTaskId = followupRun.delegatedTaskId!;

        const grandchildId = NodeId.make("node:followup-grandchild-grandchild");
        const grandchild = subagentFixture({
          id: grandchildId,
          threadId: child.childThreadId,
          runId: followupRun.id,
          parentNodeId: NodeId.make("node:followup-grandchild-child-root"),
          origin: "app_owned" as const,
          createdBy: "agent" as const,
          driver,
          providerInstanceId: modelSelection.instanceId,
          childThreadId: ThreadId.make("thread:followup-grandchild-grandchild"),
          prompt: "Do the next step.",
          completionWake: "always" as const,
          status: "running" as const,
          startedAt: now,
          updatedAt: now,
        });
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-grandchild-turn-ended"),
          events: [
            testEvents.subagentUpdated({
              id: "event:followup-grandchild-started",
              threadId: child.childThreadId,
              runId: followupRun.id,
              nodeId: grandchildId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: grandchild,
            }),
            testEvents.runUpdated({
              id: "event:followup-grandchild-run-completed",
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
            }),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const waiting = yield* orchestrator.getThreadProjection(parentThreadId);
        const heldFollowup = waiting.subagents.find((task) => task.id === followupTaskId);
        assert.isNull(
          heldFollowup?.result ?? null,
          "the follow-up closed while the child's own subagent was still running",
        );
        assert.equal(heldFollowup?.status, "running");
        assert.equal(
          waiting.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === child.childThreadId,
          ).length,
          1,
        );

        // Another turn in the child does not release the hold while the grandchild runs.
        for (const status of ["running", "completed"] as const) {
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-grandchild-user-${status}`),
            events: [
              runEvent({
                threadId: child.childThreadId,
                runId: RunId.make("run:followup-grandchild-user"),
                ordinal: followupRun.ordinal + 1,
                status,
                now,
              }),
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          assert.isNull(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (task) => task.id === followupTaskId,
            )?.result ?? null,
            `the follow-up closed while another child run was ${status}`,
          );
        }

        // The grandchild's completion wakes the child in a run without a delegatedTaskId.
        const wakeRunId = RunId.make("run:followup-grandchild-wake");
        const wakeRun = (status: "running" | "completed") =>
          runEvent({
            threadId: child.childThreadId,
            runId: wakeRunId,
            ordinal: followupRun.ordinal + 2,
            status,
            now,
          });
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-grandchild-settled"),
          events: [
            testEvents.subagentUpdated({
              id: "event:followup-grandchild-observed",
              occurredAt: now,
              payload: {
                ...grandchild,
                completionDelivery: { state: "acknowledged", observedByRunId: wakeRunId },
              },
            }),
            testEvents.subagentUpdated({
              id: "event:followup-grandchild-completed",
              threadId: child.childThreadId,
              runId: followupRun.id,
              nodeId: grandchildId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...grandchild,
                status: "completed",
                result: "grandchild finished",
                completionDelivery: { state: "acknowledged", observedByRunId: wakeRunId },
                completedAt: now,
              },
            }),
            testEvents.messageUpdated({
              id: "event:followup-grandchild-wake-message",
              runId: wakeRunId,
              occurredAt: now,
              payload: messageFixture({
                id: MessageId.make(`message:${wakeRunId}`),
                threadId: child.childThreadId,
                runId: wakeRunId,
                text: "Delegated task finished.",
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: {
                  parentRunId: followupRun.id,
                  generation: 1,
                  taskIds: [grandchildId],
                },
                createdAt: now,
              }),
            }),
            wakeRun("running"),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const waking = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === followupTaskId,
        );
        assert.isNull(waking?.result ?? null, "the follow-up closed before the child's wake ended");

        yield* eventSink.write({
          commandId: reconcileCommandId("followup-grandchild-wake-finished"),
          events: [
            testEvents.messageUpdated({
              id: "event:followup-grandchild-wake-result",
              runId: wakeRunId,
              occurredAt: now,
              payload: messageFixture({
                id: MessageId.make("message:followup-grandchild-wake-result"),
                threadId: child.childThreadId,
                runId: wakeRunId,
                role: "assistant",
                text: "The grandchild finished the next step.",
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
              }),
            }),
            wakeRun("completed"),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === followupTaskId,
        );
        assert.equal(settled?.status, "completed");
        assert.equal(settled?.result, "The grandchild finished the next step.");
      }),
    );

    it.effect.each(["woken", "cancelled"] as const)(
      "holds a follow-up open while the child's awaited background command runs (%s)",
      (ending) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(`thread:followup-command-parent-${ending}`);
          const projectId = ProjectId.make(`project:followup-command-${ending}`);
          const parentRunId = RunId.make(`run:followup-command-parent-${ending}`);
          const rootNodeId = NodeId.make(`node:followup-command-parent-${ending}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:followup-command-seed-${ending}`),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `followup-command-child-${ending}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;

          const outputSchema = { type: "null" };
          const followupMessageId = MessageId.make(`message:followup-command-send-${ending}`);
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:followup-command-send-${ending}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId: followupMessageId,
              text: "Start the check in the background, wait on it, and reply when it ends.",
              outputSchema,
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          const followupRun = (yield* orchestrator.getThreadProjection(
            child.childThreadId,
          )).runs.find((run) => run.userMessageId === followupMessageId)!;
          const followupTaskId = followupRun.delegatedTaskId!;
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);

          // The child awaits a background command, replies with an interim note and ends its turn.
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-command-turn-ended-${ending}`),
            events: [
              testEvents.providerThreadUpdated({
                id: `event:followup-command-awaited-${ending}`,
                threadId: child.childThreadId,
                runId: followupRun.id,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  ...parent.providerThreads[0]!,
                  id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
                  appThreadId: child.childThreadId,
                  pendingBackgroundTasks: [
                    { taskId: "sleep-90", kind: "command" as const, awaited: true as const },
                  ],
                },
              }),
              testEvents.messageUpdated({
                id: `event:followup-command-interim-${ending}`,
                runId: followupRun.id,
                occurredAt: now,
                payload: messageFixture({
                  id: MessageId.make(`message:followup-command-interim-${ending}`),
                  threadId: child.childThreadId,
                  runId: followupRun.id,
                  role: "assistant",
                  text: "INTERIM",
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                }),
              }),
              testEvents.runUpdated({
                id: `event:followup-command-run-completed-${ending}`,
                threadId: child.childThreadId,
                runId: followupRun.id,
                occurredAt: now,
                payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
              }),
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;

          const held = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === followupTaskId,
          );
          assert.isNull(
            held?.result ?? null,
            "the follow-up closed with its interim reply while the awaited command still ran",
          );
          assert.equal(held?.status, "running");

          if (ending === "cancelled") {
            yield* orchestrator.cancelDelegatedTask({
              parentThreadId,
              taskId: followupTaskId,
              command: {
                type: "thread.stop",
                commandId: CommandId.make(`command:followup-command-cancel-${ending}`),
                threadId: child.childThreadId,
                stopDelegatedTasks: false,
              },
              stopDescendants: () => Effect.void,
            });
            yield* eventSink.write({
              commandId: reconcileCommandId(`followup-command-stopped-${ending}`),
              events: [
                testEvents.providerThreadUpdated({
                  id: `event:followup-command-stopped-${ending}`,
                  threadId: child.childThreadId,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: now,
                  payload: {
                    ...parent.providerThreads[0]!,
                    id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
                    appThreadId: child.childThreadId,
                    pendingBackgroundTasks: [],
                  },
                }),
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            const stopped = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((task) => task.id === followupTaskId);
            assert.equal(stopped?.cancelledRunId, followupRun.id);
            assert.equal(stopped?.status, "interrupted");
            return;
          }

          // The finished command wakes the child; that turn continues the same follow-up.
          const wakeMessageId = MessageId.make(`message:followup-command-wake-${ending}`);
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make(`command:followup-command-wake-${ending}`),
              threadId: child.childThreadId,
              messageId: wakeMessageId,
              text: "Background activity updated",
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: 'Command "sleep 90" finished',
              },
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          const wakeRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
            (run) => run.userMessageId === wakeMessageId,
          )!;
          assert.equal(wakeRun.delegatedTaskId, followupTaskId);
          assert.deepEqual(wakeRun.outputSchema, outputSchema);
          yield* orchestrator.dispatch({
            type: "run.output.submit",
            commandId: CommandId.make("command:followup-command-wake-output"),
            threadId: child.childThreadId,
            runId: wakeRun.id,
            value: null,
          });
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-command-wake-ended-${ending}`),
            events: [
              testEvents.providerThreadUpdated({
                id: `event:followup-command-settled-${ending}`,
                threadId: child.childThreadId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  ...parent.providerThreads[0]!,
                  id: ProviderThreadId.make(`provider-thread:followup-command-child-${ending}`),
                  appThreadId: child.childThreadId,
                  pendingBackgroundTasks: [],
                },
              }),
              testEvents.messageUpdated({
                id: `event:followup-command-final-${ending}`,
                runId: wakeRun.id,
                occurredAt: now,
                payload: messageFixture({
                  id: MessageId.make(`message:followup-command-final-${ending}`),
                  threadId: child.childThreadId,
                  runId: wakeRun.id,
                  role: "assistant",
                  text: "FINAL CHECK-OK",
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                }),
              }),
              testEvents.runUpdated({
                id: `event:followup-command-wake-completed-${ending}`,
                threadId: child.childThreadId,
                runId: wakeRun.id,
                occurredAt: now,
                payload: { ...wakeRun, status: "completed", startedAt: now, completedAt: now },
              }),
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;

          const finished = yield* orchestrator.getThreadProjection(parentThreadId);
          const childTasks = finished.subagents.filter(
            (task) => task.childThreadId === child.childThreadId,
          );
          assert.deepEqual(
            childTasks.map((task) => task.id).toSorted(),
            [child.taskId, followupTaskId].toSorted(),
          );
          const followup = childTasks.find((task) => task.id === followupTaskId);
          assert.equal(followup?.status, "completed");
          assert.equal(followup?.result, "FINAL CHECK-OK");
          assert.deepEqual(followup?.structuredResult, {
            status: "accepted",
            sourceRunId: wakeRun.id,
            value: null,
          });
        }),
    );

    it.effect("settles a follow-up whose own run started no background work", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-earlier-work-parent");
        const projectId = ProjectId.make("project:followup-earlier-work");
        const parentRunId = RunId.make("run:followup-earlier-work-parent");
        const rootNodeId = NodeId.make("node:followup-earlier-work-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-earlier-work-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-earlier-work-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-earlier-work-child"),
          appThreadId: child.childThreadId,
        };

        // An earlier run of the child left an awaited build running.
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-earlier-work-build"),
          events: [
            testEvents.providerThreadUpdated({
              id: "event:followup-earlier-work-build",
              threadId: child.childThreadId,
              runId: child.childRunId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...childProviderThread,
                pendingBackgroundTasks: [
                  { taskId: "build", kind: "command" as const, awaited: true as const },
                ],
              },
            }),
          ],
        });

        const followupMessageId = MessageId.make("message:followup-earlier-work-send");
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("command:followup-earlier-work-send"),
            threadId: child.childThreadId,
            senderThreadId: parentThreadId,
            messageId: followupMessageId,
            text: "Reply with exactly PONG.",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const followupRun = (yield* orchestrator.getThreadProjection(
          child.childThreadId,
        )).runs.find((run) => run.userMessageId === followupMessageId)!;
        const followupTaskId = followupRun.delegatedTaskId!;

        // The follow-up's run answers and ends without starting any background work.
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-earlier-work-answered"),
          events: [
            // The provider resends its whole roster during the follow-up's run.
            testEvents.providerThreadUpdated({
              id: "event:followup-earlier-work-roster",
              threadId: child.childThreadId,
              runId: followupRun.id,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...childProviderThread,
                pendingBackgroundTasks: [
                  { taskId: "build", kind: "command" as const, awaited: true as const },
                ],
              },
            }),
            testEvents.messageUpdated({
              id: "event:followup-earlier-work-answer",
              runId: followupRun.id,
              occurredAt: now,
              payload: messageFixture({
                id: MessageId.make("message:followup-earlier-work-answer"),
                threadId: child.childThreadId,
                runId: followupRun.id,
                role: "assistant",
                text: "PONG",
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
              }),
            }),
            testEvents.runUpdated({
              id: "event:followup-earlier-work-run-completed",
              threadId: child.childThreadId,
              runId: followupRun.id,
              occurredAt: now,
              payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
            }),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === followupTaskId,
        );
        assert.equal(followup?.status, "completed");
        assert.equal(followup?.result, "PONG");
      }),
    );

    it.effect("tracks a user's follow-up but not the compaction sent ahead of it", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-compact-parent");
        const projectId = ProjectId.make("project:followup-compact");
        const parentRunId = RunId.make("run:followup-compact-parent");
        const rootNodeId = NodeId.make("node:followup-compact-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-compact-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-compact-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const tasksBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents
          .length;

        const send = (name: string, text: string) =>
          orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`command:followup-compact-${name}`),
              threadId: child.childThreadId,
              messageId: MessageId.make(`message:followup-compact-${name}`),
              text,
              dispatchMode: { type: "queue_after_active" },
            }),
          );
        yield* send("compact", "/compact");
        yield* send("ask", "Write the next packet.");

        const runs = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs;
        const runOf = (name: string) =>
          runs.find((run) => run.userMessageId === `message:followup-compact-${name}`);
        assert.isDefined(runOf("compact"));
        assert.isUndefined(runOf("compact")?.delegatedTaskId);
        assert.isDefined(runOf("ask")?.delegatedTaskId);
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.length,
          tasksBefore + 1,
        );
      }),
    );

    it.effect("settles a follow-up when its own work ends while another's still runs", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-own-work-parent");
        const projectId = ProjectId.make("project:followup-own-work");
        const parentRunId = RunId.make("run:followup-own-work-parent");
        const rootNodeId = NodeId.make("node:followup-own-work-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-own-work-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-own-work-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-own-work-child"),
          appThreadId: child.childThreadId,
        };
        const awaited = (taskId: string) => ({
          taskId,
          kind: "command" as const,
          awaited: true as const,
        });
        const roster = (name: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
          id: EventId.make(`event:followup-own-work-roster-${name}`),
          type: "provider-thread.updated" as const,
          threadId: child.childThreadId,
          runId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: { ...childProviderThread, pendingBackgroundTasks: tasks.map(awaited) },
        });
        const settledTask = (taskId: NodeId, afterSequence: number) =>
          eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === taskId &&
                stored.event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const send = (name: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:followup-own-work-send-${name}`);
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make(`command:followup-own-work-send-${name}`),
                threadId: child.childThreadId,
                senderThreadId: parentThreadId,
                messageId,
                text: `Start build ${name} in the background and wait on it.`,
                dispatchMode: { type: "queue_after_active" },
              }),
            );
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });

        // Follow-up A starts awaited build a, answers and ends its turn.
        const runA = yield* send("a");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-a-ended"),
          events: [
            roster("a", runA.id, ["a"]),
            testEvents.messageUpdated({
              id: "event:followup-own-work-a-answer",
              runId: runA.id,
              occurredAt: now,
              payload: messageFixture({
                id: MessageId.make("message:followup-own-work-a-answer"),
                threadId: child.childThreadId,
                runId: runA.id,
                role: "assistant",
                text: "A-DONE",
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
              }),
            }),
            testEvents.runUpdated({
              id: "event:followup-own-work-a-completed",
              threadId: child.childThreadId,
              runId: runA.id,
              occurredAt: now,
              payload: { ...runA, status: "completed", startedAt: now, completedAt: now },
            }),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        // Follow-up B starts awaited build b and is still running.
        const runB = yield* send("b");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-b-started"),
          events: [
            testEvents.runUpdated({
              id: "event:followup-own-work-b-running",
              threadId: child.childThreadId,
              runId: runB.id,
              occurredAt: now,
              payload: { ...runB, status: "running", startedAt: now },
            }),
            roster("ab", runB.id, ["a", "b"]),
          ],
        });
        // Run updates react in order, so the barrier settling means B's start was handled too.
        const barrier = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-own-work-barrier",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const beforeBarrier = yield* eventSink.latestSequence();
        yield* eventSink.write({
          events: [
            {
              ...runEvent({
                threadId: barrier.childThreadId,
                runId: barrier.childRunId,
                ordinal: 1,
                status: "completed",
                now,
              }),
              id: EventId.make("event:followup-own-work-barrier-ended"),
            },
          ],
        });
        yield* settledTask(barrier.taskId, beforeBarrier);
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === runA.delegatedTaskId,
          )?.status,
          "running",
        );

        // Build a ends; the roster still holds b, and no run update follows.
        const beforeSettle = yield* eventSink.latestSequence();
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-own-work-a-settled"),
          events: [roster("b", runB.id, ["b"])],
        });
        yield* settledTask(runA.delegatedTaskId!, beforeSettle);
        const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(tasks.find((task) => task.id === runA.delegatedTaskId)?.result, "A-DONE");
        assert.equal(tasks.find((task) => task.id === runB.delegatedTaskId)?.status, "running");
      }),
    );

    it.effect("waits for a run the follow-up's child queued on its own thread", () =>
      Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const followup = yield* startSelfQueuedFollowup("self-queued-followup");
        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        const waiting = yield* followup.readFollowup;
        assert.isNull(
          waiting.result,
          "the follow-up task settled on its handoff turn while the run its child queued was pending",
        );
        assert.notEqual(waiting.status, "completed");

        yield* followup.finishRun("final", followup.selfQueuedRun, "FINAL-D");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "FINAL-D");
        assert.equal(finished.completionDelivery?.state, "claimed");
        let wake = yield* requests.take;
        while (
          wake.threadId !== followup.parentThreadId ||
          wake.delegatedCompletion?.messageId === followup.firstWake.delegatedCompletion?.messageId
        ) {
          wake = yield* requests.take;
        }
        assert.equal(wake.delegatedCompletion?.parentRunId, followup.parentRunId);
      }),
    );

    it.effect("keeps a follow-up running when the run its child queued is removed early", () =>
      Effect.gen(function* () {
        const followup = yield* startSelfQueuedFollowup("self-queued-removed-early-followup");
        yield* followup.removeSelfQueuedRun;
        const running = yield* followup.readFollowup;
        assert.isNull(running.result);
        assert.equal(running.status, "running");

        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "HANDOFF-C");
      }),
    );

    it.effect.each(["removed", "held"] as const)(
      "settles a follow-up on its last turn when the run it queued is %s",
      (ending) =>
        Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const followup = yield* startSelfQueuedFollowup(`self-queued-${ending}-followup`);
          if (ending === "held") {
            yield* eventSink.write({
              commandId: reconcileCommandId("self-queued-held-followup-hold"),
              events: [
                testEvents.runUpdated({
                  id: "event:self-queued-held-followup-hold",
                  threadId: followup.childThreadId,
                  runId: followup.selfQueuedRun.id,
                  occurredAt: now,
                  payload: { ...followup.selfQueuedRun, queueHeld: true },
                }),
              ],
            });
          }
          yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
          if (ending === "removed") yield* followup.removeSelfQueuedRun;
          const finished = yield* followup.readFollowup;
          assert.equal(finished.status, "completed");
          assert.equal(finished.result, "HANDOFF-C");
        }),
    );

    it.effect("waits for every run its child queued when a later one is moved ahead", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const followup = yield* startSelfQueuedFollowup("self-queued-reordered-followup");
        const laterMessageId = MessageId.make("message:self-queued-reordered-followup-later");
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("command:self-queued-reordered-followup-later"),
            threadId: followup.childThreadId,
            senderThreadId: followup.childThreadId,
            messageId: laterMessageId,
            text: "Do this part first.",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const later = (yield* orchestrator.getThreadProjection(followup.childThreadId)).runs.find(
          (run) => run.userMessageId === laterMessageId,
        )!;
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make("command:self-queued-reordered-followup-reorder"),
          threadId: followup.childThreadId,
          runId: later.id,
          beforeRunId: followup.selfQueuedRun.id,
        });
        assert.equal((yield* followup.readFollowup).status, "running");
        yield* followup.finishRun("handoff", followup.followupRun, "HANDOFF-C");
        yield* followup.finishRun("later", later, "PART-ONE");
        const waiting = yield* followup.readFollowup;
        assert.isNull(waiting.result, "the follow-up settled while an earlier queued run waited");

        // Promotion moves a queued run after the runs that started ahead of it.
        const promoted = { ...followup.selfQueuedRun, ordinal: later.ordinal + 1 };
        yield* followup.finishRun("final", promoted, "FINAL-D");
        const finished = yield* followup.readFollowup;
        assert.equal(finished.status, "completed");
        assert.equal(finished.result, "FINAL-D");
      }),
    );

    const outcomes = [
      "completed",
      "failed",
      "interrupted",
      "restarted",
      "stopped",
      "overlapping",
      "after-cancel",
      "cancelled",
    ] as const;
    it.effect.each(outcomes)(
      "delivers a %s follow-up independently of the original task",
      (outcome) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(`thread:followup-${outcome}`);
          const projectId = ProjectId.make(`project:followup-${outcome}`);
          const parentRunId = RunId.make(`run:followup-${outcome}`);
          const rootNodeId = NodeId.make(`node:followup-${outcome}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:seed-${outcome}`),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `followup-child-${outcome}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          if (outcome === "after-cancel") {
            // The original Stop committed before the child result reached the parent.
            const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (row) => row.id === child.taskId,
            )!;
            yield* eventSink.write({
              commandId: reconcileCommandId("followup-original-cancelled"),
              events: [
                testEvents.subagentUpdated({
                  id: "event:followup-original-cancelled",
                  threadId: parentThreadId,
                  nodeId: task.id,
                  occurredAt: now,
                  payload: {
                    ...task,
                    cancelledRunId: child.childRunId,
                    completionDelivery: { state: "disposed", observedByRunId: null },
                  },
                }),
              ],
            });
          }
          yield* orchestrator.recoverDelegatedTasks;
          let firstWakeMessageId: MessageId | undefined;
          if (outcome !== "after-cancel") {
            let firstWake = yield* requests.take;
            while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
            firstWakeMessageId = firstWake.delegatedCompletion?.messageId;
            assert.equal(firstWake.delegatedCompletion?.parentRunId, parentRunId);
            yield* orchestrator.dispatch({
              type: "delegated_task.completion-delivery.acknowledge",
              commandId: CommandId.make(`command:followup-ack-${outcome}`),
              parentThreadId,
              taskId: child.taskId,
              observedByRunId: parentRunId,
            });
          }
          const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )!;
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
            (run) => run.id === parentRunId,
          )!;
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-parent-finished-${outcome}`),
            events: [
              testEvents.runUpdated({
                id: `event:followup-parent-finished-${outcome}`,
                threadId: parentThreadId,
                runId: parentRunId,
                occurredAt: now,
                payload: { ...parentRun, status: "completed", completedAt: now },
              }),
            ],
          });
          const messageId = MessageId.make(`message:followup-${outcome}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: outcome === "failed" ? "user" : "agent",
            creationSource: outcome === "failed" ? "web" : "mcp",
            commandId: CommandId.make(`command:followup-send-${outcome}`),
            threadId: child.childThreadId,
            // `t3 thread send` and unscoped MCP sessions carry no sender thread.
            ...(outcome === "completed" ? {} : { senderThreadId: parentThreadId }),
            messageId,
            text: "Check the same work again.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
          let run = childProjection.runs.find((row) => row.userMessageId === messageId)!;
          assert.isDefined(run.delegatedTaskId);
          const workingParent = yield* orchestrator.getShellSnapshot();
          const backgroundTask = workingParent.threads
            .find((thread) => thread.id === parentThreadId)
            ?.pendingBackgroundTasks?.find((task) => task.kind === "subagent");
          assert.equal(backgroundTask?.childThreadId, child.childThreadId);
          if (outcome === "overlapping") {
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                createdBy: "agent",
                creationSource: "mcp",
                commandId: CommandId.make("command:overlapping-followup"),
                threadId: child.childThreadId,
                senderThreadId: parentThreadId,
                messageId: MessageId.make("message:overlapping-followup"),
                text: "Keep working on another follow-up.",
                dispatchMode: { type: "queue_after_active" },
              }),
            );
          }
          if (outcome === "restarted") {
            const cut = { ...run, status: "cancelled" as const, startedAt: now, completedAt: now };
            yield* eventSink.writeWithEffects({
              commandId: reconcileCommandId("followup-restart-cut"),
              events: [
                testEvents.runUpdated({
                  id: "event:followup-restart-cut",
                  threadId: child.childThreadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: cut,
                }),
              ],
              effects: [
                {
                  id: `effect:restart-continuation:${run.id}`,
                  commandId: reconcileCommandId("followup-restart-cut"),
                  threadId: child.childThreadId,
                  request: { type: "provider-runtime.continue", sourceRunId: run.id },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            assert.isNull(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === run.delegatedTaskId,
              )!.result,
            );
            const continuationMessageId = MessageId.make("message:followup-restart-continuation");
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                createdBy: "agent",
                creationSource: "server",
                commandId: CommandId.make("command:followup-restart-continuation"),
                threadId: child.childThreadId,
                restartContinuationOfRunId: run.id,
                messageId: continuationMessageId,
                text: "Continue where you left off.",
              }),
            );
            const continuation = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((row) => row.userMessageId === continuationMessageId)!;
            assert.equal(continuation.delegatedTaskId, run.delegatedTaskId);
            run = continuation;
          }
          if (outcome === "stopped") {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              threadId: parentThreadId,
              commandId: CommandId.make(`command:followup-stop-${outcome}`),
            });
          }
          if (outcome === "cancelled") {
            // task_cancel reaches the follow-up after its turn ended, while background work runs.
            yield* eventSink.write({
              commandId: reconcileCommandId("followup-waiting"),
              events: [
                testEvents.runUpdated({
                  id: "event:followup-waiting",
                  threadId: child.childThreadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status: "waiting", startedAt: now },
                }),
              ],
            });
            yield* orchestrator.cancelDelegatedTask({
              parentThreadId,
              taskId: run.delegatedTaskId!,
              command: {
                type: "thread.stop",
                commandId: CommandId.make(`cancel-followup-${outcome}`),
                threadId: child.childThreadId,
                stopDelegatedTasks: false,
              },
              stopDescendants: () => Effect.void,
            });
          }
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-finish-${outcome}`),
            events: [
              testEvents.runtimeRequestUpdated({
                id: `event:followup-question-${outcome}`,
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: RuntimeRequestId.make(`request:followup-${outcome}`),
                  nodeId: run.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              }),
              testEvents.runUpdated({
                id: `event:followup-finish-${outcome}`,
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  ...run,
                  status:
                    outcome === "stopped"
                      ? "interrupted"
                      : outcome === "restarted" ||
                          outcome === "overlapping" ||
                          outcome === "after-cancel" ||
                          outcome === "cancelled"
                        ? "completed"
                        : outcome,
                  startedAt: now,
                  completedAt: now,
                },
              }),
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          // Only an interrupted or cancelled follow-up ends its question, even after the original
          // was cancelled.
          const ended =
            outcome === "stopped" || outcome === "interrupted" || outcome === "cancelled";
          const { runtimeRequests } = yield* orchestrator.getThreadProjection(child.childThreadId);
          assert.equal(runtimeRequests[0]?.status, ended ? "resolved" : "pending");
          const finished = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            finished.subagents.find((task) => task.id === child.taskId),
            original,
          );
          const followup = finished.subagents.find((task) => task.id === run.delegatedTaskId)!;
          if (outcome === "overlapping") {
            const later = finished.subagents.find(
              (task) =>
                task.childThreadId === child.childThreadId &&
                task.id !== child.taskId &&
                task.id !== followup.id,
            )!;
            assert.equal(later.status, "pending");
            assert.isNull(later.result);
          }
          assert.equal(
            followup.status,
            outcome === "stopped" || outcome === "cancelled"
              ? "interrupted"
              : outcome === "restarted" || outcome === "overlapping" || outcome === "after-cancel"
                ? "completed"
                : outcome,
          );
          assert.equal(
            followup.completionDelivery?.state,
            outcome === "stopped" || outcome === "cancelled" ? "disposed" : "claimed",
          );
          assert.equal(followup.cancelledRunId, outcome === "cancelled" ? run.id : undefined);
          if (outcome !== "stopped" && outcome !== "cancelled") {
            let wake = yield* requests.take;
            while (
              wake.threadId !== parentThreadId ||
              wake.delegatedCompletion?.messageId === firstWakeMessageId
            ) {
              wake = yield* requests.take;
            }
            assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
            assert.notEqual(wake.delegatedCompletion?.messageId, firstWakeMessageId);
          }
          assert.equal(
            finished.contextTransfers.filter(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === child.childThreadId,
            ).length,
            2,
          );
          yield* orchestrator.recoverDelegatedTasks;
          const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(recovered.contextTransfers.length, finished.contextTransfers.length);
          if (outcome === "completed") {
            const automaticMessageId = MessageId.make("message:followup-automatic-wake");
            yield* orchestrator.dispatch(
              commands.messageDispatch({
                createdBy: "agent",
                creationSource: "server",
                commandId: CommandId.make("command:followup-automatic-wake"),
                threadId: child.childThreadId,
                messageId: automaticMessageId,
                text: "A monitor reported new output.",
                notification: {
                  source: { kind: "monitor" },
                  outcome: "updated",
                  summary: "Monitor updated",
                },
                dispatchMode: { type: "queue_after_active" },
              }),
            );
            const automatic = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((run) => run.userMessageId === automaticMessageId)!;
            assert.isUndefined(automatic.delegatedTaskId);
            yield* eventSink.write({
              commandId: reconcileCommandId("followup-automatic-finished"),
              events: [
                testEvents.runUpdated({
                  id: "event:followup-automatic-finished",
                  threadId: child.childThreadId,
                  runId: automatic.id,
                  occurredAt: now,
                  payload: { ...automatic, status: "completed", startedAt: now, completedAt: now },
                }),
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            const afterAutomatic = yield* orchestrator.getThreadProjection(parentThreadId);
            assert.deepEqual(afterAutomatic.subagents, recovered.subagents);
            assert.equal(afterAutomatic.contextTransfers.length, recovered.contextTransfers.length);
            const control = yield* seedRestartCancelledChild({
              parentThreadId,
              projectId,
              parentRunId,
              rootNodeId,
              name: "followup-control-child",
              completionWake: "always",
              continuationPending: false,
              runStatus: "completed",
              now,
            });
            yield* orchestrator.recoverDelegatedTasks;
            const afterControl = yield* orchestrator.getThreadProjection(parentThreadId);
            assert.equal(
              afterControl.subagents.find((task) => task.id === control.taskId)?.completionDelivery
                ?.state,
              "claimed",
            );
            assert.equal(
              afterControl.contextTransfers.filter(
                (transfer) =>
                  transfer.type === "subagent_result" &&
                  transfer.sourceThreadId === control.childThreadId,
              ).length,
              1,
            );
          }
        }),
    );

    it.effect.each(["open", "settled before arming", "settled before delivery"] as const)(
      "checks the parent's state for a child's usage-limit auto-resume (%s)",
      (parentState) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          const key = parentState.replaceAll(" ", "-");
          const parentThreadId = ThreadId.make(`thread:limit-resume-parent:${key}`);
          const projectId = ProjectId.make(`project:limit-resume:${key}`);
          const parentRunId = RunId.make(`run:limit-resume-parent:${key}`);
          const rootNodeId = NodeId.make(`node:limit-resume-parent:${key}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:limit-resume-seed:${key}`),
            deliveryState: "acknowledged",
            ...(parentState === "open" ? {} : { parentRunStatus: "completed" }),
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `limit-resume-child:${key}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          const childRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
          yield* eventSink.write({
            commandId: reconcileCommandId(`limit-resume-child-limited:${key}`),
            events: [
              testEvents.runUpdated({
                id: `event:limit-resume-child-failed:${key}`,
                threadId: child.childThreadId,
                runId: childRun.id,
                occurredAt: now,
                payload: { ...childRun, status: "failed", completedAt: now },
              }),
              testEvents.turnItemUpdated({
                id: `event:limit-resume-child-error:${key}`,
                occurredAt: now,
                payload: turnItemFixture({
                  id: TurnItemId.make(`turn-item:limit-resume-child-error:${key}`),
                  type: "error",
                  threadId: child.childThreadId,
                  runId: childRun.id,
                  nodeId: childRun.rootNodeId,
                  ordinal: 1,
                  status: "failed",
                  title: "Usage limit reached",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  failure: {
                    class: "usage_limit",
                    message: "Plan limit reached.",
                    code: "usageLimitExceeded",
                    retryable: null,
                    resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                  },
                }),
              }),
            ],
          });
          if (parentState === "open") yield* orchestrator.recoverDelegatedTasks;
          const childShell = Effect.map(orchestrator.getShellSnapshot(), (snapshot) =>
            snapshot.threads.find((thread) => thread.id === child.childThreadId),
          );
          const arm = limitRecoveryCommand((yield* childShell)!, true, DateTime.toEpochMillis(now));
          assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
          const settleParent = orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`command:limit-resume-settle-parent:${key}`),
            threadId: parentThreadId,
          });
          if (parentState === "settled before arming") yield* settleParent;
          yield* orchestrator.autoArmLimitRecovery({
            commandId: arm.commandId,
            threadId: arm.threadId,
            limitRecovery: arm.limitRecovery,
          });
          if (parentState === "settled before arming") {
            assert.isNull((yield* childShell)?.limitRecovery);
            return;
          }
          yield* TestClock.adjust("1 minute");
          const resume = limitRecoveryCommand(
            (yield* childShell)!,
            true,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
          assert(resume?.type === "message.dispatch");
          if (parentState === "settled before delivery") yield* settleParent;
          yield* orchestrator.dispatch(resume);

          const resumed = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
            (run) => run.userMessageId === resume.messageId,
          );
          if (parentState === "settled before delivery") {
            assert.isUndefined(resumed);
            return;
          }
          assert.isDefined(resumed?.delegatedTaskId);
          const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === resumed?.delegatedTaskId,
          );
          assert.equal(followup?.childThreadId, child.childThreadId);
          assert.isNull(followup?.result);
        }),
    );

    it.effect("serializes a recovered child answer with its parent and tracks the follow-up", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:question-answer-parent");
        const projectId = ProjectId.make("project:question-answer");
        const parentRunId = RunId.make("run:question-answer-parent");
        const rootNodeId = NodeId.make("node:question-answer-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:question-answer-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "question-answer-child",
          completionWake: "always",
          continuationPending: false,
          now,
        });
        // The cancelled result is published before anyone answers the question.
        yield* orchestrator.recoverDelegatedTasks;
        assert.isNotNull(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )?.result,
        );
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        )!;
        yield* eventSink.write({
          events: [
            testEvents.runUpdated({
              id: "event:question-answer-parent-completed",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parentRun, status: "completed", completedAt: now },
            }),
          ],
        });
        const requestId = RuntimeRequestId.make("request:question-answer");
        const nodeId = NodeId.make("node:question-answer-request");
        yield* eventSink.write({
          commandId: CommandId.make("command:seed-question-answer"),
          events: [
            testEvents.runtimeRequestUpdated({
              id: "event:question-answer-request",
              threadId: child.childThreadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            }),
            testEvents.turnItemUpdated({
              id: "event:question-answer-item",
              nodeId,
              occurredAt: now,
              payload: turnItemFixture({
                id: TurnItemId.make("turn-item:question-answer"),
                type: "user_input_request",
                threadId: child.childThreadId,
                runId: child.childRunId,
                nodeId,
                ordinal: 0,
                status: "waiting",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                questions: [
                  {
                    id: "color",
                    header: "Color",
                    question: "Which color?",
                    options: [],
                    attachmentsAllowedInMessage: true,
                  },
                ],
              }),
            }),
          ],
        });

        const screenshot = {
          type: "image",
          id: ChatAttachmentId.make("question-answer-child-00000000-0000-4000-8000-000000000001"),
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        } as const;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const parentHeld = yield* Deferred.make<void>();
        const releaseParent = yield* Deferred.make<void>();
        const answerWaiting = yield* Deferred.make<void>();
        const withLock = executor.withLock;
        const parentMutation = yield* withLock(
          parentThreadId,
          Deferred.succeed(parentHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseParent)),
          ),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(parentHeld);
        const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
          key,
          effect,
        ) =>
          key === parentThreadId
            ? Deferred.succeed(answerWaiting, undefined).pipe(Effect.andThen(withLock(key, effect)))
            : withLock(key, effect);
        const spy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
        yield* Effect.gen(function* () {
          const answer = yield* orchestrator
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make("command:question-answer"),
              threadId: child.childThreadId,
              requestId,
              answers: { color: "Blue" },
              attachmentsByQuestionId: { color: [screenshot] },
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Effect.raceFirst(Deferred.await(answerWaiting), Fiber.join(answer));
          const waiting = yield* orchestrator.getThreadProjection(child.childThreadId);
          assert.equal(
            waiting.runtimeRequests.find((row) => row.id === requestId)?.status,
            "pending",
          );
          assert.isFalse((yield* executor.activeKeys).includes(child.childThreadId));
          yield* Deferred.succeed(releaseParent, undefined);
          yield* Fiber.join(parentMutation);
          yield* Fiber.join(answer);
        }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));

        const answered = yield* orchestrator.getThreadProjection(child.childThreadId);
        const answerRun = answered.runs.find(
          (run) => run.userMessageId === MessageId.make(`async-answer:${requestId}`),
        );
        assert.deepEqual(
          answered.messages.find((message) => message.id === answerRun?.userMessageId)?.attachments,
          [screenshot],
        );
        assert.isDefined(answerRun?.delegatedTaskId);
        const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === answerRun?.delegatedTaskId,
        );
        assert.equal(followup?.childThreadId, child.childThreadId);
        assert.isNull(followup?.result);
        assert.isTrue(
          (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks?.some(
            (task) => task.kind === "subagent" && task.childThreadId === child.childThreadId,
          ),
        );
      }),
    );
  },
);

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect.each([
    { name: "releases", key: "", pendingBackgroundTasks: [], released: true },
    {
      name: "keeps while an unawaited background command runs",
      key: "-background",
      pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command" as const }],
      released: false,
    },
  ])(
    "queues a child result without creating a provider history handoff and $name its process",
    ({ key, pendingBackgroundTasks, released }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread:result-message${key}-parent`);
        const projectId = ProjectId.make(`project:result-message${key}`);
        const runId = RunId.make(`run:result-message${key}-parent`);
        const rootNodeId = NodeId.make(`node:result-message${key}-parent`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make(`node:result-message${key}-seed`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: `result-message${key}-child`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const parent = yield* orchestrator.getThreadProjection(threadId);
        const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
        const providerThreadId = ProviderThreadId.make(
          `provider-thread:result-message${key}-child`,
        );
        yield* eventSink.write({
          commandId: CommandId.make(`command:result-message${key}-child-provider`),
          events: [
            {
              id: EventId.make(`event:result-message${key}-child-session`),
              type: "provider-session.attached",
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                id: ProviderSessionId.make(`provider-session:result-message${key}-child`),
                driver,
                providerInstanceId: modelSelection.instanceId,
                status: "ready",
                cwd: "/repo",
                model: modelSelection.model,
                capabilities: {
                  ...CodexProviderCapabilitiesV2,
                  sessions: {
                    ...CodexProviderCapabilitiesV2.sessions,
                    supportsMultipleProviderThreadsPerSession: false,
                  },
                },
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
            },
            testEvents.providerThreadUpdated({
              id: `event:result-message${key}-child-provider`,
              threadId: child.childThreadId,
              occurredAt: now,
              payload: {
                ...parent.providerThreads[0]!,
                id: providerThreadId,
                appThreadId: child.childThreadId,
                pendingBackgroundTasks,
              },
            }),
            testEvents.runUpdated({
              id: `event:result-message${key}-child-run`,
              threadId: child.childThreadId,
              runId: child.childRunId,
              occurredAt: now,
              payload: { ...childProjection.runs[0]!, providerThreadId },
            }),
          ],
        });

        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        const task = recovered.subagents.find((candidate) => candidate.id === child.taskId)!;
        assert.equal(task.status, "completed");
        assert.isNotNull(task.result);
        assert.isEmpty(recovered.contextHandoffs);
        assert.equal(recovered.contextTransfers.length, 1);
        // A one-process-per-thread child releases its process once its result is recorded,
        // unless background work it did not await would die with it.
        assert.equal(
          (yield* orchestrator.getThreadProjection(child.childThreadId)).providerSessions.length,
          released ? 0 : 1,
        );

        const delivery = recovered.runs.find((candidate) => candidate.id === runId)!
          .delegatedCompletion!.delivery!;
        const messageId = delivery.messageId;
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`command:result-message${key}-delivery`),
            threadId,
            messageId,
            text: "Delegated task finished.",
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: runId,
              generation: delivery.generation,
              taskIds: [child.taskId],
            },
          }),
        );
        const queued = yield* orchestrator.getThreadProjection(threadId);
        assert.include(
          queued.messages.find((message) => message.id === messageId)?.text ?? "",
          task.result!,
        );
      }),
  );

  it.effect("holds a restart-cancelled child for its continuation's result", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-parent");
      const projectId = ProjectId.make("project:restart-parent");
      const runId = RunId.make("run:restart-parent");
      const rootNodeId = NodeId.make("node:restart-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = (
        name: string,
        continuationPending: boolean,
        runStatus?: "cancelled" | "completed",
      ) =>
        seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name,
          completionWake: "always",
          continuationPending,
          ...(runStatus === undefined ? {} : { runStatus }),
          now,
        });
      const resumed = yield* child("restart-resumed-child", true);
      const stopped = yield* child("restart-stopped-child", false);
      const backgrounded = yield* child("restart-backgrounded-child", true, "completed");
      const recut = yield* child("restart-recut-child", false);
      const recutContinuationId = RunId.make("run:restart-recut-child:2");
      const recutCommandId = CommandId.make("command:restart-recut-child:reconcile");
      const recutRun = runEvent({
        threadId: recut.childThreadId,
        runId: recutContinuationId,
        ordinal: 2,
        status: "cancelled",
        now,
      });
      yield* eventSink.writeWithEffects({
        commandId: recutCommandId,
        events: [
          {
            ...recutRun,
            payload: {
              ...recutRun.payload,
              startedAt: null,
              restartContinuationOfRunId: recut.childRunId,
            },
          },
        ],
        effects: [
          {
            id: `effect:restart-continuation:${recutContinuationId}`,
            commandId: recutCommandId,
            threadId: recut.childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: recutContinuationId },
          },
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;

      const recovered = yield* orchestrator.getThreadProjection(threadId);
      const task = (id: NodeId) => recovered.subagents.find((row) => row.id === id);
      assert.equal(task(stopped.taskId)?.status, "cancelled");
      assert.equal(task(stopped.taskId)?.completionDelivery?.state, "claimed");
      assert.equal(task(resumed.taskId)?.status, "running");
      assert.isNull(task(resumed.taskId)?.result ?? null);
      assert.equal(task(backgrounded.taskId)?.status, "running");
      assert.isNull(task(backgrounded.taskId)?.result ?? null);
      assert.equal(task(recut.taskId)?.status, "running");
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(recut.childThreadId));
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(resumed.childThreadId));
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
      yield* orchestrator.recoverDelegatedTask(recut.childThreadId, {
        sourceRunId: recut.childRunId,
      });
      const replayed = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(replayed.subagents.find((row) => row.id === recut.taskId)?.status, "running");
      yield* eventSink.write({
        commandId: CommandId.make("command:restart-stopped-child:resumed"),
        events: [
          runEvent({
            threadId: stopped.childThreadId,
            runId: RunId.make("run:restart-stopped-child:2"),
            ordinal: 2,
            status: "running",
            now,
          }),
        ],
      });
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
      assert.isFalse(
        recovered.contextTransfers.some(
          (transfer) => transfer.sourceThreadId === resumed.childThreadId,
        ),
      );

      const afterSequence = yield* eventSink.latestSequence();
      const continuationRunId = RunId.make("run:restart-resumed-child:2");
      yield* eventSink.write({
        commandId: CommandId.make("command:restart-resumed-child:completed"),
        events: [
          testEvents.messageUpdated({
            id: "event:restart-resumed-child:result",
            runId: continuationRunId,
            occurredAt: now,
            payload: messageFixture({
              id: MessageId.make("message:restart-resumed-child:result"),
              threadId: resumed.childThreadId,
              runId: continuationRunId,
              role: "assistant",
              text: "Finished after the restart.",
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
            }),
          }),
          runEvent({
            threadId: resumed.childThreadId,
            runId: continuationRunId,
            ordinal: 2,
            status: "completed",
            now,
          }),
        ],
      });
      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === resumed.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const finished = yield* orchestrator.getThreadProjection(threadId);
      const finishedTask = finished.subagents.find((row) => row.id === resumed.taskId);
      assert.equal(finishedTask?.status, "completed");
      assert.equal(finishedTask?.result, "Finished after the restart.");
    }),
  );

  it.effect("settles a restart-cancelled child whose continuation declines to start", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-declined-parent");
      const projectId = ProjectId.make("project:restart-declined-parent");
      const runId = RunId.make("run:restart-declined-parent");
      const rootNodeId = NodeId.make("node:restart-declined-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-declined-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-declined-child",
        completionWake: "always",
        continuationPending: true,
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");

      yield* continueRestartedRun({
        threadId: child.childThreadId,
        sourceRunId: child.childRunId,
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "cancelled");
      assert.equal(task?.completionDelivery?.state, "claimed");

      // The parent's Stop committed, but the restart cut the effect that stops its children.
      const stoppedChild = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-parent-stopped-child",
        completionWake: "always",
        continuationPending: true,
        now,
      });
      yield* (yield* EventSink.EventSinkV2).write({
        commandId: CommandId.make("command:restart-declined-parent:stop"),
        events: [
          testEvents.turnItemUpdated({
            id: "event:restart-declined-parent:interrupt-request",
            runId,
            nodeId: rootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: TurnItemId.make("turn-item:restart-declined-parent:interrupt-request"),
              type: "run_interrupt_request",
              threadId,
              runId,
              nodeId: rootNodeId,
              ordinal: 90,
              status: "completed",
              title: "Interrupt requested",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              message: "Stopped by user",
            }),
          }),
        ],
      });
      yield* continueRestartedRun({
        threadId: stoppedChild.childThreadId,
        sourceRunId: stoppedChild.childRunId,
      }).pipe(Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })));
      const afterStop = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterStop.subagents.find((row) => row.id === stoppedChild.taskId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(stoppedChild.childThreadId)).runs.map(
          (run) => run.id,
        ),
        [stoppedChild.childRunId],
      );
    }),
  );

  it.effect("reports a child whose monitor the restart cut as interrupted, not completed", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-monitor-parent");
      const projectId = ProjectId.make("project:restart-monitor-parent");
      const runId = RunId.make("run:restart-monitor-parent");
      const rootNodeId = NodeId.make("node:restart-monitor-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-monitor-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-monitor-child",
        completionWake: "always",
        continuationPending: true,
        runStatus: "completed",
        lostWork: [{ kind: "monitor", label: "Gate attempt 9", awaited: true }],
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");

      yield* continueRestartedRun({
        threadId: child.childThreadId,
        sourceRunId: child.childRunId,
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "interrupted");
      assert.equal(task?.result, "Child task ended with status interrupted.");
      assert.equal(task?.completionDelivery?.state, "claimed");
    }),
  );

  // regression: #34401 a parent's Stop killed a child's background build but its task read completed
  it.effect("reports a child its parent's Stop reached as interrupted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const stoppedAt = DateTime.add(now, { seconds: 10 });
      const threadId = ThreadId.make("thread:stop-background-parent");
      const projectId = ProjectId.make("project:stop-background-parent");
      const runId = RunId.make("run:stop-background-parent");
      const rootNodeId = NodeId.make("node:stop-background-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:stop-background-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      // Background launches report their command finished at once; only the roster tracks the work.
      const seedStoppedChild = (name: string, parentStopped: boolean, reachedTurn: boolean) =>
        Effect.gen(function* () {
          const child = yield* seedRestartCancelledChild({
            parentThreadId: threadId,
            projectId,
            parentRunId: runId,
            rootNodeId,
            name,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          const item = {
            threadId: child.childThreadId,
            runId: child.childRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
          };
          const scope = {
            type: "turn-item.updated" as const,
            threadId: child.childThreadId,
            runId: child.childRunId,
            providerInstanceId: modelSelection.instanceId,
          };
          yield* eventSink.write({
            commandId: CommandId.make(`command:${name}:stop`),
            events: [
              {
                ...scope,
                id: EventId.make(`event:${name}:command`),
                occurredAt: now,
                payload: {
                  ...item,
                  id: TurnItemId.make(`turn-item:${name}:command`),
                  type: "command_execution",
                  ordinal: 1,
                  status: "completed",
                  title: "Run build",
                  input: "./build.sh",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
              {
                ...scope,
                id: EventId.make(`event:${name}:interrupt-request`),
                occurredAt: stoppedAt,
                payload: {
                  ...item,
                  id: TurnItemId.make(`turn-item:${name}:interrupt-request`),
                  // Stop interrupting background work names its provider turn; an idle run's marker does not.
                  providerTurnId: reachedTurn ? ProviderTurnId.make(`provider-turn:${name}`) : null,
                  type: "run_interrupt_request",
                  ordinal: 2,
                  status: "completed",
                  title: "Interrupt requested",
                  startedAt: stoppedAt,
                  completedAt: stoppedAt,
                  updatedAt: stoppedAt,
                  message: "Stopped by user",
                },
              },
            ],
          });
          if (parentStopped) {
            const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
              (row) => row.id === child.taskId,
            )!;
            yield* eventSink.write({
              commandId: CommandId.make(`command:${name}:parent-stop`),
              events: [
                testEvents.subagentUpdated({
                  id: `event:${name}:disposed`,
                  threadId,
                  runId,
                  nodeId: task.id,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: stoppedAt,
                  payload: {
                    ...task,
                    completionDelivery: { state: "disposed", observedByRunId: null },
                    updatedAt: stoppedAt,
                  },
                }),
              ],
            });
          }
          return child;
        });
      const cut = yield* seedStoppedChild("stop-background-cut", true, true);
      const idle = yield* seedStoppedChild("stop-background-idle", true, false);
      const finished = yield* seedStoppedChild("stop-background-finished", false, true);

      yield* orchestrator.recoverDelegatedTasks;

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const statusOf = (taskId: NodeId) =>
        settled.subagents.find((row) => row.id === taskId)?.status;
      assert.equal(statusOf(cut.taskId), "interrupted");
      assert.equal(statusOf(idle.taskId), "completed");
      assert.equal(statusOf(finished.taskId), "completed");
    }),
  );

  it.effect("cancelling a task whose child already finished keeps its completed result", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:cancel-finished-parent");
      const projectId = ProjectId.make("project:cancel-finished-parent");
      const runId = RunId.make("run:cancel-finished-parent");
      const rootNodeId = NodeId.make("node:cancel-finished-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:cancel-finished-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      // The child run finished, but its parent row has not been finalized yet.
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "cancel-finished-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const stopReason = "sessionStart hook (user): Plugin guard blocked this session.";
      yield* eventSink.write({
        commandId: CommandId.make("command:cancel-finished-child:stop-reason"),
        events: [
          testEvents.turnItemUpdated({
            id: "event:cancel-finished-child:stop-reason",
            runId: child.childRunId,
            nodeId: rootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: IdAllocator.derive.runSignalTurnItem({
                runId: child.childRunId,
                signal: PROVIDER_STOP_REASON_SIGNAL,
              }),
              type: "system_notice",
              level: "warning",
              threadId: child.childThreadId,
              runId: child.childRunId,
              nodeId: rootNodeId,
              ordinal: 98,
              status: "completed",
              title: "Stopped by the provider",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              message: stopReason,
            }),
          }),
        ],
      });
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId: threadId,
        taskId: child.taskId,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("cancel-finished-child"),
          threadId: child.childThreadId,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (row) => row.id === child.taskId,
      );
      assert.equal(task?.status, "completed");
      assert.equal(
        task?.result,
        `Child task completed without an assistant result.\n\n${stopReason}`,
      );
      assert.isUndefined(task?.cancelledRunId);

      // Codex 0.169 reports a hook-stopped turn as interrupted; its reason is the interrupt result.
      const interrupted = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "cancel-finished-interrupted-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "interrupted",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:cancel-finished-interrupted-child:result"),
        events: [
          testEvents.turnItemUpdated({
            id: "event:cancel-finished-interrupted-child:result",
            runId: interrupted.childRunId,
            nodeId: rootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: IdAllocator.derive.runSignalTurnItem({
                runId: interrupted.childRunId,
                signal: "interrupt-result",
              }),
              type: "run_interrupt_result",
              threadId: interrupted.childThreadId,
              runId: interrupted.childRunId,
              nodeId: rootNodeId,
              ordinal: 98,
              status: "interrupted",
              title: "Interrupted",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              message: stopReason,
            }),
          }),
        ],
      });
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId: threadId,
        taskId: interrupted.taskId,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("cancel-finished-interrupted-child"),
          threadId: interrupted.childThreadId,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      const interruptedTask = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (row) => row.id === interrupted.taskId,
      );
      assert.equal(
        interruptedTask?.result,
        `Child task ended with status interrupted.\n\n${stopReason}`,
      );
    }),
  );

  it.effect("delivers the child's report when a run queued behind it ends without text", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:silent-queued-parent");
      const projectId = ProjectId.make("project:silent-queued-parent");
      const runId = RunId.make("run:silent-queued-parent");
      const rootNodeId = NodeId.make("node:silent-queued-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:silent-queued-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "silent-queued-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:silent-queued-child:queued"),
        events: [
          testEvents.messageUpdated({
            id: "event:silent-queued-child:report",
            runId: child.childRunId,
            occurredAt: now,
            payload: messageFixture({
              id: MessageId.make("message:silent-queued-child:report"),
              threadId: child.childThreadId,
              runId: child.childRunId,
              role: "assistant",
              text: "REPORT-OK",
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
            }),
          }),
          runEvent({
            threadId: child.childThreadId,
            runId: RunId.make("run:silent-queued-child:2"),
            ordinal: 2,
            status: "completed",
            now,
          }),
        ],
      });
      yield* orchestrator.recoverDelegatedTask(child.childThreadId);
      const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (row) => row.id === child.taskId,
      );
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "REPORT-OK");
    }),
  );

  // Running does not prove prompt consumption in Claude; re-offer cut deliveries even when resuming the turn.
  it.effect("re-offers a cut delivery even when a continuation resumes its turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seed = (name: string, continuationPending: boolean) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:${name}`);
          const runId = RunId.make(`run:${name}`);
          const taskId = NodeId.make(`node:${name}-task`);
          const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
          const deliveryRunId = RunId.make(`run:${name}:delivery`);
          yield* seedParentWithTerminalTask({
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            runId,
            rootNodeId: NodeId.make(`node:${name}-root`),
            taskId,
            deliveryState: "claimed",
            completionWake: "always",
            deliveryTaskIds: [taskId],
            now,
          });
          yield* eventSink.writeWithEffects({
            commandId: reconcileCommandId(name),
            events: [
              testEvents.messageUpdated({
                id: `event:${name}:delivery-message`,
                runId: deliveryRunId,
                occurredAt: now,
                payload: messageFixture({
                  id: messageId,
                  threadId,
                  runId: deliveryRunId,
                  text: `Delegated task ${taskId} reached a terminal state.`,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
                }),
              }),
              runEvent({
                threadId,
                runId: deliveryRunId,
                ordinal: 2,
                status: "cancelled",
                now,
                providerThreadId: parentProviderThreadId(threadId),
                userMessageId: messageId,
              }),
            ],
            effects: continuationPending
              ? [
                  {
                    id: `effect:restart-continuation:${deliveryRunId}`,
                    commandId: reconcileCommandId(name),
                    threadId,
                    request: { type: "provider-runtime.continue", sourceRunId: deliveryRunId },
                  },
                ]
              : [],
          });
          return { threadId, runId, taskId };
        });
      const cut = yield* seed("delivery-cut", false);
      const resumed = yield* seed("delivery-resumed", true);

      yield* orchestrator.recoverDelegatedTasks;

      for (const seeded of [cut, resumed]) {
        const projection = yield* orchestrator.getThreadProjection(seeded.threadId);
        assert.deepEqual(
          projection.subagents.find((row) => row.id === seeded.taskId)?.completionDelivery?.state,
          "claimed",
        );
        const delivery = projection.runs.find((row) => row.id === seeded.runId)?.delegatedCompletion
          ?.delivery;
        assert.equal(delivery?.generation, 2);
        assert.deepEqual(delivery?.taskIds, [seeded.taskId]);
      }
    }),
  );

  it.effect("settles a cancelled child whose held wakes wait behind it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:held-wake-parent");
      const projectId = ProjectId.make("project:held-wake-parent");
      const runId = RunId.make("run:held-wake-parent");
      const rootNodeId = NodeId.make("node:held-wake-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:held-wake-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "held-wake-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      const held = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:held-wake-child:2"),
        ordinal: 2,
        status: "queued",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:held-wake-child:held"),
        events: [
          {
            ...held,
            payload: { ...held.payload, startedAt: null, completedAt: null, queueHeld: true },
          },
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;

      const recovered = yield* orchestrator.getThreadProjection(threadId);
      const task = recovered.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "cancelled");
      assert.isNotNull(task?.result ?? null);
      assert.isTrue(
        recovered.contextTransfers.some(
          (transfer) =>
            transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
        ),
      );
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child.childThreadId));
      const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.deepEqual(
        childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
        [
          ["cancelled", false],
          ["queued", true],
        ],
      );
    }),
  );

  it.effect("holding a follow-up during runtime recovery makes its parent task idle", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:held-followup-parent");
      const projectId = ProjectId.make("project:held-followup");
      const runId = RunId.make("run:held-followup-parent");
      const rootNodeId = NodeId.make("node:held-followup-parent");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:held-followup-seed"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "held-followup-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const parent = yield* orchestrator.getThreadProjection(threadId);
      const { structuredResult: _structuredResult, ...original } = parent.subagents.find(
        (task) => task.id === child.taskId,
      )!;
      const taskId = NodeId.make("node:held-followup");
      const held = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:held-followup"),
        ordinal: 2,
        status: "queued",
        now,
      });
      yield* sink.write({
        commandId: reconcileCommandId("held-followup"),
        events: [
          {
            ...held,
            payload: {
              ...held.payload,
              delegatedTaskId: taskId,
              startedAt: null,
              completedAt: null,
              queueHeld: false,
            },
          },
          testEvents.subagentUpdated({
            id: "event:held-followup-task",
            threadId,
            runId,
            nodeId: taskId,
            occurredAt: now,
            payload: {
              ...original,
              id: taskId,
              status: "pending",
              result: null,
              completedAt: null,
              completionDelivery: { state: "pending", observedByRunId: null },
            },
          }),
        ],
      });

      const afterSequence = yield* sink.latestSequence();
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.status === "idle",
        ),
        Stream.take(1),
        Stream.runDrain,
      );

      const recovered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(recovered.subagents.find((task) => task.id === taskId)?.status, "idle");
      const queued = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.at(-1)!;
      assert.equal(queued.status, "queued");
      assert.isTrue(queued.queueHeld);
    }),
  );

  it.effect("settles a child whose provider failure holds its queued wakes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:failed-hold-parent");
      const projectId = ProjectId.make("project:failed-hold-parent");
      const runId = RunId.make("run:failed-hold-parent");
      const rootNodeId = NodeId.make("node:failed-hold-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:failed-hold-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "failed-hold-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      const activeRun = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:2"),
        ordinal: 2,
        status: "running",
        now,
      });
      const queued = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:3"),
        ordinal: 3,
        status: "queued",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:resumed"),
        events: [
          activeRun,
          { ...queued, payload: { ...queued.payload, startedAt: null, completedAt: null } },
        ],
      });
      const afterSequence = yield* eventSink.latestSequence();
      const errorItemId = TurnItemId.make("turn-item:failed-hold-child:error");
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:failed"),
        events: [
          testEvents.turnItemUpdated({
            id: "event:failed-hold-child:error",
            runId: activeRun.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: turnItemFixture({
              id: errorItemId,
              type: "error",
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              ordinal: 1,
              status: "failed",
              title: "Provider failure",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Provider failed.",
                code: "provider_failed",
                retryable: null,
              },
            }),
          }),
          {
            ...activeRun,
            id: EventId.make("event:failed-hold-child:failed"),
            payload: { ...activeRun.payload, status: "failed", completedAt: now },
          },
        ],
      });

      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" && stored.event.payload.id === child.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const recovered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(recovered.subagents.find((row) => row.id === child.taskId)?.status, "failed");
      const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.deepEqual(
        childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
        [
          ["cancelled", false],
          ["failed", false],
          ["queued", true],
        ],
      );
    }),
  );

  it.effect(
    "recovers an unpublished child failure after its completion delivery was disposed",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:unpublished-failure-parent");
        const projectId = ProjectId.make("project:unpublished-failure-parent");
        const runId = RunId.make("run:unpublished-failure-parent");
        const rootNodeId = NodeId.make("node:unpublished-failure-parent-root");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:unpublished-failure-parent-settled"),
          deliveryState: "delivered",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "unpublished-failure-child",
          completionWake: "always",
          continuationPending: false,
          now,
        });
        // Skip the live terminal listener to model a committed failure whose
        // publication was interrupted. task_cancel then disposed its delivery.
        yield* eventSink.write({
          commandId: reconcileCommandId("unpublished-failure"),
          events: [
            runEvent({
              threadId: child.childThreadId,
              runId: child.childRunId,
              ordinal: 1,
              status: "failed",
              now,
            }),
          ],
        });
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:unpublished-failure-dispose"),
          parentThreadId: threadId,
          taskId: child.taskId,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        const task = recovered.subagents.find((row) => row.id === child.taskId);
        assert.equal(task?.status, "failed");
        assert.equal(task?.result, "Child task ended with status failed.");
        assert.equal(task?.completionDelivery?.state, "disposed");
        assert.lengthOf(recovered.runs, 1);
        assert.lengthOf(
          recovered.contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
          1,
        );
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), recovered);
      }),
  );

  it.effect.each([false, true])(
    "wakes the parent for a settled_only result with a running continuation: %s",
    (runningContinuation) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const suffix = runningContinuation ? "running" : "idle";
        const threadId = ThreadId.make(`thread:settled-only-restart-${suffix}`);
        const projectId = ProjectId.make(`project:settled-only-restart-${suffix}`);
        const runId = RunId.make(`run:settled-only-restart-${suffix}`);
        const rootNodeId = NodeId.make(`node:settled-only-restart-root-${suffix}`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make(`node:settled-only-restart-settled-${suffix}`),
          deliveryState: "delivered",
          now,
        });
        yield* eventSink.write({
          commandId: reconcileCommandId(`settled-only-restart-${suffix}`),
          events: [
            runEvent({
              threadId,
              runId,
              ordinal: 1,
              status: "cancelled",
              now,
              providerThreadId: parentProviderThreadId(threadId),
              userMessageId: MessageId.make(`message:seed-user:${threadId}`),
              delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: null },
            }),
            ...(runningContinuation
              ? [
                  runEvent({
                    threadId,
                    runId: RunId.make(`run:settled-only-restart:continuation-${suffix}`),
                    ordinal: 2,
                    status: "running",
                    now,
                    providerThreadId: parentProviderThreadId(threadId),
                  }),
                ]
              : []),
          ],
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: `settled-only-restart-child-${suffix}`,
          completionWake: "settled_only",
          continuationPending: false,
          now,
        });

        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`command:settled-only-late-read-${suffix}`),
          parentThreadId: threadId,
          taskId: child.taskId,
          observedByRunId: null,
        });
        yield* orchestrator.recoverDelegatedTasks;

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          projection.subagents.find((row) => row.id === child.taskId)?.completionDelivery?.state,
          "claimed",
        );
        assert.deepEqual(
          projection.runs.find((row) => row.id === runId)?.delegatedCompletion?.delivery?.taskIds,
          [child.taskId],
        );
      }),
  );

  it.effect.each(["a background command", "a nested subagent"] as const)(
    "finalizes a child whose run ended before %s settled",
    (blocker) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const key = blocker === "a background command" ? "command" : "nested";
        const threadId = ThreadId.make(`late-settle-parent-${key}`);
        const runId = RunId.make(`late-settle-parent-run-${key}`);
        const rootNodeId = NodeId.make(`late-settle-parent-root-${key}`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make(`late-settle-project-${key}`),
          runId,
          rootNodeId,
          taskId: NodeId.make(`late-settle-seed-task-${key}`),
          deliveryState: "acknowledged",
          now,
        });
        // A delegated child with a running task on the parent and a running run of its own.
        const delegate = (name: string) =>
          Effect.gen(function* () {
            const taskId = NodeId.make(`node:late-settle-${key}-${name}`);
            const childThreadId = ThreadId.make(`thread:late-settle-${key}-${name}`);
            const run = runEvent({
              threadId: childThreadId,
              runId: RunId.make(`run:late-settle-${key}-${name}`),
              ordinal: 1,
              status: "running",
              now,
            });
            yield* sink.write({
              events: [
                testEvents.threadCreated({
                  id: `event:late-settle-${key}-${name}:thread`,
                  occurredAt: now,
                  payload: threadFixture({
                    createdBy: "agent",
                    creationSource: "server",
                    id: childThreadId,
                    projectId: ProjectId.make(`late-settle-project-${key}`),
                    title: name,
                    modelSelection,
                    lineage: {
                      parentThreadId: threadId,
                      relationshipToParent: "subagent",
                      rootThreadId: threadId,
                    },
                    forkedFrom: { type: "node", nodeId: taskId },
                    createdAt: now,
                  }),
                }),
                testEvents.subagentUpdated({
                  id: `event:late-settle-${key}-${name}:task`,
                  runId,
                  nodeId: taskId,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  occurredAt: now,
                  payload: subagentFixture({
                    id: taskId,
                    threadId,
                    runId,
                    parentNodeId: rootNodeId,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver,
                    providerInstanceId: modelSelection.instanceId,
                    childThreadId,
                    prompt: `Run ${name}.`,
                    completionWake: "always",
                    status: "running",
                    startedAt: now,
                    updatedAt: now,
                  }),
                }),
                run,
              ],
            });
            return { task: { id: taskId }, childThreadId, run: run.payload };
          });
        const settled = (taskId: NodeId, afterSequence: number) =>
          sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === taskId &&
                stored.event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        const blocked = yield* delegate("blocked");
        const barrier = yield* delegate("barrier");
        const providerThread = providerThreadFixture({
          id: ProviderThreadId.make(`provider-thread:late-settle-child-${key}`),
          driver,
          providerInstanceId: modelSelection.instanceId,
          appThreadId: blocked.childThreadId,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          createdAt: now,
        });
        const nested = subagentFixture({
          id: NodeId.make(`late-settle-nested-${key}`),
          threadId: blocked.childThreadId,
          runId: blocked.run.id,
          parentNodeId: NodeId.make(`late-settle-child-root-${key}`),
          origin: "provider_native" as const,
          createdBy: "agent" as const,
          driver,
          providerInstanceId: modelSelection.instanceId,
          prompt: "Nested work",
          status: "running" as const,
          startedAt: now,
          updatedAt: now,
        });
        const blockerEvent = (open: boolean) =>
          blocker === "a background command"
            ? {
                id: EventId.make(`event:late-settle-roster-${key}-${open}`),
                type: "provider-thread.updated" as const,
                threadId: blocked.childThreadId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: [
                    ...(open
                      ? [{ taskId: "sleep-900", kind: "command" as const, awaited: true as const }]
                      : []),
                    { taskId: "log-watcher", kind: "monitor" as const },
                  ],
                },
              }
            : {
                id: EventId.make(`event:late-settle-nested-${key}-${open}`),
                type: "subagent.updated" as const,
                threadId: blocked.childThreadId,
                runId: blocked.run.id,
                nodeId: nested.id,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: open
                  ? nested
                  : { ...nested, status: "completed" as const, result: "done", completedAt: now },
              };
        const ended = (child: typeof blocked) => ({
          ...runEvent({
            threadId: child.childThreadId,
            runId: child.run.id,
            ordinal: child.run.ordinal,
            status: "completed",
            now,
          }),
          payload: { ...child.run, status: "completed" as const, startedAt: now, completedAt: now },
        });

        const beforeEnd = yield* sink.latestSequence();
        yield* sink.write({ events: [blockerEvent(true)] });
        yield* sink.write({ events: [ended(blocked)] });
        yield* sink.write({ events: [ended(barrier)] });
        // Run updates are handled in order, so the barrier settling means the blocked child's
        // run end was handled too, while its work still ran.
        yield* settled(barrier.task.id, beforeEnd);
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === blocked.task.id,
          )?.status,
          "running",
        );

        const beforeSettle = yield* sink.latestSequence();
        yield* sink.write({ events: [blockerEvent(false)] });
        yield* settled(blocked.task.id, beforeSettle);
        const finished = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === blocked.task.id,
        );
        assert.equal(finished?.status, "completed");
        assert.notEqual(finished?.completionDelivery?.state, "disposed");
      }),
  );
});

describe("ad hoc wake groups and execution timeouts", () => {
  const setupWithWorkspace = Effect.fnUntraced(function* (workspaceRoot?: string) {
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
    const delegate = (command: ReturnType<typeof request>) =>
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

  const setup = setupWithWorkspace();

  it.effect.each(["admission", "settlement"] as const)(
    "serializes last settlement with %s first",
    (first) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          projection,
          parentThreadId,
          parentRunId,
          request,
          delegate,
          setChildRun,
          settle,
          group,
        } = yield* setup;
        const member = yield* delegate(request("first"));
        const child = member.childThreadId!;
        const runId = yield* setChildRun(child, "completed");
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();
        const withLock = executor.withLock;
        let lockRequests = 0;
        const observeLock: typeof withLock = (key, effect) => {
          if (key !== parentThreadId) return withLock(key, effect);
          return Effect.suspend(() => {
            lockRequests += 1;
            return lockRequests === 1
              ? withLock(
                  key,
                  Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(effect),
                  ),
                )
              : Deferred.succeed(secondEntered, undefined).pipe(
                  Effect.andThen(withLock(key, effect)),
                );
          });
        };
        const spy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
        const admit = orchestrator.dispatch(request("second")).pipe(Effect.exit);
        const finish = settle(child, runId).pipe(Effect.exit);
        yield* Effect.gen(function* () {
          const winner = yield* (
            first === "admission" ? Effect.asVoid(admit) : Effect.asVoid(finish)
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(entered);
          const loser = yield* (
            first === "admission" ? Effect.asVoid(finish) : Effect.asVoid(admit)
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(secondEntered);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(winner);
          yield* Fiber.join(loser);
        }).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
        if (first === "admission") {
          const row = yield* group;
          assert.equal(row?.state, "open");
          assert.equal(row?.member_count, 2);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const second = parent.subagents.find(
            (task) => task.wakeGroup === "Batch" && task.id !== member.id,
          )!;
          yield* settle(
            second.childThreadId!,
            yield* setChildRun(second.childThreadId!, "completed"),
          );
        } else {
          assert.equal((yield* group)?.member_count, 1);
          const rejected = yield* orchestrator.dispatch(request("after-close")).pipe(Effect.flip);
          assert.propertyVal(rejected, "cause", WakeGroups.wakeGroupAdmissionError);
        }
        const row = yield* group;
        assert.equal(row?.state, "settled_notice_owed");
        const reservation = (yield* projection.getRun(parentThreadId, parentRunId))
          ?.delegatedCompletion?.delivery;
        assert.equal(reservation?.waveNotice?.id, row?.settled_notice_id);
        assert.include(reservation?.waveNotice?.text, member.id);
        const replay = yield* orchestrator.replayDelegatedTaskRequest(
          parentThreadId,
          request("first").commandId,
        );
        assert.isTrue(replay?.replayed);
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(
          (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion?.delivery,
          reservation,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caps membership and keeps stopped groups closed across recovery", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        groups,
        group,
        parentThreadId,
        request,
        setChildRun,
        settle,
        delegate,
      } = yield* setup;
      const tasks = yield* Effect.forEach(
        Array.from({ length: WakeGroups.MAX_WAKE_GROUP_MEMBERS }, (_, index) => index),
        (index) => delegate(request(`member-${index}`)),
      );
      const overflow = yield* orchestrator.dispatch(request("overflow")).pipe(Effect.flip);
      assert.propertyVal(overflow, "cause", WakeGroups.wakeGroupAdmissionError);
      assert.equal((yield* group)?.member_count, WakeGroups.MAX_WAKE_GROUP_MEMBERS);
      assert.isTrue(yield* groups.hasOutstandingWakeGroup(parentThreadId));
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:group:stop"),
        threadId: parentThreadId,
      });
      const first = tasks[0]!.childThreadId!;
      yield* settle(first, yield* setChildRun(first, "completed"));
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* group)?.state, "disposed");
      assert.isFalse(yield* groups.hasOutstandingWakeGroup(parentThreadId));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["live settlement", "startup recovery"] as const)(
    "settles a rolled-back last group member once through %s",
    (mode) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          projection,
          parentThreadId,
          parentRunId,
          group,
          request,
          delegate,
          setChildRun,
          settle,
        } = yield* setup;
        const first = (yield* delegate(request("finished-first"))).childThreadId!;
        const last = yield* delegate(request("rolled-back-last"));
        yield* settle(first, yield* setChildRun(first, "completed"));
        assert.equal((yield* group)?.state, "open");
        const child = last.childThreadId!;
        const runId = yield* setChildRun(child, "rolled_back");
        if (mode === "live settlement") yield* settle(child, runId);
        else yield* orchestrator.recoverDelegatedTasks;
        const owner = yield* projection.getRun(parentThreadId, parentRunId);
        const notice = owner?.delegatedCompletion?.delivery?.waveNotice;
        assert.equal(notice?.wakeGroup, "Batch");
        assert.include(notice?.text, '"status":"interrupted"');
        assert.include(notice?.text, last.id);
        assert.equal((yield* group)?.state, "settled_notice_owed");
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* projection.getRun(parentThreadId, parentRunId);
        assert.deepEqual(recovered?.delegatedCompletion, owner?.delegatedCompletion);
        assert.deepEqual(recovered?.delegatedCompletion?.pendingWaveNotices, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["open", "settled_notice_owed"] as const)(
    "plain run interrupt disposes a %s nested group and releases its owner",
    (state) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          projection,
          parentThreadId,
          groups,
          request,
          delegate,
          setChildRun,
          settle,
        } = yield* setup;
        const owner = yield* delegate(request("interrupted-owner", "Outer"));
        const ownerThreadId = owner.childThreadId!;
        const ownerRunId = yield* setChildRun(ownerThreadId, "running");
        const ownerRun = (yield* projection.getRun(ownerThreadId, ownerRunId))!;
        const member = yield* delegate({
          ...request("nested-member"),
          parentThreadId: ownerThreadId,
          parentRunId: ownerRunId,
          parentNodeId: ownerRun.rootNodeId!,
        });
        const child = member.childThreadId!;
        if (state === "settled_notice_owed")
          yield* settle(child, yield* setChildRun(child, "completed"));
        const group = groups.get(ownerThreadId, ownerRunId, "Batch");
        assert.equal((yield* group)?.state, state);

        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:interrupt:nested-group-owner"),
          threadId: ownerThreadId,
          runId: ownerRunId,
        });
        assert.equal((yield* group)?.state, "disposed");
        assert.isFalse(yield* groups.hasOutstandingWakeGroup(ownerThreadId));
        if (state === "open") yield* settle(child, yield* setChildRun(child, "completed"));
        yield* settle(ownerThreadId, ownerRunId);
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal((yield* group)?.state, "disposed");
        const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
        assert.equal(subagents.find((row) => row.id === owner.id)?.status, "interrupted");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles a cancelled queued aggregate wake and advances to the next group", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        projection,
        parentThreadId,
        parentRunId,
        group,
        groups,
        request,
        delegate,
        setChildRun,
        settle,
      } = yield* setup;
      const first = (yield* delegate(request("queued-aggregate"))).childThreadId!;
      const second = (yield* delegate(request("next-aggregate", "Next"))).childThreadId!;
      yield* settle(first, yield* setChildRun(first, "completed"));
      yield* settle(second, yield* setChildRun(second, "completed"));
      const reservation = (yield* projection.getRun(parentThreadId, parentRunId))!
        .delegatedCompletion!.delivery!;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:aggregate:queue"),
          threadId: parentThreadId,
          messageId: reservation.messageId,
          text: reservation.waveNotice!.text,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId, generation: reservation.generation, taskIds: [] },
        }),
      );
      const { runs } = yield* orchestrator.getThreadRecords(parentThreadId, ["runs"]);
      const queued = runs.find((run) => run.userMessageId === reservation.messageId)!;
      assert.equal(queued.status, "queued");
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("command:aggregate:cancel"),
        threadId: parentThreadId,
        runId: queued.id,
      });
      assert.equal((yield* group)?.state, "disposed");
      yield* orchestrator.recoverDelegatedTask(parentThreadId, { completedRunId: queued.id });
      yield* orchestrator.recoverDelegatedTasks;
      const next = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion;
      assert.equal(next?.disposition, "open");
      assert.equal(next?.delivery?.waveNotice?.wakeGroup, "Next");
      assert.deepEqual(next?.pendingWaveNotices, []);
      assert.equal(
        (yield* groups.get(parentThreadId, parentRunId, "Next"))?.state,
        "settled_notice_owed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers one reservation and allows the same group name on a new run", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        projection,
        groups,
        group,
        parentThreadId,
        parentRunId,
        request,
        delegate,
        setChildRun,
        settle,
      } = yield* setup;
      const member = yield* delegate(request("original"));
      const child = member.childThreadId!;
      yield* settle(child, yield* setChildRun(child, "completed"));
      const run = (yield* projection.getRun(parentThreadId, parentRunId))!;
      const reservation = run.delegatedCompletion!.delivery!;
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:group:deliver"),
          threadId: parentThreadId,
          messageId: reservation.messageId,
          text: reservation.waveNotice!.text,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId, generation: reservation.generation, taskIds: [] },
        }),
      );
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("command:group:accept"),
        threadId: parentThreadId,
        messageId: reservation.messageId,
      });
      assert.equal((yield* group)?.state, "settled_delivered");
      assert.isFalse(yield* groups.hasOutstandingWakeGroup(parentThreadId));
      yield* orchestrator.recoverDelegatedTasks;
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(
        parent.messages.filter((message) => message.id === reservation.messageId).length,
        1,
      );
      assert.isNull(parent.runs.find((row) => row.id === run.id)?.delegatedCompletion?.delivery);
      const nextRun = parent.runs.find((row) => row.userMessageId === reservation.messageId)!;
      yield* sink.write({
        events: [
          testEvents.runUpdated({
            id: "event:new-group-owner",
            threadId: parentThreadId,
            runId: nextRun.id,
            occurredAt: yield* DateTime.now,
            payload: { ...nextRun, status: "running" },
          }),
        ],
      });
      yield* delegate({
        ...request("reused"),
        parentRunId: nextRun.id,
        parentNodeId: nextRun.rootNodeId!,
      });
      assert.equal((yield* groups.get(parentThreadId, nextRun.id, "Batch"))?.state, "open");
      assert.equal((yield* group)?.state, "settled_delivered");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts a task cancellation in the barrier while preserving the aggregate wake", () =>
    Effect.gen(function* () {
      const { orchestrator, parentThreadId, request, delegate, setChildRun, settle, group } =
        yield* setup;
      const cancelled = yield* delegate(request("cancel"));
      const survivor = yield* delegate(request("survivor"));
      const child = cancelled.childThreadId!;
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: cancelled.id,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("command:group:cancel-one"),
          threadId: child,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      yield* settle(child, yield* setChildRun(child, "interrupted"));
      const first = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === cancelled.id,
      );
      assert.equal(first?.completionDelivery?.state, "disposed");
      assert.equal((yield* group)?.state, "open");
      const next = survivor.childThreadId!;
      yield* settle(next, yield* setChildRun(next, "completed"));
      assert.equal((yield* group)?.state, "settled_notice_owed");
      const notice = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]
        ?.delegatedCompletion?.delivery?.waveNotice;
      assert.include(notice?.text, cancelled.id);
      assert.include(notice?.text, survivor.id);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops the timer during worktree finalization and waits to settle the group", () =>
    Effect.gen(function* () {
      const { orchestrator, sink, timeouts, request, delegate, setChildRun, settle, group } =
        yield* setup;
      const member = yield* delegate(request("worktree", "Batch", 1000));
      const child = member.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      yield* TestClock.adjust(100);
      yield* setChildRun(child, "completed");
      const { runs, nodes } = yield* orchestrator.getThreadRecords(child, ["runs", "nodes"]);
      const run = runs[0]!;
      const now = yield* DateTime.now;
      const effectId = `effect:run.finalize:${runId}`;
      yield* sink.writeWithEffects({
        commandId: reconcileCommandId("worktree-finalization"),
        events: [
          testEvents.runUpdated({
            id: "event:worktree-finalization",
            threadId: child,
            runId,
            occurredAt: now,
            payload: {
              ...run,
              workspacePreparation: { type: "worktree", baseRef: "main" },
            },
          }),
        ],
        effects: [
          {
            id: effectId,
            commandId: CommandId.make("command:worktree-finalization"),
            threadId: child,
            request: {
              type: "run.finalize",
              runId,
              scopeId: nodes.find((node) => node.checkpointScopeId !== null)!.checkpointScopeId!,
            },
          },
        ],
      });
      yield* settle(child, runId);
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.equal((yield* group)?.state, "open");
      yield* sink.write({
        events: [
          {
            type: "run.workspace-artifact.updated",
            id: EventId.make("event:worktree-finalized"),
            threadId: child,
            runId,
            occurredAt: now,
            payload: {
              runId,
              workspace: { status: "unavailable", reason: "Test finalization completed." },
            },
          },
        ],
      });
      yield* settle(child, runId);
      assert.equal((yield* group)?.state, "settled_notice_owed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "finishes a committed timeout claim during recovery and reserves one group notice",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          parentThreadId,
          parentRunId,
          projection,
          timeouts,
          group,
          request,
          delegate,
          setChildRun,
        } = yield* setup;
        const task = yield* delegate(request("timed", "Batch", 1_000));
        assert.deepEqual(yield* timeouts.deadlines, []);
        const child = task.childThreadId!;
        yield* setChildRun(child, "running");
        const [deadline] = yield* timeouts.deadlines;
        assert.isDefined(deadline);
        yield* TestClock.adjust(999);
        assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* TestClock.adjust(1);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* setChildRun(child, "completed");
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal((yield* group)?.state, "open");
        yield* orchestrator.startTaskTimeouts;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const finished = parent.subagents.find((row) => row.id === task.id);
        assert.equal(finished?.status, "cancelled");
        assert.equal(finished?.cancellationReason, "execution_timeout");
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.equal((yield* group)?.state, "settled_notice_owed");
        const notice = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion
          ?.delivery?.waveNotice;
        assert.include(notice?.text, '"cancellationReason":"execution_timeout"');
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles the claimed attempt without interrupting a replacement run", () =>
    Effect.gen(function* () {
      const { orchestrator, projection, timeouts, parentThreadId, request, delegate, setChildRun } =
        yield* setup;
      const task = yield* delegate(request("replaced", "Batch", 1_000));
      const child = task.childThreadId!;
      const original = yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      const messageId = MessageId.make("message:replacement-after-timeout");
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:replacement-after-timeout"),
          threadId: child,
          messageId,
          text: "Follow up after the original turn",
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      const replacement = runs.find((row) => row.userMessageId === messageId)!;
      assert.equal(replacement.status, "queued");
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));

      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const withLock = executor.withLock;
      let pauseOnce = true;
      const pauseChildLock: typeof withLock = (key, effect) => {
        if (key !== child || !pauseOnce) return withLock(key, effect);
        pauseOnce = false;
        return Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(withLock(key, effect)),
        );
      };
      const lock = vi.spyOn(executor, "withLock").mockImplementation(pauseChildLock);
      yield* Effect.addFinalizer(() => Effect.sync(() => lock.mockRestore()));
      const recovery = yield* orchestrator.startTaskTimeouts.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(entered);
      yield* setChildRun(child, "completed", original);
      yield* orchestrator.resumeQueuedRun(child);
      yield* setChildRun(child, "running", replacement.id);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(recovery);
      assert.equal((yield* projection.getRun(child, replacement.id))?.status, "running");
      assert.isFalse(yield* projection.hasRunInterruptRequest(child, replacement.id));
      assert.deepEqual(yield* timeouts.claimed, []);
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.deepInclude(
        subagents.find((row) => row.id === task.id),
        {
          status: "cancelled",
          cancelledRunId: original,
          cancellationReason: "execution_timeout",
        },
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retries a transient finish failure after a live SQLite timeout claim", () =>
    Effect.gen(function* () {
      const { orchestrator, sink, timeouts, parentThreadId, request, delegate, setChildRun } =
        yield* setup;
      const task = yield* delegate(request("retry", "Batch", 1_000));
      const child = task.childThreadId!;
      yield* orchestrator.startTaskTimeouts;
      yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      const commandId = `command:system:execution-timeout:${task.id}:${deadline!.attempt_id}`;
      const attempts: Array<string> = [];
      const commitCommand = sink.commitCommand;
      const commit = vi.spyOn(sink, "commitCommand").mockImplementation((input) => {
        if (input.commandId !== commandId) return commitCommand(input);
        return Effect.gen(function* () {
          assert.isTrue(yield* timeouts.isClaimed(task.id).pipe(Effect.orDie));
          attempts.push(input.commandId);
          if (attempts.length <= 8)
            return yield* new EventSink.EventSinkWriteError({
              eventCount: input.events.length,
              commandId: input.commandId,
              cause: "Transient finish failure",
            });
          return yield* commitCommand(input);
        });
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => commit.mockRestore()));
      yield* TestClock.adjust(1_000);
      assert.deepEqual(attempts, [commandId]);
      assert.isTrue(yield* timeouts.isClaimed(task.id));
      yield* TestClock.adjust(99);
      assert.deepEqual(attempts, [commandId]);
      yield* TestClock.adjust(1);
      assert.deepEqual(attempts, [commandId, commandId]);
      assert.isTrue(yield* timeouts.isClaimed(task.id));
      // 7 more exponential retries: 200 + 400 + 800 + 1600 + 3200 + 6400 + 12800 = 25,400 ms.
      for (const delay of [200, 400, 800, 1_600, 3_200, 6_400, 12_800]) {
        yield* TestClock.adjust(delay);
      }
      assert.lengthOf(attempts, 9);
      assert.isTrue(attempts.every((id) => id === commandId));
      assert.deepEqual(yield* timeouts.claimed, []);
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.deepInclude(
        subagents.find((row) => row.id === task.id),
        {
          status: "cancelled",
          cancellationReason: "execution_timeout",
        },
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fires the scoped timer at the exact deadline and does not reset on run activity", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        parentThreadId,
        sink,
        timeouts,
        request,
        delegate,
        setChildRun,
        settle,
      } = yield* setup;
      const task = yield* delegate(request("clock", "Batch", 1_000));
      yield* orchestrator.startTaskTimeouts;
      const child = task.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      const original = yield* timeouts.deadlines;
      yield* TestClock.adjust(800);
      const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
      yield* sink.write({
        events: [
          testEvents.runUpdated({
            id: "event:active-child",
            threadId: child,
            runId,
            occurredAt: yield* DateTime.now,
            payload: runs[0]!,
          }),
        ],
      });
      yield* TestClock.adjust(199);
      assert.deepEqual(yield* timeouts.deadlines, original);
      assert.deepEqual(yield* timeouts.claimed, []);
      const sequence = yield* sink.latestSequence({ threadId: parentThreadId });
      yield* TestClock.adjust(1);
      const marker = yield* sink
        .stream({
          afterSequence: sequence,
          threadId: parentThreadId,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === task.id &&
              event.payload.cancellationReason === "execution_timeout",
          ),
          Stream.runHead,
        );
      assert.equal(marker._tag, "Some");
      yield* settle(child, yield* setChildRun(child, "interrupted"));
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.equal(subagents.find((row) => row.id === task.id)?.status, "cancelled");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      name: "pauses a resumable timed-out task and grants a fresh budget on explicit resume",
      manual: false,
    },
    {
      name: "allows manual child Resume during a timeout pause without attaching an attempt or spending a continuation",
      manual: true,
    },
  ])("$name", ({ manual }) =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        group,
        parentThreadId,
        request,
        delegate,
        setChildRun,
        settle,
        timeouts,
      } = yield* setup;
      const task = yield* delegate(request("timeout-pause-resume", "Batch", 1_000));
      yield* orchestrator.startTaskTimeouts;
      const child = task.childThreadId!;
      const run1 = yield* setChildRun(child, "running");
      const {
        runs: initialRuns,
        attempts: initialAttempts,
        providerThreads,
      } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
      const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
      const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
      const nativeId = "native:timeout-pause-resume";
      yield* sink.write({
        events: [
          testEvents.providerThreadUpdated({
            id: "event:timeout-pause-resume:provider",
            threadId: child,
            occurredAt: yield* DateTime.now,
            payload: { ...session, nativeThreadRef: { driver, nativeId, strength: "strong" } },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make("event:timeout-pause-resume:started-modes"),
            threadId: child,
            runId: run1,
            occurredAt: yield* DateTime.now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ],
      });

      const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
      yield* TestClock.adjust(1_000);
      const marker = yield* sink
        .stream({
          afterSequence: beforeTimeout,
          threadId: parentThreadId,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === task.id &&
              event.payload.cancellationReason === "execution_timeout",
          ),
          Stream.runHead,
        );
      assert.equal(marker._tag, "Some");

      yield* settle(child, yield* setChildRun(child, "interrupted", run1));
      const afterPause = yield* orchestrator.getThreadProjection(parentThreadId);
      const paused = afterPause.subagents.find((row) => row.id === task.id)!;
      assert.equal(paused.status, "waiting");
      assert.equal(paused.workState, "paused");
      assert.isFalse(paused.autoResumePending);
      assert.isUndefined(paused.cancelledRunId);
      assert.isUndefined(paused.cancellationReason);
      assert.deepInclude(paused.pause, {
        sourceRunId: run1,
        reason: "execution_timeout",
        requiredNativeSessionId: nativeId,
        canContinueInSession: true,
        remainingContinuations: 3,
      });
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.deepEqual(yield* timeouts.claimed, []);
      assert.equal((yield* group)?.state, "open");
      const pauseNotices = afterPause.messages.filter((message) =>
        message.text.startsWith("A delegated task paused."),
      );
      assert.lengthOf(pauseNotices, 1);
      assert.include(pauseNotices[0]!.text, '"reason":"execution_timeout"');

      // Time spent paused does not trigger another timeout.
      yield* TestClock.adjust(10_000);
      assert.deepEqual(yield* timeouts.claimed, []);

      if (manual) {
        const messageId = MessageId.make("message:timeout-pause-resume:manual");
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-pause-resume:manual"),
            threadId: child,
            messageId,
            text: "",
            manualContinuationOfRunId: run1,
          }),
        );
        const manualRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        assert.equal(manualRun.manualContinuationOfRunId, run1);
        yield* setChildRun(child, "running", manualRun.id);
        const sql = yield* SqlClient.SqlClient;
        const [timer] = yield* sql<{ attempt_id: string | null; remaining_ms: number }>`
            SELECT attempt_id, remaining_ms FROM orchestration_v2_projection_task_timeouts
            WHERE task_id = ${task.id}
          `;
        assert.deepEqual(timer, { attempt_id: null, remaining_ms: 0 });
        assert.deepEqual(yield* timeouts.deadlines, []);
        yield* settle(child, yield* setChildRun(child, "completed", manualRun.id));
        const afterManual = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id);
        assert.equal(afterManual?.workState, "paused");
        assert.deepEqual(afterManual?.pause, paused.pause);
      }

      yield* orchestrator.dispatch({
        type: "thread.delegatedTask.resume",
        commandId: CommandId.make("command:timeout-pause-resume:continue"),
        threadId: parentThreadId,
        taskId: task.id,
        expectedSourceRunId: run1,
      });
      const resumedRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
        (run) => run.turnLimitContinuationOfRunId === run1,
      )!;
      yield* setChildRun(child, "running", resumedRun.id);
      const [freshDeadline] = yield* timeouts.deadlines;
      const expectedDeadline = DateTime.toEpochMillis(yield* DateTime.now) + 1_000;
      assert.equal(freshDeadline?.timeout_at, expectedDeadline);

      // Unrelated subagent updates while running must not refill the fresh budget.
      yield* TestClock.adjust(400);
      const runningTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      yield* sink.write({
        events: [
          {
            type: "subagent.updated",
            id: EventId.make("event:timeout-pause-resume:progress"),
            threadId: parentThreadId,
            occurredAt: yield* DateTime.now,
            payload: { ...runningTask, updatedAt: yield* DateTime.now },
          },
        ],
      });
      const [unchangedDeadline] = yield* timeouts.deadlines;
      assert.equal(unchangedDeadline?.timeout_at, expectedDeadline);

      yield* settle(child, yield* setChildRun(child, "completed", resumedRun.id));
      const completed = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      assert.equal(completed.status, "completed");
      assert.isUndefined(completed.cancellationReason);
      assert.isUndefined(completed.pause);
      assert.equal((yield* group)?.state, "settled_notice_owed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "re-arms execution timeouts across continuations and settles as timed out when continuations run out",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          projection,
          group,
          parentThreadId,
          parentRunId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-exhaust", "Batch", 1_000));
        yield* orchestrator.startTaskTimeouts;
        const child = task.childThreadId!;
        let activeRunId = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-exhaust:provider",
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: {
                ...session,
                nativeThreadRef: { driver, nativeId: "native:timeout-exhaust", strength: "strong" },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-exhaust:started-modes"),
              threadId: child,
              runId: activeRunId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        const expireRun = Effect.fnUntraced(function* (runId: RunId) {
          const before = yield* sink.latestSequence({ threadId: parentThreadId });
          yield* TestClock.adjust(1_000);
          const marker = yield* sink
            .stream({
              afterSequence: before,
              threadId: parentThreadId,
              eventType: "subagent.updated",
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "subagent.updated" &&
                  event.payload.id === task.id &&
                  event.payload.cancellationReason === "execution_timeout",
              ),
              Stream.runHead,
            );
          assert.equal(marker._tag, "Some");
          yield* settle(child, yield* setChildRun(child, "interrupted", runId));
        });

        for (const expectedRemaining of [3, 2, 1] as const) {
          yield* expireRun(activeRunId);
          const paused = (yield* orchestrator.getThreadRecords(parentThreadId, [
            "subagents",
          ])).subagents.find((row) => row.id === task.id)!;
          assert.equal(paused.workState, "paused");
          assert.equal(paused.pause?.reason, "execution_timeout");
          assert.equal(paused.pause?.remainingContinuations, expectedRemaining);
          yield* orchestrator.dispatch({
            type: "thread.delegatedTask.resume",
            commandId: CommandId.make(`command:timeout-exhaust:resume:${expectedRemaining}`),
            threadId: parentThreadId,
            taskId: task.id,
            expectedSourceRunId: activeRunId,
          });
          const nextRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.toSorted(
            (a, b) => b.ordinal - a.ordinal,
          )[0]!;
          assert.notEqual(nextRun.id, activeRunId);
          activeRunId = yield* setChildRun(child, "running", nextRun.id);
          const [deadline] = yield* timeouts.deadlines;
          assert.equal(deadline?.timeout_at, DateTime.toEpochMillis(yield* DateTime.now) + 1_000);
        }

        // With 0 continuations remaining, the next timeout settles terminally as cancelled.
        yield* expireRun(activeRunId);
        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.cancellationReason, "execution_timeout");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
        assert.deepEqual(yield* timeouts.deadlines, []);
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.equal((yield* group)?.state, "settled_notice_owed");
        const notice = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion
          ?.delivery?.waveNotice;
        assert.include(notice?.text, '"cancellationReason":"execution_timeout"');
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["subagent.stop", "task_cancel"] as const)(
    "preserves execution_timeout cancellationReason without waking parent when stopping a timeout-paused task via %s",
    (mode) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          parentRunId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request(`timeout-stop-${mode}`, undefined, 1_000));
        yield* orchestrator.startTaskTimeouts;
        const child = task.childThreadId!;
        const runId = yield* setChildRun(child, "running");
        const { runs: initialRuns, providerThreads } = yield* orchestrator.getThreadRecords(child, [
          "runs",
          "providerThreads",
        ]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: `event:timeout-stop-${mode}:provider`,
              threadId: child,
              occurredAt: yield* DateTime.now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: `native:timeout-stop-${mode}`,
                  strength: "strong",
                },
              },
            }),
          ],
        });

        const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
        yield* TestClock.adjust(1_000);
        yield* sink
          .stream({
            afterSequence: beforeTimeout,
            threadId: parentThreadId,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === task.id &&
                event.payload.cancellationReason === "execution_timeout",
            ),
            Stream.runHead,
          );
        yield* settle(child, yield* setChildRun(child, "interrupted", runId));
        const pausedBeforeStop = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(pausedBeforeStop.workState, "paused");
        assert.equal(pausedBeforeStop.pause?.reason, "execution_timeout");

        const messageCountBeforeStop = (yield* orchestrator.getThreadProjection(parentThreadId))
          .messages.length;
        if (mode === "subagent.stop") {
          yield* orchestrator.dispatch({
            type: "subagent.stop",
            commandId: CommandId.make(`command:timeout-stop:${mode}`),
            threadId: parentThreadId,
            runId: parentRunId,
            subagentId: task.id,
          });
        } else {
          yield* orchestrator.cancelDelegatedTask({
            parentThreadId,
            taskId: task.id,
            command: {
              type: "thread.stop",
              commandId: CommandId.make(`command:timeout-stop:${mode}`),
              threadId: child,
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          });
        }

        const parentAfterStop = yield* orchestrator.getThreadProjection(parentThreadId);
        const stopped = parentAfterStop.subagents.find((row) => row.id === task.id)!;
        assert.equal(stopped.status, "cancelled");
        assert.equal(stopped.cancellationReason, "execution_timeout");
        assert.isUndefined(stopped.workState);
        assert.isUndefined(stopped.pause);
        assert.equal(stopped.completionDelivery?.state, "disposed");
        assert.deepEqual(yield* timeouts.deadlines, []);
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.equal(parentAfterStop.messages.length, messageCountBeforeStop);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "rejects automatic restart continuation after a crash between timeout claim and Stop marker",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          projection,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-crash-restart", "Batch", 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-crash-restart:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-crash-restart",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-crash-restart:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        // Commit the timeout claim and simulate a crash before finishTimeoutClaim writes Stop.
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        const crashedAt = yield* DateTime.now;
        const crashedRun = (yield* projection.getRun(child, run1))!;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:timeout-crash-restart:recovered-run",
              threadId: child,
              runId: run1,
              occurredAt: crashedAt,
              payload: { ...crashedRun, status: "cancelled", completedAt: crashedAt },
            }),
          ],
        });

        // Before startTaskTimeouts finishes the claim, automatic restart must still be rejected.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-crash-restart:before-pause"),
            threadId: child,
            messageId: MessageId.make("message:timeout-crash-restart:before-pause"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: run1,
          }),
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);

        // Timeout recovery finishes the claim and pauses the task without writing a child interrupt.
        yield* orchestrator.startTaskTimeouts;
        const pausedTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(pausedTask.workState, "paused");
        assert.equal(pausedTask.pause?.reason, "execution_timeout");
        assert.isFalse(pausedTask.autoResumePending);
        assert.isFalse(yield* projection.hasRunInterruptRequest(child, run1));

        // Both restartStopRequested and the dispatch-locked handler reject automatic restart.
        const childProjection = yield* orchestrator.getThreadProjection(child);
        assert.isTrue(
          yield* restartStopRequested(
            orchestrator.getThreadRecords,
            orchestrator.isTaskTimeoutClaimed,
            childProjection.thread,
            childProjection.runs[0]!,
          ),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-crash-restart:after-pause"),
            threadId: child,
            messageId: MessageId.make("message:timeout-crash-restart:after-pause"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: run1,
          }),
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);

        // Stopping a crash-recovered paused task preserves cancelledRunId so stale restart work stays blocked.
        yield* orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("command:timeout-crash-restart:stop-paused"),
          threadId: parentThreadId,
          runId: pausedTask.runId!,
          subagentId: task.id,
        });
        const stoppedTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(stoppedTask.status, "cancelled");
        assert.equal(stoppedTask.cancelledRunId, run1);
        assert.equal(stoppedTask.cancellationReason, "execution_timeout");
        assert.isTrue(
          yield* restartStopRequested(
            orchestrator.getThreadRecords,
            orchestrator.isTaskTimeoutClaimed,
            childProjection.thread,
            childProjection.runs[0]!,
            childProjection.runs,
          ),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-crash-restart:after-stop"),
            threadId: child,
            messageId: MessageId.make("message:timeout-crash-restart:after-stop"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: run1,
          }),
        );
        assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "resends an unattended owned prompt only without an earlier timeout claim (claimed: %s)",
    (claimed) =>
      Effect.gen(function* () {
        const { sink, request, delegate, setChildRun, timeouts } = yield* setup;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const task = yield* delegate(request("unattended-timeout", undefined, 1_000));
        const threadId = task.childThreadId!;
        const firstRunId = yield* setChildRun(threadId, "running");
        const [deadline] = yield* timeouts.deadlines;
        assert.equal(deadline?.child_run_id, firstRunId);
        if (claimed) {
          yield* TestClock.adjust(1_000);
          assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        }
        const now = yield* DateTime.now;
        const runId = RunId.make("run:unattended-timeout:2");
        const run = runEvent({ threadId, runId, ordinal: 2, status: "starting", now });
        yield* sink.write({
          events: [
            testEvents.messageUpdated({
              id: "event:unattended-timeout:prompt",
              runId,
              occurredAt: now,
              payload: messageFixture({
                id: run.payload.userMessageId,
                threadId,
                runId,
                role: "user",
                text: "Finish the delegated task.",
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: now,
              }),
            }),
            {
              ...run,
              payload: {
                ...run.payload,
                delegatedTaskId: task.id,
                startedAt: null,
                completedAt: null,
              },
            },
          ],
        });
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        const resends = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-resend:${runId}`),
        );
        assert.lengthOf(resends, claimed ? 0 : 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not let a paused delegation suppress restart recovery of a later direct user turn",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-paused-user-turn", undefined, 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-paused-user-turn:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-paused-user-turn",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-paused-user-turn:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* setChildRun(child, "interrupted", run1);
        yield* orchestrator.startTaskTimeouts;
        yield* settle(child, run1);
        const pausedTask = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(pausedTask.workState, "paused");
        assert.equal(pausedTask.pause?.reason, "execution_timeout");

        // User sends a separate direct turn in the child thread while the delegation stays paused.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-paused-user-turn:user"),
            threadId: child,
            messageId: MessageId.make("message:timeout-paused-user-turn:user"),
            text: "Inspect this file manually.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
          }),
        );
        const userRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== run1,
        )!;
        assert.isUndefined(userRun.delegatedTaskId);
        const userRunId = yield* setChildRun(child, "running", userRun.id);
        const runningUserRun = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id === userRunId,
        )!;
        const cancelledAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:timeout-paused-user-turn:user-cancelled",
              threadId: child,
              runId: userRunId,
              occurredAt: cancelledAt,
              payload: { ...runningUserRun, status: "cancelled", completedAt: cancelledAt },
            }),
          ],
        });

        const childProjection = yield* orchestrator.getThreadProjection(child);
        const cancelledUserRun = childProjection.runs.find((run) => run.id === userRunId)!;
        assert.isFalse(
          yield* restartStopRequested(
            orchestrator.getThreadRecords,
            orchestrator.isTaskTimeoutClaimed,
            childProjection.thread,
            cancelledUserRun,
            childProjection.runs,
          ),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:timeout-paused-user-turn:restart"),
            threadId: child,
            messageId: MessageId.make("message:timeout-paused-user-turn:restart"),
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: userRunId,
          }),
        );
        const runsAfter = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs;
        assert.isTrue(runsAfter.some((run) => run.restartContinuationOfRunId === userRunId));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lets explicit task_cancel win over an in-flight timeout without pausing", () =>
    Effect.gen(function* () {
      const {
        orchestrator,
        sink,
        parentThreadId,
        request,
        delegate,
        setChildRun,
        settle,
        timeouts,
      } = yield* setup;
      const task = yield* delegate(request("timeout-vs-cancel", undefined, 1_000));
      const child = task.childThreadId!;
      const run1 = yield* setChildRun(child, "running");
      const {
        runs: initialRuns,
        attempts: initialAttempts,
        providerThreads,
      } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
      const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
      const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          testEvents.providerThreadUpdated({
            id: "event:timeout-vs-cancel:provider",
            threadId: child,
            occurredAt: now,
            payload: {
              ...session,
              nativeThreadRef: { driver, nativeId: "native:timeout-vs-cancel", strength: "strong" },
            },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make("event:timeout-vs-cancel:started-modes"),
            threadId: child,
            runId: run1,
            occurredAt: now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ],
      });

      // Simulate the in-flight timeout window: claim + parent marker committed while run1 is still running.
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
      const markedAt = yield* DateTime.now;
      const beforeCancel = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id)!;
      yield* sink.write({
        events: [
          {
            type: "subagent.updated",
            id: EventId.make("event:timeout-vs-cancel:marker"),
            threadId: parentThreadId,
            nodeId: task.id,
            occurredAt: markedAt,
            payload: {
              ...beforeCancel,
              cancelledRunId: run1,
              cancellationReason: "execution_timeout",
              updatedAt: markedAt,
            },
          },
        ],
      });

      // Explicit cancel arrives while the child run is still stopping from the timeout interrupt.
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: task.id,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("command:timeout-vs-cancel:explicit"),
          threadId: child,
          stopDelegatedTasks: false,
        },
        stopDescendants: () => Effect.void,
      });
      const cancelling = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task.id);
      assert.equal(cancelling?.cancelledRunId, run1);
      assert.equal(cancelling?.completionDelivery?.state, "disposed");
      assert.isUndefined(cancelling?.cancellationReason);
      assert.deepEqual(yield* timeouts.claimed, []);
      yield* settle(child, yield* setChildRun(child, "interrupted", run1));

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const settled = parent.subagents.find((row) => row.id === task.id)!;
      assert.equal(settled.status, "interrupted");
      assert.isUndefined(settled.workState);
      assert.isUndefined(settled.pause);
      assert.isUndefined(settled.cancellationReason);
      assert.equal(settled.completionDelivery?.state, "disposed");
      assert.deepEqual(yield* timeouts.claimed, []);
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.lengthOf(
        parent.messages.filter((message) => message.text.startsWith("A delegated task paused.")),
        0,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "lets explicit cancelDelegatedTask win even after the timed-out child run has already ended",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("timeout-vs-late-cancel", undefined, 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-vs-late-cancel:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-vs-late-cancel",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-vs-late-cancel:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        // Timeout claim + parent marker committed AND child run already ended before parent paused.
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        const markedAt = yield* DateTime.now;
        const beforeCancel = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        yield* sink.write({
          events: [
            {
              type: "subagent.updated",
              id: EventId.make("event:timeout-vs-late-cancel:marker"),
              threadId: parentThreadId,
              nodeId: task.id,
              occurredAt: markedAt,
              payload: {
                ...beforeCancel,
                cancelledRunId: run1,
                cancellationReason: "execution_timeout",
                updatedAt: markedAt,
              },
            },
          ],
        });
        yield* setChildRun(child, "interrupted", run1);

        // Explicit cancel arrives before parent settlement/pause commits.
        yield* orchestrator.cancelDelegatedTask({
          parentThreadId,
          taskId: task.id,
          command: {
            type: "thread.stop",
            commandId: CommandId.make("command:timeout-vs-late-cancel:explicit"),
            threadId: child,
            stopDelegatedTasks: false,
          },
          stopDescendants: () => Effect.void,
        });
        yield* settle(child, run1);

        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(settled.status, "interrupted");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
        assert.isUndefined(settled.cancellationReason);
        assert.equal(settled.completionDelivery?.state, "disposed");
        assert.deepEqual(yield* timeouts.claimed, []);
        assert.deepEqual(yield* timeouts.deadlines, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects thread.delegatedTask.resume for a paused seat once wave.stop commits", () =>
    Effect.gen(function* () {
      const { parentThreadId, parentRunId, parentNodeId, orchestrator, sink, setChildRun, settle } =
        yield* setup;
      const { wave } = yield* orchestrator.dispatch({
        type: "wave.request",
        commandId: CommandId.make("command:wave-stop-vs-resume"),
        parentThreadId,
        clientRequestId: "wave-stop-vs-resume",
        fingerprint: "wave-stop-vs-resume",
        manifest: {
          parentRunId,
          parentNodeId,
          maxParallel: 1,
          wakePolicy: "all_settled",
          seats: [
            {
              brief: "Timed seat",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              executionTimeoutMs: 1_000,
            },
          ],
        },
      });
      const waveId = wave!.waveId;
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "wave.member.launch",
        commandId: CommandId.make("command:wave-stop-vs-resume:launch"),
        parentThreadId,
        waveId,
        seatIndex: 0,
        finalAttempt: true,
      });
      const [task] = storedEvents.flatMap(({ event }) =>
        event.type === "subagent.updated" ? [event.payload] : [],
      );
      const child = task!.childThreadId!;
      yield* orchestrator.startTaskTimeouts;
      const run1 = yield* setChildRun(child, "running");
      const {
        runs: initialRuns,
        attempts: initialAttempts,
        providerThreads,
      } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
      const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
      const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          testEvents.providerThreadUpdated({
            id: "event:wave-stop-vs-resume:provider",
            threadId: child,
            occurredAt: now,
            payload: {
              ...session,
              nativeThreadRef: {
                driver,
                nativeId: "native:wave-stop-vs-resume",
                strength: "strong",
              },
            },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make("event:wave-stop-vs-resume:started-modes"),
            threadId: child,
            runId: run1,
            occurredAt: now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ],
      });

      const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
      yield* TestClock.adjust(1_000);
      yield* sink
        .stream({
          afterSequence: beforeTimeout,
          threadId: parentThreadId,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === task!.id &&
              event.payload.cancellationReason === "execution_timeout",
          ),
          Stream.runHead,
        );
      yield* settle(child, yield* setChildRun(child, "interrupted", run1));
      const paused = (yield* orchestrator.getThreadRecords(parentThreadId, [
        "subagents",
      ])).subagents.find((row) => row.id === task!.id)!;
      assert.equal(paused.workState, "paused");

      // Commit wave.stop without running the async stop worker.
      yield* orchestrator.dispatch({
        type: "wave.stop",
        commandId: CommandId.make("command:wave-stop-vs-resume:stop"),
        threadId: parentThreadId,
        waveId,
      });
      assert.equal((yield* orchestrator.getWave(parentThreadId, waveId))?.wave.status, "stopping");

      const rejected = yield* orchestrator
        .dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:wave-stop-vs-resume:resume"),
          threadId: parentThreadId,
          taskId: task!.id,
          expectedSourceRunId: run1,
        })
        .pipe(Effect.flip);
      assert.propertyVal(rejected, "cause", "The owning wave is stopping or has already settled.");
      assert.lengthOf((yield* orchestrator.getThreadRecords(child, ["runs"])).runs, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "settles a timed-out wave seat terminally instead of pausing once wave.stop commits",
    () =>
      Effect.gen(function* () {
        const {
          parentThreadId,
          parentRunId,
          parentNodeId,
          orchestrator,
          sink,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const { wave } = yield* orchestrator.dispatch({
          type: "wave.request",
          commandId: CommandId.make("command:wave-stop-vs-timeout-pause"),
          parentThreadId,
          clientRequestId: "wave-stop-vs-timeout-pause",
          fingerprint: "wave-stop-vs-timeout-pause",
          manifest: {
            parentRunId,
            parentNodeId,
            maxParallel: 1,
            wakePolicy: "all_settled",
            seats: [
              {
                brief: "Timed seat stopping with wave",
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                executionTimeoutMs: 1_000,
              },
            ],
          },
        });
        const waveId = wave!.waveId;
        const { storedEvents } = yield* orchestrator.dispatch({
          type: "wave.member.launch",
          commandId: CommandId.make("command:wave-stop-vs-timeout-pause:launch"),
          parentThreadId,
          waveId,
          seatIndex: 0,
          finalAttempt: true,
        });
        const [task] = storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated" ? [event.payload] : [],
        );
        const child = task!.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const session = providerThreads.find((row) => row.id === initialRuns[0]!.providerThreadId)!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:wave-stop-vs-timeout-pause:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...session,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:wave-stop-vs-timeout-pause",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:wave-stop-vs-timeout-pause:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        // Simulate timeout claim + parent timeout marker committed while run1 is still stopping.
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        const markedAt = yield* DateTime.now;
        const beforeStop = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task!.id)!;
        yield* sink.write({
          events: [
            {
              type: "subagent.updated",
              id: EventId.make("event:wave-stop-vs-timeout-pause:marker"),
              threadId: parentThreadId,
              nodeId: task!.id,
              occurredAt: markedAt,
              payload: {
                ...beforeStop,
                cancelledRunId: run1,
                cancellationReason: "execution_timeout",
                updatedAt: markedAt,
              },
            },
          ],
        });

        // wave.stop commits while the child run is stopping from the timeout interrupt.
        yield* orchestrator.dispatch({
          type: "wave.stop",
          commandId: CommandId.make("command:wave-stop-vs-timeout-pause:stop"),
          threadId: parentThreadId,
          waveId,
        });
        assert.equal(
          (yield* orchestrator.getWave(parentThreadId, waveId))?.wave.status,
          "stopping",
        );

        yield* settle(child, yield* setChildRun(child, "interrupted", run1));
        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task!.id)!;
        assert.equal(settled.status, "cancelled");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
        assert.equal((yield* orchestrator.getWave(parentThreadId, waveId))?.wave.status, "settled");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["failed_source", "completed_source", "non_reloadable_session"] as const)(
    "settles terminally on timeout when session is ineligible (%s)",
    (reason) =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request(`timeout-ineligible-${reason}`, "Batch", 1_000));
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const providerThread = providerThreads.find(
          (row) => row.id === initialRuns[0]!.providerThreadId,
        )!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        const events: Array<OrchestrationV2DomainEvent> = [
          testEvents.providerThreadUpdated({
            id: `event:timeout-ineligible-${reason}:provider`,
            threadId: child,
            occurredAt: now,
            payload: {
              ...providerThread,
              nativeThreadRef: {
                driver,
                nativeId: `native:timeout-ineligible-${reason}`,
                strength: "strong",
              },
            },
          }),
          {
            type: "run-attempt.updated",
            id: EventId.make(`event:timeout-ineligible-${reason}:started-modes`),
            threadId: child,
            runId: run1,
            occurredAt: now,
            payload: {
              ...attempt1,
              startedModes: { runtimeMode: "full-access", interactionMode: "default" },
            },
          },
        ];
        if (reason === "non_reloadable_session") {
          events.push({
            type: "provider-session.attached",
            id: EventId.make(`event:timeout-ineligible-${reason}:session`),
            threadId: child,
            occurredAt: now,
            payload: {
              id: providerThread.providerSessionId!,
              providerInstanceId: modelSelection.instanceId,
              driver,
              status: "stopped",
              cwd: "/repo",
              model: modelSelection.model,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                sessions: {
                  ...CodexProviderCapabilitiesV2.sessions,
                  canResumeSessionAfterRestart: false,
                },
              },
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });
        }
        yield* sink.write({ events });

        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
        yield* setChildRun(
          child,
          reason === "failed_source"
            ? "failed"
            : reason === "completed_source"
              ? "completed"
              : "interrupted",
          run1,
        );
        yield* orchestrator.startTaskTimeouts;
        yield* settle(child, run1);
        const settled = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.cancellationReason, "execution_timeout");
        assert.isUndefined(settled.workState);
        assert.isUndefined(settled.pause);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "restores timeout pause and refunds remainingContinuations when a resumed run is cancelled before prompt delivery",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          projection,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
        } = yield* setup;
        const task = yield* delegate(request("timeout-refund-cancel", "Batch", 1_000));
        yield* orchestrator.startTaskTimeouts;
        const child = task.childThreadId!;
        const run1 = yield* setChildRun(child, "running");
        const {
          runs: initialRuns,
          attempts: initialAttempts,
          providerThreads,
        } = yield* orchestrator.getThreadRecords(child, ["runs", "attempts", "providerThreads"]);
        const providerThread = providerThreads.find(
          (row) => row.id === initialRuns[0]!.providerThreadId,
        )!;
        const attempt1 = initialAttempts.find((row) => row.id === initialRuns[0]!.activeAttemptId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:timeout-refund-cancel:provider",
              threadId: child,
              occurredAt: now,
              payload: {
                ...providerThread,
                nativeThreadRef: {
                  driver,
                  nativeId: "native:timeout-refund-cancel",
                  strength: "strong",
                },
              },
            }),
            {
              type: "run-attempt.updated",
              id: EventId.make("event:timeout-refund-cancel:started-modes"),
              threadId: child,
              runId: run1,
              occurredAt: now,
              payload: {
                ...attempt1,
                startedModes: { runtimeMode: "full-access", interactionMode: "default" },
              },
            },
          ],
        });

        const beforeTimeout = yield* sink.latestSequence({ threadId: parentThreadId });
        yield* TestClock.adjust(1_000);
        yield* sink
          .stream({
            afterSequence: beforeTimeout,
            threadId: parentThreadId,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === task.id &&
                event.payload.cancellationReason === "execution_timeout",
            ),
            Stream.runHead,
          );
        yield* settle(child, yield* setChildRun(child, "interrupted", run1));

        yield* orchestrator.dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:timeout-refund-cancel:resume"),
          threadId: parentThreadId,
          taskId: task.id,
          expectedSourceRunId: run1,
        });
        const run2 = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== run1,
        )!;
        const crashedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:timeout-refund-cancel:cancelled-start",
              threadId: child,
              runId: run2.id,
              occurredAt: crashedAt,
              payload: { ...run2, status: "cancelled", completedAt: crashedAt },
            }),
          ],
        });
        yield* settle(child, run2.id);

        const restored = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(restored.workState, "paused");
        assert.equal(restored.pause?.reason, "execution_timeout");
        assert.equal(restored.pause?.sourceRunId, run1);
        assert.equal(restored.pause?.occurrenceRunId, run2.id);
        assert.equal(restored.pause?.remainingContinuations, 3);
        assert.equal((yield* projection.getRun(child, run2.id))?.status, "cancelled");

        // An explicit stop on an undelivered resumed continuation settles terminally instead of re-pausing.
        yield* orchestrator.dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:timeout-refund-cancel:resume-2"),
          threadId: parentThreadId,
          taskId: task.id,
          expectedSourceRunId: run1,
        });
        const run3 = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== run1 && run.id !== run2.id,
        )!;
        const stoppedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "turn-item.updated",
              id: EventId.make("event:timeout-refund-cancel:user-stop-marker"),
              threadId: child,
              runId: run3.id,
              occurredAt: stoppedAt,
              payload: {
                id: TurnItemId.make("item:timeout-refund-cancel:user-stop-marker"),
                threadId: child,
                runId: run3.id,
                nodeId: run3.rootNodeId,
                providerThreadId: run3.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Interrupt",
                startedAt: stoppedAt,
                completedAt: stoppedAt,
                updatedAt: stoppedAt,
                type: "run_interrupt_request",
                message: "Run stop requested",
              },
            },
            testEvents.runUpdated({
              id: "event:timeout-refund-cancel:stopped-before-delivery",
              threadId: child,
              runId: run3.id,
              occurredAt: stoppedAt,
              payload: { ...run3, status: "cancelled", completedAt: stoppedAt },
            }),
          ],
        });
        yield* settle(child, run3.id);
        const stopped = (yield* orchestrator.getThreadRecords(parentThreadId, [
          "subagents",
        ])).subagents.find((row) => row.id === task.id)!;
        assert.equal(stopped.status, "cancelled");
        assert.isUndefined(stopped.workState);
        assert.isUndefined(stopped.pause);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "retains the budget across pause and explicit resume and drops it on a fresh follow-up",
    () =>
      Effect.gen(function* () {
        const {
          orchestrator,
          sink,
          group,
          parentThreadId,
          request,
          delegate,
          setChildRun,
          settle,
          timeouts,
        } = yield* setup;
        const task = yield* delegate(request("paused", "Batch", 1_000));
        const child = task.childThreadId!;
        const sourceRunId = yield* setChildRun(child, "running");
        const [initial] = yield* timeouts.deadlines;
        yield* TestClock.adjust(275);
        yield* setChildRun(child, "failed");
        const now = yield* DateTime.now;
        const { runs, providerThreads } = yield* orchestrator.getThreadRecords(child, [
          "runs",
          "providerThreads",
        ]);
        const source = runs[0]!;
        const session = providerThreads.find((row) => row.id === source.providerThreadId)!;
        const nativeId = "native:paused-task";
        yield* sink.write({
          events: [
            testEvents.providerThreadUpdated({
              id: "event:paused-task-provider",
              threadId: child,
              occurredAt: now,
              payload: { ...session, nativeThreadRef: { driver, nativeId, strength: "strong" } },
            }),
            {
              type: "delegated_task.paused",
              id: EventId.make("event:paused-task"),
              threadId: parentThreadId,
              occurredAt: now,
              payload: {
                ...task,
                workState: "paused",
                autoResumePending: false,
                status: "waiting",
                pause: {
                  sourceRunId,
                  reason: "turn_limit",
                  partialSummary: "Partially done",
                  requiredNativeSessionId: nativeId,
                  canContinueInSession: true,
                  remainingContinuations: 3,
                  startedModes: { runtimeMode: "full-access", interactionMode: "default" },
                },
              },
            },
          ],
        });
        yield* settle(child, sourceRunId);
        yield* settle(child, sourceRunId);
        assert.deepEqual(yield* timeouts.deadlines, []);
        const paused = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(
          paused.messages.filter((message) => message.text.startsWith("A delegated task paused."))
            .length,
          1,
        );
        assert.equal((yield* group)?.member_count, 1);
        assert.equal((yield* group)?.state, "open");
        yield* TestClock.adjust(10_000);
        yield* orchestrator.dispatch({
          type: "thread.delegatedTask.resume",
          commandId: CommandId.make("command:resume-timed-task"),
          threadId: parentThreadId,
          taskId: task.id,
          expectedSourceRunId: sourceRunId,
        });
        const resumed = (yield* orchestrator.getThreadRecords(child, ["runs"])).runs.find(
          (run) => run.id !== sourceRunId,
        )!;
        yield* setChildRun(child, "running", resumed.id);
        const [current] = yield* timeouts.deadlines;
        assert.equal(current?.timeout_at, DateTime.toEpochMillis(yield* DateTime.now) + 725);
        assert.isFalse(yield* timeouts.claim(initial!, yield* DateTime.now));
        assert.equal((yield* group)?.member_count, 1);
        yield* settle(child, yield* setChildRun(child, "completed", resumed.id));
        assert.equal((yield* group)?.state, "settled_notice_owed");
        const followUp = yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:fresh-timed-task"),
            threadId: child,
            messageId: MessageId.make("message:fresh-timed-task"),
            text: "Fresh request",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const newTask = followUp.storedEvents.flatMap(({ event }) =>
          event.type === "subagent.updated" && event.payload.id !== task.id ? [event.payload] : [],
        )[0]!;
        assert.isDefined(newTask);
        assert.isUndefined(newTask.wakeGroup);
        assert.isUndefined(newTask.executionTimeoutMs);
        assert.isUndefined(newTask.cancellationReason);
        assert.equal(newTask.completionWake, "always");
        assert.deepEqual(yield* timeouts.deadlines, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not claim a timeout after manual Stop commits", () =>
    Effect.gen(function* () {
      const { orchestrator, timeouts, request, delegate, setChildRun } = yield* setup;
      const task = yield* delegate(request("manual-stop", "Batch", 1_000));
      const child = task.childThreadId!;
      yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(999);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:timed-task:manual-stop"),
        threadId: child,
      });
      yield* TestClock.adjust(1);
      assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
      assert.deepEqual(yield* timeouts.deadlines, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles a timed wave seat once and includes the reason in the wave wake", () =>
    Effect.gen(function* () {
      const {
        parentThreadId,
        parentRunId,
        parentNodeId,
        orchestrator,
        projection,
        timeouts,
        setChildRun,
        settle,
      } = yield* setup;
      const { wave } = yield* orchestrator.dispatch({
        type: "wave.request",
        commandId: CommandId.make("command:timed-wave"),
        parentThreadId,
        clientRequestId: "timed-wave",
        fingerprint: "timed-wave",
        manifest: {
          parentRunId,
          parentNodeId,
          maxParallel: 1,
          wakePolicy: "all_settled",
          seats: [
            {
              brief: "Timed seat",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              executionTimeoutMs: 1_000,
            },
          ],
        },
      });
      const waveId = wave!.waveId;
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "wave.member.launch",
        commandId: CommandId.make("command:timed-wave:launch"),
        parentThreadId,
        waveId,
        seatIndex: 0,
        finalAttempt: true,
      });
      const [task] = storedEvents.flatMap(({ event }) =>
        event.type === "subagent.updated" ? [event.payload] : [],
      );
      assert.equal(task?.executionTimeoutMs, 1_000);
      const child = task!.childThreadId!;
      const runId = yield* setChildRun(child, "running");
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
      yield* setChildRun(child, "completed");
      yield* orchestrator.startTaskTimeouts;
      yield* settle(child, runId);
      yield* orchestrator.recoverDelegatedTasks;
      const persisted = yield* orchestrator.getWave(parentThreadId, waveId);
      assert.equal(persisted?.wave.status, "settled");
      assert.equal(persisted?.wave.settled_members, 1);
      assert.equal(persisted?.members[0]?.status, "cancelled");
      const cohort = (yield* projection.getRun(parentThreadId, parentRunId))?.delegatedCompletion;
      assert.include(
        cohort?.delivery?.waveNotice?.text,
        '"cancellationReason":"execution_timeout"',
      );
      assert.deepEqual(cohort?.pendingWaveNotices, []);
    }).pipe(Effect.provide(layerTest)),
  );

  const setupGrandchild = Effect.gen(function* () {
    const harness = yield* setup;
    const owner = yield* harness.delegate(harness.request("timed-owner", "Batch", 1_000));
    const childThreadId = owner.childThreadId!;
    const childRunId = yield* harness.setChildRun(childThreadId, "running");
    const childRun = (yield* harness.projection.getRun(childThreadId, childRunId))!;
    const grandchild = yield* harness.delegate({
      ...harness.request("nested", "Nested"),
      parentThreadId: childThreadId,
      parentRunId: childRunId,
      parentNodeId: childRun.rootNodeId!,
    });
    const source = grandchild.childThreadId!;
    const grandchildRun = (yield* harness.orchestrator.getThreadRecords(source, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const approval = (
      kind: "command" | "user_input" | "auth_refresh",
      status: "pending" | "resolved",
    ): OrchestrationV2DomainEvent =>
      testEvents.runtimeRequestUpdated({
        id: `event:grandchild:${kind}:${status}`,
        threadId: source,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`request:grandchild:${kind}`),
          nodeId: grandchildRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status,
          responseCapability: { type: "not_resumable", reason: "Test request" },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        },
      });
    const secret = (pending: boolean): OrchestrationV2DomainEvent =>
      testEvents.turnItemUpdated({
        id: `event:grandchild:secret:${pending}`,
        occurredAt: now,
        payload: turnItemFixture({
          type: "secret_request",
          id: TurnItemId.make("turn-item:grandchild:secret"),
          threadId: source,
          runId: grandchildRun.id,
          nodeId: grandchildRun.rootNodeId,
          ordinal: 10,
          status: pending ? "waiting" : "completed",
          label: "API token",
          reason: "Connect the test application",
          title: "API token",
          startedAt: now,
          completedAt: pending ? null : now,
          updatedAt: now,
          secretStatus: pending ? "pending" : "saved",
        }),
      });
    const pauseEvidence = {
      reason: "turn_limit",
      sourceRunId: grandchildRun.id,
      partialSummary: "Partial work",
      requiredNativeSessionId: "native:grandchild",
      canContinueInSession: true,
      remainingContinuations: 3,
    } as const;
    const pause = (paused: boolean): OrchestrationV2DomainEvent => ({
      type: paused ? "delegated_task.paused" : "subagent.updated",
      id: EventId.make(`event:grandchild:pause:${paused}`),
      threadId: childThreadId,
      occurredAt: now,
      payload: {
        ...grandchild,
        ...(paused ? { workState: "paused", status: "waiting" } : { status: "running" }),
        autoResumePending: false,
        pause: paused ? pauseEvidence : { ...pauseEvidence, remainingContinuations: 2 },
      },
    });
    return { ...harness, owner, source, approval, secret, pause };
  });

  it.effect("suspends across overlapping blockers in all five projected kinds", () =>
    Effect.gen(function* () {
      const { owner, source, sink, approval, secret, pause, timeouts } = yield* setupGrandchild;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const [initial] = yield* timeouts.deadlines;
      assert.equal(initial?.timeout_at, now + 1_000);
      yield* TestClock.adjust(350);
      yield* sink.write({
        events: [approval("command", "pending"), approval("user_input", "pending")],
      });
      assert.deepEqual(yield* timeouts.deadlines, []);
      yield* TestClock.adjust(2_000);
      yield* sink.write({
        events: [approval("auth_refresh", "pending"), secret(true), pause(true)],
      });
      const blockers = yield* sql`
        SELECT blocker_kind, source_thread_id FROM orchestration_v2_projection_task_timeout_blockers
        WHERE timed_task_id = ${owner.id} ORDER BY blocker_kind
      `;
      assert.deepEqual(
        blockers,
        ["approval", "auth_refresh", "paused_task", "secret_request", "user_input"].map(
          (blocker_kind) => ({ blocker_kind, source_thread_id: source }),
        ),
      );
      yield* sink.write({
        events: [
          approval("command", "resolved"),
          approval("auth_refresh", "resolved"),
          secret(false),
          pause(false),
        ],
      });
      assert.deepEqual(yield* timeouts.deadlines, []);
      yield* sink.write({ events: [approval("user_input", "resolved")] });
      const [resumed] = yield* timeouts.deadlines;
      assert.equal(resumed?.timeout_at, now + 3_000);
      yield* TestClock.adjust(649);
      assert.isFalse(yield* timeouts.claim(resumed!, yield* DateTime.now));
      yield* TestClock.adjust(1);
      assert.isTrue(yield* timeouts.claim(resumed!, yield* DateTime.now));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["blocker", "claim"] as const)(
    "serializes the grandchild blocker race with %s first",
    (first) =>
      Effect.gen(function* () {
        const { sink, approval, timeouts, owner } = yield* setupGrandchild;
        const sql = yield* SqlClient.SqlClient;
        const [deadline] = yield* timeouts.deadlines;
        yield* TestClock.adjust(1_000);
        const claim = DateTime.now.pipe(Effect.flatMap((now) => timeouts.claim(deadline!, now)));
        const block = sink.write({ events: [approval("user_input", "pending")] });
        const writerHeld = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holdWriter = Deferred.succeed(writerHeld, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const writeFirst = Effect.gen(function* () {
          if (first === "claim") yield* claim;
          else yield* block;
          yield* holdWriter;
        });
        const writeSecond = Effect.gen(function* () {
          if (first === "claim") yield* block;
          else yield* claim;
        });
        const winner = yield* sql
          .withTransaction(writeFirst)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(writerHeld);
        const loser = yield* writeSecond.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(winner);
        yield* Fiber.join(loser);
        assert.equal(yield* timeouts.isClaimed(owner.id), first === "claim");
        const rows = yield* sql`
        SELECT blocker_kind FROM orchestration_v2_projection_task_timeout_blockers WHERE timed_task_id = ${owner.id}
      `;
        assert.lengthOf(rows, first === "blocker" ? 1 : 0);
        assert.deepEqual(yield* timeouts.deadlines, []);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("clears a refused claim without rescheduling its attempt", () =>
    Effect.gen(function* () {
      const { orchestrator, parentThreadId, timeouts, request, delegate, setChildRun } =
        yield* setup;
      const task = yield* delegate(request("refused", "Batch", 1_000));
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:group:restrict-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* setChildRun(task.childThreadId!, "running");
      const [deadline] = yield* timeouts.deadlines;
      yield* TestClock.adjust(1_000);
      assert.isTrue(yield* timeouts.claim(deadline!, yield* DateTime.now));
      yield* orchestrator.startTaskTimeouts;
      assert.deepEqual(yield* timeouts.claimed, []);
      assert.deepEqual(yield* timeouts.deadlines, []);
      assert.isFalse(yield* timeouts.claim(deadline!, yield* DateTime.now));
      const { subagents } = yield* orchestrator.getThreadRecords(parentThreadId, ["subagents"]);
      assert.isUndefined(
        subagents.find((candidate) => candidate.id === task.id)?.cancellationReason,
      );
    }).pipe(Effect.provide(layerTest)),
  );
});

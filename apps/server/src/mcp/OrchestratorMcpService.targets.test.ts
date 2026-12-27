import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  GitCommandError,
  MessageId,
  type ModelSelection,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestrationV2ServerCommand,
  OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpTarget,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  ThreadId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type ProjectScript,
  type RuntimeMode,
  type ServerProvider,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/codexIdentity.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorProjectionError,
} from "../orchestration-v2/orchestrator/errors.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderAdapterRegistryTestkit from "../orchestration-v2/ProviderAdapterRegistry.testkit.ts";
import { REVIEW_OUTPUT_SCHEMA } from "../orchestration-v2/runOutput.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadManagementServiceTestkit from "../orchestration-v2/ThreadManagementService.testkit.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { layerTestSubagentActivity } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode } from "./delegatedTaskModes.ts";
import type * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import {
  commands as testCommands,
  turnItemFixture,
} from "../orchestration-v2/testkit/OrchestrationBuilders.ts";
import { makeDelegatedTaskLifecycleOracle } from "../orchestration-v2/testkit/delegatedTaskLifecycleOracle.ts";
import {
  layerOrchestratorService,
  makeScope,
  makeThreadProjection,
  makeThreadShell,
  type SubagentInput,
} from "./OrchestratorMcpService.testkit.ts";
import { configTest, layerNodePlatform } from "../testUtils/layers.ts";

const lifecycleOracle = makeDelegatedTaskLifecycleOracle();

afterAll(lifecycleOracle.assertLegal);

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

const encodeCapabilities = Schema.encodeEffect(OrchestratorMcpCapabilitiesResult);

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope = makeScope({
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
  });

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
      refreshWorkspaceSnapshot: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<SubagentInput>,
    modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    makeThreadProjection({
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      subagents,
    });

  const childProjection = makeThreadProjection({
    thread: { id: childThreadId, title: "Child" },
  });

  it.effect.each([
    "parent completion",
    "interrupted completion delivery",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "parent commit after a child turn cap",
    "parent commit after a child execution timeout",
    "parent commit after a budgeted child completes",
    "interrupted pause delivery",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const closingWait = yield* Deferred.make<void>();
      const releaseWait = yield* Deferred.make<void>();
      const pauseUpgrade = yield* Deferred.make<void>();
      const releaseUpgrade = yield* Deferred.make<void>();
      let acknowledgements = 0;
      const upgrades: Array<RunId | undefined> = [];
      let holdAcknowledgement = wake === "interrupted completion delivery";
      const parentCompletion =
        wake === "parent completion" ||
        holdAcknowledgement ||
        wake === "parent commit after a budgeted child completes";
      const budgetedChildCompleted = wake === "parent commit after a budgeted child completes";
      const interruptedPause = wake === "interrupted pause delivery";
      const timeoutPause = wake === "parent commit after a child execution timeout";
      const turnCap =
        wake === "parent commit after a child turn cap" || timeoutPause || interruptedPause;
      const releasedPauses: RunId[] = [];
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const failedContinuationId = RunId.make("run:mcp-wait-failed-continuation");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = parentCompletion || turnCap ? parentThreadId : childThreadId;
      const eventType = turnCap
        ? "delegated_task.paused"
        : wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = parentCompletion || wake.endsWith("completion");
      let ready = false;
      const task = (): SubagentInput => ({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        childThreadId,
        model: "gpt-5.4",
        status: ready && terminal ? "completed" : ready && turnCap ? "waiting" : "running",
        ...(budgetedChildCompleted ? { executionTimeoutMs: 1_000 } : {}),
        ...(!ready && timeoutPause
          ? { cancelledRunId: childRunId, cancellationReason: "execution_timeout" as const }
          : {}),
        ...(ready && turnCap
          ? {
              workState: "paused",
              completedAt: null,
              pause: {
                sourceRunId: childRunId,
                ...(interruptedPause ? { occurrenceRunId: failedContinuationId } : {}),
                reason: timeoutPause ? "execution_timeout" : "turn_limit",
                partialSummary: "Partial report",
                requiredNativeSessionId: timeoutPause ? "native:timeout" : null,
                canContinueInSession: timeoutPause,
                remainingContinuations: timeoutPause ? 3 : 0,
              },
            }
          : {}),
        result: ready && parentCompletion ? "done" : null,
      });
      const child = () =>
        makeThreadProjection({
          ...childProjection,
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              rootNodeId: childRootId,
              status: budgetedChildCompleted
                ? "completed"
                : timeoutPause
                  ? "interrupted"
                  : turnCap
                    ? "failed"
                    : wake === "nested child completion" || (ready && terminal)
                      ? "completed"
                      : "running",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
            },
          ],
          subagents:
            wake === "nested child completion"
              ? [{ id: nestedId, status: ready ? "completed" : "running" }]
              : [],
          nodes: [
            {
              id: childRootId,
              threadId: childThreadId,
              runId: childRunId,
              rootNodeId: childRootId,
              parentNodeId: null,
              kind: "root_turn",
              status: "running",
              countsForRun: true,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: null,
              completedAt: null,
            },
          ],
          turnItems:
            turnCap && !timeoutPause
              ? [
                  turnItemFixture({
                    type: "error",
                    id: TurnItemId.make("item:mcp-wait-turn-cap"),
                    threadId: childThreadId,
                    runId: childRunId,
                    nodeId: childRootId,
                    ordinal: 1,
                    status: "failed",
                    startedAt: null,
                    completedAt: null,
                    updatedAt: DateTime.makeUnsafe(0),
                    failure: {
                      class: "turn_limit_reached",
                      message: "Reached the turn cap",
                      code: null,
                      retryable: null,
                    },
                  }),
                ]
              : [],
          runtimeRequests:
            ready && !terminal && !turnCap
              ? [
                  {
                    id: RuntimeRequestId.make("request:mcp-wait-answer"),
                    nodeId: childRootId,
                    kind: wake === "child question" ? "user_input" : "command",
                    status: "pending",
                    providerTurnId: null,
                    nativeRequestRef: null,
                    responseCapability: {
                      type: "live",
                      providerSessionId: ProviderSessionId.make("mcp-wait-child"),
                    },
                    resolvedAt: null,
                    createdAt: DateTime.makeUnsafe(0),
                  },
                ]
              : [],
        });
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() => (threadId === parentThreadId ? parentProjection([task()]) : child())),
          getThreadEventSequence: () => Effect.succeed(0),
          isTaskTimeoutClaimed: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.threadId === eventThreadId && input.eventType === eventType
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                  Stream.ensuring(
                    Effect.suspend(() =>
                      !holdAcknowledgement
                        ? Effect.void
                        : Deferred.succeed(closingWait, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseWait)),
                          ),
                    ),
                  ),
                )
              : Stream.never,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "delegated_task.completion-delivery.acknowledge")
                acknowledgements++;
              if (command.type === "delegated_task.wake-policy") {
                if (command.releasePauseObservation && command.observedPauseRunId !== undefined) {
                  releasedPauses.push(command.observedPauseRunId);
                } else {
                  upgrades.push(command.observedPauseRunId);
                  if (interruptedPause) {
                    yield* Deferred.succeed(pauseUpgrade, undefined);
                    yield* Deferred.await(releaseUpgrade);
                  }
                }
              }
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task() } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        if (turnCap) {
          const first = yield* Effect.race(
            Deferred.await(subscribed).pipe(Effect.as("subscribed")),
            Fiber.join(waiting).pipe(Effect.map((result) => result.status)),
          );
          assert.equal(first, "subscribed");
          ready = true;
          yield* Queue.offer(events, {
            sequence: 1,
            event: { type: "delegated_task.paused", threadId: parentThreadId, payload: task() },
          } as unknown as OrchestrationV2StoredEvent);
          if (interruptedPause) {
            yield* Deferred.await(pauseUpgrade);
            yield* Effect.sync(() => waiting.interruptUnsafe());
            yield* Deferred.succeed(releaseUpgrade, undefined);
            assert.isTrue(Exit.isFailure(yield* Fiber.await(waiting)));
            assert.deepEqual(upgrades, [failedContinuationId]);
            assert.deepEqual(releasedPauses, [failedContinuationId]);
            return;
          }
          const result = yield* Fiber.join(waiting);
          assert.equal(result.status, "paused");
          assert.equal(result.pause?.reason, timeoutPause ? "execution_timeout" : "turn_limit");
          assert.equal(result.summary, "Partial report");
          assert.isNull(result.latestTerminalRunId);
          assert.deepEqual(upgrades, [childRunId]);
          assert.equal(acknowledgements, 0);
          return;
        }
        yield* Deferred.await(subscribed);
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
            assert.deepEqual(upgrades, [undefined]);
          }
          return;
        }
        ready = true;
        if (parentCompletion) {
          yield* Queue.offer(events, {
            sequence: 2,
            event: {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: { ...task(), id: nestedId },
            },
          } as unknown as OrchestrationV2StoredEvent);
        }
        yield* Queue.offer(events, {
          sequence: 3,
          event: {
            type: eventType,
            threadId: eventThreadId,
            payload: { id: parentCompletion ? taskId : nestedId },
          },
        } as unknown as OrchestrationV2StoredEvent);
        if (holdAcknowledgement) {
          yield* Deferred.await(closingWait);
          const beforeReturn = acknowledgements;
          const stopped = yield* Fiber.interrupt(waiting).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(releaseWait, undefined);
          yield* Fiber.join(stopped);
          assert.equal(beforeReturn, 0);
          assert.equal(acknowledgements, 0);
          assert.deepEqual(upgrades, [undefined]);
          holdAcknowledgement = false;
          const result = yield* service.taskStatus(scope, { taskId });
          assert.equal(result.summary, "done");
          assert.equal(acknowledgements, 1);
          return;
        }
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          assert.deepEqual(upgrades, []);
          if (wake === "parent completion") assert.equal(result.summary, "done");
        } else {
          assert.equal(result.status, "running");
          assert.deepEqual(upgrades, [undefined]);
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // A pause the server is about to continue is not actionable: the wait runs on to the continued
  // run's result or its timeout, and the pause occurrence is not recorded as observed.
  it.effect.each([
    "continued to completion",
    "automatic continuation failed",
    "pending until the timeout",
    "pending with a live question",
    "pending with a live approval",
  ] as const)(
    "a task wait does not end on a pause with an automatic continuation pending: %s",
    (wake) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
        const subscribed = yield* Deferred.make<void>();
        const sawActive = yield* Deferred.make<void>();
        const upgrades: Array<RunId | undefined> = [];
        const released: RunId[] = [];
        let phase: "pending" | "active" | "completed" | "failed" = "pending";
        const childRunId = RunId.make("run:mcp-auto-child");
        const continuationId = RunId.make("run:mcp-auto-continuation");
        const approvalRunId = RunId.make("run:mcp-auto-approval");
        const childRootId = NodeId.make("node:mcp-auto-child-root");
        const approvalRootId = NodeId.make("node:mcp-auto-approval-root");
        const liveApproval = wake === "pending with a live approval";
        // A resumed task keeps the pause with one continuation spent.
        const pause = () => ({
          sourceRunId: childRunId,
          reason: "turn_limit" as const,
          partialSummary: "Partial report",
          requiredNativeSessionId: "native:auto",
          canContinueInSession: true,
          remainingContinuations: phase === "pending" || phase === "failed" ? 3 : 2,
        });
        const task = (): SubagentInput => ({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          providerInstanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          childThreadId,
          model: "gpt-5.4",
          status:
            phase === "completed"
              ? "completed"
              : phase === "pending" || phase === "failed"
                ? "waiting"
                : "running",
          ...(phase === "pending" || phase === "failed"
            ? {
                workState: "paused" as const,
                completedAt: null,
                pause: pause(),
                remainingAutoContinuations: 1,
                autoResumePending: phase === "pending",
              }
            : phase === "active"
              ? { pause: pause(), remainingAutoContinuations: 0, autoResumePending: false }
              : {}),
          result: phase === "completed" ? "done" : null,
        });
        const rootTurn = (nodeId: NodeId, runId: RunId) => ({
          id: nodeId,
          threadId: childThreadId,
          runId,
          rootNodeId: nodeId,
          parentNodeId: null,
          kind: "root_turn" as const,
          status: "running" as const,
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: null,
          completedAt: null,
        });
        const child = () =>
          makeThreadProjection({
            ...childProjection,
            runs: [
              {
                id: childRunId,
                ordinal: 1,
                rootNodeId: childRootId,
                status: "failed",
                startedAt: DateTime.makeUnsafe(0),
                completedAt: DateTime.makeUnsafe(1),
              },
              ...(phase === "active" || phase === "completed"
                ? [
                    {
                      id: continuationId,
                      ordinal: 2,
                      rootNodeId: childRootId,
                      status: phase === "completed" ? ("completed" as const) : ("running" as const),
                      startedAt: DateTime.makeUnsafe(2),
                      completedAt: phase === "completed" ? DateTime.makeUnsafe(3) : null,
                    },
                  ]
                : []),
              // A live approval belongs to a run of the task that has not ended.
              ...(liveApproval
                ? [
                    {
                      id: approvalRunId,
                      ordinal: 2,
                      rootNodeId: approvalRootId,
                      status: "running" as const,
                      delegatedTaskId: taskId,
                      startedAt: DateTime.makeUnsafe(2),
                      completedAt: null,
                    },
                  ]
                : []),
            ],
            nodes: [
              rootTurn(childRootId, childRunId),
              ...(liveApproval ? [rootTurn(approvalRootId, approvalRunId)] : []),
            ],
            turnItems: [
              turnItemFixture({
                type: "error",
                id: TurnItemId.make("item:mcp-auto-cap"),
                threadId: childThreadId,
                runId: childRunId,
                nodeId: childRootId,
                ordinal: 1,
                status: "failed",
                startedAt: null,
                completedAt: null,
                updatedAt: DateTime.makeUnsafe(0),
                failure: {
                  class: "turn_limit_reached",
                  message: "Reached the turn cap",
                  code: null,
                  retryable: null,
                },
              }),
            ],
            runtimeRequests:
              wake === "pending with a live question" || liveApproval
                ? [
                    {
                      id: RuntimeRequestId.make("request:mcp-auto-answer"),
                      nodeId: liveApproval ? approvalRootId : childRootId,
                      kind: liveApproval ? "command" : "user_input",
                      status: "pending",
                      providerTurnId: null,
                      nativeRequestRef: null,
                      responseCapability: {
                        type: "live",
                        providerSessionId: ProviderSessionId.make("mcp-auto-child"),
                      },
                      resolvedAt: null,
                      createdAt: DateTime.makeUnsafe(0),
                    },
                  ]
                : [],
          });
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: (threadId) =>
              Effect.suspend(() => {
                if (threadId !== parentThreadId) return Effect.succeed(child());
                // The Active row is read at least once before the task completes.
                return (
                  phase === "active" ? Deferred.succeed(sawActive, undefined) : Effect.void
                ).pipe(Effect.as(parentProjection([task()])));
              }),
            getThreadEventSequence: () => Effect.succeed(0),
            isTaskTimeoutClaimed: () => Effect.succeed(false),
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.threadId === parentThreadId && input.eventType === "subagent.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "delegated_task.wake-policy") {
                  if (command.releasePauseObservation && command.observedPauseRunId !== undefined) {
                    released.push(command.observedPauseRunId);
                  } else {
                    upgrades.push(command.observedPauseRunId);
                  }
                }
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task() } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const waiting = yield* service
            .delegateTask(scope, { task: "Review the change.", mode: "wait", timeoutMs: 45_000 })
            .pipe(Effect.forkChild);
          const commit = () =>
            Queue.offer(events, {
              sequence: 1,
              event: { type: "subagent.updated", threadId: parentThreadId, payload: task() },
            } as unknown as OrchestrationV2StoredEvent);
          switch (wake) {
            case "continued to completion":
              yield* Deferred.await(subscribed);
              phase = "active";
              yield* commit();
              yield* Deferred.await(sawActive);
              phase = "completed";
              yield* commit();
              break;
            case "automatic continuation failed":
              yield* Deferred.await(subscribed);
              phase = "failed";
              yield* commit();
              break;
            case "pending until the timeout":
              yield* Deferred.await(subscribed);
              yield* TestClock.adjust(Duration.millis(45_000));
              break;
            case "pending with a live question":
            case "pending with a live approval":
              break;
          }
          const result = yield* Fiber.join(waiting);
          assert.deepEqual(released, []);
          switch (wake) {
            case "continued to completion":
              assert.equal(result.status, "completed");
              assert.isFalse(result.waitTimedOut);
              // A settled result records no pause and upgrades no wake.
              assert.deepEqual(upgrades, []);
              break;
            case "automatic continuation failed":
              assert.equal(result.status, "paused");
              assert.equal(result.pause?.reason, "turn_limit");
              assert.isFalse(result.waitTimedOut);
              assert.deepEqual(upgrades, [childRunId]);
              break;
            case "pending until the timeout":
              assert.equal(result.status, "paused");
              assert.isTrue(result.waitTimedOut);
              assert.equal(result.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
              assert.deepEqual(upgrades, [undefined]);
              break;
            case "pending with a live question":
              assert.isTrue(result.hasPendingQuestion);
              assert.equal(result.status, "paused");
              assert.isUndefined(result.next);
              assert.deepEqual(upgrades, [undefined]);
              break;
            case "pending with a live approval":
              // A live approval still ends the wait on a pause that is about to continue.
              assert.deepEqual(result.pendingApproval, {
                requestId: "request:mcp-auto-answer",
                kind: "command",
                runId: approvalRunId,
              });
              assert.equal(result.status, "paused");
              assert.isFalse(result.waitTimedOut);
              assert.isFalse(result.hasPendingQuestion);
              assert.isUndefined(result.next);
              assert.deepEqual(upgrades, [undefined]);
              break;
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "defaults an omitted continuation budget to one at dispatch, after the wave fingerprint",
    () =>
      Effect.gen(function* () {
        type Dispatched = {
          readonly type: string;
          readonly fingerprint?: string;
          readonly maxAutoContinuations?: number;
          readonly manifest?: {
            readonly rosterId?: string;
            readonly seats: ReadonlyArray<{ readonly maxAutoContinuations?: number }>;
          };
        };
        const dispatched = yield* Ref.make<ReadonlyArray<Dispatched>>([]);
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          childThreadId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getUsageLimitObservations: () => Effect.succeed([]),
            getWave: () => Effect.undefined,
            getThreadRecords: (threadId) =>
              Effect.sync(() =>
                threadId === parentThreadId ? parentProjection([task]) : childProjection,
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command as Dispatched]).pipe(
                Effect.as(
                  command.type === "wave.request" && command.manifest !== undefined
                    ? ({
                        sequence: 1,
                        storedEvents: [],
                        wave: { waveId: "wave-budget", memberCount: command.manifest.seats.length },
                      } as never)
                    : ({
                        sequence: 1,
                        storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                      } as never),
                ),
              ),
          }),
          ServerSettings.layerTest({
            teamRosters: [
              {
                id: "budget-roster",
                name: "Budget Roster",
                keywords: ["budget"],
                // One seat expanding to two shows the default reaching every expanded seat.
                seats: [{ id: "single" }, { id: "pair", count: 2 }],
              },
            ],
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const brief = { task: "Review the change.", mode: "async" as const };
          yield* service.delegateTask(scope, { ...brief, clientRequestId: "budget-omitted" });
          yield* service.delegateTask(scope, {
            ...brief,
            clientRequestId: "budget-zero",
            maxAutoContinuations: 0,
          });
          yield* service.delegateTask(scope, {
            ...brief,
            clientRequestId: "budget-two",
            maxAutoContinuations: 2,
          });
          const wave = (clientRequestId: string, budget?: number) =>
            service.delegateWave(scope, {
              clientRequestId,
              tasks: [{ task: "Seat 0" }],
              ...(budget === undefined ? {} : { maxAutoContinuations: budget }),
            });
          yield* wave("wave-budget-omitted");
          yield* wave("wave-budget-zero", 0);
          yield* wave("wave-budget-one", 1);
          // The same input sent again dispatches the same manifest under the same fingerprint.
          yield* wave("wave-budget-omitted");
          const roster = (clientRequestId: string, budget?: number) =>
            service.delegateWave(scope, {
              clientRequestId,
              roster: "budget-roster",
              brief: "Review the change.",
              ...(budget === undefined ? {} : { maxAutoContinuations: budget }),
            });
          yield* roster("roster-budget-omitted");
          yield* roster("roster-budget-zero", 0);
          const commands = yield* Ref.get(dispatched);
          assert.deepEqual(
            commands
              .filter((command) => command.type === "delegated_task.request")
              .map((command) => command.maxAutoContinuations),
            [1, 0, 2],
          );
          const waves = commands.filter(
            (command) =>
              command.type === "wave.request" &&
              command.manifest !== undefined &&
              command.manifest.rosterId === undefined,
          );
          const fingerprints = waves.map((command) => command.fingerprint);
          assert.deepEqual(
            waves.map((command) =>
              command.manifest?.seats.map((seat) => seat.maxAutoContinuations),
            ),
            [[1], [0], [1], [1]],
          );
          assert.equal(fingerprints[0], fingerprints[3]);
          assert.notEqual(fingerprints[0], fingerprints[1]);
          // The default is applied after the fingerprint, so an omitted budget still hashes as omitted.
          assert.notEqual(fingerprints[0], fingerprints[2]);
          // Every expanded roster seat takes the default, and an explicit 0 reaches each.
          assert.deepEqual(
            commands
              .filter((command) => command.manifest?.rosterId === "budget-roster")
              .map((command) => command.manifest?.seats.map((seat) => seat.maxAutoContinuations)),
            [
              [1, 1, 1],
              [0, 0, 0],
            ],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
    { name: "shorter requested", timeoutMs: 500, budgetMs: 500 },
    { name: "previously upgraded", timeoutMs: 500, budgetMs: 500, rejectedWake: "upgraded" },
    {
      name: "previously rejected missing task",
      timeoutMs: 500,
      budgetMs: 500,
      rejectedWake: "missing",
    },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      let checkedRejectedWake = false;
      let parentIdle = false;
      const task: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        childThreadId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() =>
              threadId === parentThreadId
                ? {
                    ...parentProjection(
                      checkedRejectedWake
                        ? scenario.rejectedWake === "upgraded"
                          ? [{ ...task, completionWake: "always" }]
                          : []
                        : [task],
                    ),
                    ...(parentIdle ? { runs: [] } : {}),
                  }
                : childProjection,
            ),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          waitForThread: (input) =>
            Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
              Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    command.type === "delegated_task.wake-policy" &&
                    scenario.rejectedWake !== undefined
                  ) {
                    checkedRejectedWake = true;
                    return yield* new OrchestratorCommandPreviouslyRejectedError({
                      commandId: command.commandId,
                      commandType: command.type,
                      detail: "Previously rejected.",
                    });
                  }
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        assert.include(result, { taskId, childThreadId, status: "running", waitTimedOut: true });
        assert.equal(
          result.next,
          scenario.rejectedWake === "missing" ? undefined : ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        );
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        parentIdle = true;
        yield* service.waitForThread(scope, {
          threadId: parentThreadId,
          untilDelegatedWorkSettled: true,
          ...budget,
        });
        assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("leaves a result undelivered when the caller goes away after its wait times out", () =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const upgrading = yield* Deferred.make<void>();
      const finishUpgrade = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<{ readonly type: string }>>([]);
      let task: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        childThreadId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.sync(() =>
              threadId === parentThreadId ? parentProjection([task]) : childProjection,
            ),
          getThreadEventSequence: () => Effect.succeed(0),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.never),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.wake-policy"
                  ? Deferred.succeed(upgrading, undefined).pipe(
                      Effect.andThen(Deferred.await(finishUpgrade)),
                    )
                  : Effect.void,
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", timeoutMs: 500 })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(500));
        yield* Deferred.await(upgrading);
        yield* Effect.sync(() => waiting.interruptUnsafe());
        task = { ...task, status: "completed", result: "Reviewed." };
        yield* Deferred.succeed(finishUpgrade, undefined);
        yield* Fiber.await(waiting);
        assert.notInclude(
          (yield* Ref.get(dispatched)).map((command) => command.type),
          "delegated_task.completion-delivery.acknowledge",
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each([
    { name: "ten-minute default", timeoutMs: undefined, budgetMs: 600_000 },
    { name: "one-hour maximum", timeoutMs: 3_600_000, budgetMs: 3_600_000 },
  ])("keeps a secret request pending for its $name", (scenario) =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () => Effect.succeed({ ...parentProjection([]), turnItems: [] }),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
              Effect.andThen(Deferred.succeed(pending, undefined)),
              Effect.as({} as never),
            );
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
            ...(scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs }),
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Ref.get(runId).pipe(
              Effect.map((id) => {
                const projection = parentProjection([]);
                return {
                  ...projection,
                  runs: projection.runs.map((run) => ({ ...run, id })),
                  turnItems: [],
                };
              }),
            ),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return (
              command.secretStatus === "pending"
                ? Queue.offer(pending, {
                    commandId: command.commandId,
                    turnItemId: command.turnItemId,
                  })
                : Effect.void
            ).pipe(Effect.as({} as never));
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("pi")]: {
                driver: ProviderDriverKind.make("pi"),
                enabled: true,
              },
              [ProviderInstanceId.make("acpRegistry")]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
              },
              [antigravityInstanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
              },
              [projectDisabledInstanceId]: { driver: ProviderDriverKind.make("codex") },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => providers),
          }),
          adapterRegistryLayer([
            codexInstanceId,
            projectDisabledInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
            disabledAntigravityInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          assert.deepEqual(capabilities.features, {
            appOwnedSubagents: true,
            cancellation: true,
            threadManagement: true,
            incrementalThreadRead: true,
          });
          const readOnly = yield* service.capabilities({ ...scope, workspaceAccess: "read_only" });
          assert.deepEqual(readOnly.features, {
            appOwnedSubagents: false,
            cancellation: false,
            threadManagement: false,
            incrementalThreadRead: true,
          });
          const owner = yield* service.capabilities({
            ...scope,
            thread: undefined,
            verifiedOwner: true,
            client: { sessionId: "owner", label: "CLI", access: "full-access" },
          });
          assert.deepEqual(owner.features, { ...readOnly.features, threadManagement: true });
          for (const result of [readOnly, owner]) {
            assert.isTrue(
              result.providers.every(
                (provider) => !provider.canRunChildTask && provider.constraints.length > 0,
              ),
            );
          }
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect(
    "reports each eligible provider's delegated concurrency limit in capabilities and omits disabled or unavailable ones",
    () =>
      Effect.gen(function* () {
        const glmInstanceId = ProviderInstanceId.make("glm-acp");
        const genericAcpInstanceId = ProviderInstanceId.make("generic-acp");
        const disabledInstanceId = ProviderInstanceId.make("disabled-codex");
        const projectDisabledInstanceId = ProviderInstanceId.make("project-disabled-codex");
        const unadaptedInstanceId = ProviderInstanceId.make("unadapted");

        const providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: glmInstanceId,
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "glm-5.4",
          }),
          providerSnapshot({
            instanceId: genericAcpInstanceId,
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "custom-acp",
          }),
          providerSnapshot({
            instanceId: disabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: unadaptedInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ];

        const adapterLimits = new Map<ProviderInstanceId, number | undefined>([
          [codexInstanceId, 32],
          [glmInstanceId, 3],
          [genericAcpInstanceId, undefined],
          [disabledInstanceId, 32],
          [projectDisabledInstanceId, 32],
        ]);

        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [glmInstanceId]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
              },
              [genericAcpInstanceId]: {
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
              },
              [projectDisabledInstanceId]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
              },
              [unadaptedInstanceId]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
              },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
              },
            },
          }),
          providerRegistryLayer(providers),
          Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
              list: () => Effect.succeed([...adapterLimits.keys()]),
              get: (instanceId) =>
                adapterLimits.has(instanceId)
                  ? Effect.succeed({
                      instanceId,
                      ...(adapterLimits.get(instanceId) === undefined
                        ? {}
                        : { maxConcurrentDelegatedSessions: adapterLimits.get(instanceId) }),
                    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
                  : Effect.fail(
                      new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                        instanceId,
                      }),
                    ),
            }),
          ),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const encoded = yield* encodeCapabilities(capabilities);
          const byId = new Map(
            encoded.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          assert.equal(byId.get(codexInstanceId)?.maxConcurrent, 32);
          assert.equal(byId.get(glmInstanceId)?.maxConcurrent, 3);
          assert.equal(byId.get(genericAcpInstanceId)?.maxConcurrent, 12);
          assert.isFalse(Object.hasOwn(byId.get(disabledInstanceId)!, "maxConcurrent"));
          assert.isFalse(Object.hasOwn(byId.get(projectDisabledInstanceId)!, "maxConcurrent"));
          assert.isFalse(Object.hasOwn(byId.get(unadaptedInstanceId)!, "maxConcurrent"));
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("reports provider and model-specific quota blocks in capabilities", () =>
    Effect.gen(function* () {
      const checkedAt = "2026-09-13T00:00:00.000Z";
      const resetsAt = "2026-09-13T01:00:00.000Z";
      const window = {
        id: "primary",
        kind: "session",
        label: "Session",
        usedPercent: 100,
      } as const;
      const timed = { checkedAt, windows: [{ ...window, resetsAt }] };
      const limits = {
        timed,
        zero: { checkedAt, windows: [], zeroSpendCap: true },
        resetless: { checkedAt, windows: [window] },
        healthy: { checkedAt, windows: [{ ...window, usedPercent: 30, resetsAt }] },
        unknown: undefined,
        failed: { ...timed, lastProbeFailed: true },
        model: { checkedAt, windows: [{ ...window, modelIds: ["codex-only"], resetsAt }] },
        upstream: { checkedAt, windows: [{ ...window, providerIds: ["upstream"] }] },
      } satisfies Record<string, ServerProvider["usageLimits"]>;
      const providers = Object.entries(limits).map(([id, usageLimits]) => ({
        ...providerSnapshot({
          instanceId: ProviderInstanceId.make(id),
          driver: ProviderDriverKind.make("codex"),
          model: id === "model" ? "codex-only" : "gpt-5.4",
        }),
        ...(usageLimits === undefined ? {} : { usageLimits }),
      }));
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("model")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
            },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
        }),
        adapterRegistryLayer(providers.map(({ instanceId }) => instanceId)),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* TestClock.setTime(Date.parse(checkedAt));
        const capabilities = yield* service.capabilities(scope);
        const encoded = yield* encodeCapabilities(capabilities);
        const reported = encoded.providers.flatMap(({ providerInstanceId, quotaBlockedUntil }) =>
          quotaBlockedUntil === undefined ? [] : [[providerInstanceId, quotaBlockedUntil]],
        );
        assert.deepEqual(reported, [
          ["timed", resetsAt],
          ["zero", null],
          ["resetless", null],
        ]);
        assert.deepEqual(
          encoded.providers.find(({ providerInstanceId }) => providerInstanceId === "model")
            ?.modelBlocks,
          [{ model: "codex-only", blockedUntil: resetsAt }],
        );
        const withoutQuota = {
          ...encoded,
          providers: encoded.providers.map(
            ({ quotaBlockedUntil: _quota, ...provider }) => provider,
          ),
        };
        assert.isAtMost(
          Buffer.byteLength(JSON.stringify(encoded)) -
            Buffer.byteLength(JSON.stringify(withoutQuota)),
          100,
        );
        yield* TestClock.adjust("1 hour");
        const afterReset = yield* service.capabilities(scope);
        assert.notProperty(afterReset.providers[0]!, "quotaBlockedUntil");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  describe("delegation guidance", () => {
    const roster = {
      id: "repo-review",
      name: "Repo Review",
      keywords: ["repo review"],
      seats: [{ id: "reviewer" }],
    };

    const dependenciesWithProjectFile = (input: {
      readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
      readonly projectFile?: string;
      readonly getById?: ProjectService.ProjectService["Service"]["getById"];
    }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-mcp-guidance-",
        });
        if (input.projectFile !== undefined) {
          yield* fileSystem.writeFileString(`${workspaceRoot}/hobotnica.json`, input.projectFile);
        }
        return Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest(input.settings),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({
            getById:
              input.getById ??
              (() => Effect.succeedSome({ id: projectId, workspaceRoot, scripts: [] } as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
      }).pipe(Effect.provide(NodeServices.layer));

    it.effect("returns operator and project delegation guidance as separate fields", () =>
      Effect.gen(function* () {
        const dependencies = yield* dependenciesWithProjectFile({
          settings: { delegationGuidance: "Keep Gemini credits for reviews." },
          projectFile: JSON.stringify({
            delegationGuidance: "  Run vp run check:changed in every implementation seat.  ",
            teamRosters: [roster],
          }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const encoded = yield* encodeCapabilities(yield* service.capabilities(scope));
          assert.equal(encoded.operatorGuidance, "Keep Gemini credits for reviews.");
          assert.equal(
            encoded.projectGuidance,
            "Run vp run check:changed in every implementation seat.",
          );
          assert.deepEqual(
            encoded.rosters?.map(({ id }) => id),
            ["repo-review"],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
    );

    it.effect("omits blank or unset delegation guidance and keeps the project file's rosters", () =>
      Effect.gen(function* () {
        const dependencies = yield* dependenciesWithProjectFile({
          projectFile: JSON.stringify({ delegationGuidance: "   ", teamRosters: [roster] }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const encoded = yield* encodeCapabilities(yield* service.capabilities(scope));
          assert.notProperty(encoded, "operatorGuidance");
          assert.notProperty(encoded, "projectGuidance");
          assert.deepEqual(
            encoded.rosters?.map(({ id }) => id),
            ["repo-review"],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
    );

    it.effect("returns only operatorGuidance to an outside client", () =>
      Effect.gen(function* () {
        let projectLookups = 0;
        const dependencies = yield* dependenciesWithProjectFile({
          settings: { delegationGuidance: "Keep Gemini credits for reviews." },
          getById: () =>
            Effect.sync(() => {
              projectLookups += 1;
              return Option.none();
            }),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const encoded = yield* encodeCapabilities(
            yield* service.capabilities(makeScope({ ...scope, thread: undefined })),
          );
          assert.equal(encoded.operatorGuidance, "Keep Gemini credits for reviews.");
          assert.notProperty(encoded, "projectGuidance");
          assert.equal(projectLookups, 0);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
    );
  });

  it.effect("blocks an observed usage-limit reset in capabilities until it passes", () =>
    Effect.gen(function* () {
      const checkedAt = "2026-09-13T00:00:00.000Z";
      const resetsAt = "2026-09-13T01:00:00.000Z";
      const limitedInstanceId = ProviderInstanceId.make("glm");
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          // The projection read returns only the resets still ahead of now.
          getUsageLimitObservations: (now) =>
            Effect.succeed(
              DateTime.toEpochMillis(now) < Date.parse(resetsAt)
                ? [
                    {
                      providerInstanceId: limitedInstanceId,
                      model: "glm-5.4",
                      limitedUntil: resetsAt,
                    },
                  ]
                : [],
            ),
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [limitedInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: limitedInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "glm-5.4",
            }),
          ]),
        }),
        adapterRegistryLayer([limitedInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* TestClock.setTime(Date.parse(checkedAt));
        const limited = yield* encodeCapabilities(yield* service.capabilities(scope));
        // No quota snapshot exists: the block comes from a failed run alone.
        assert.notProperty(limited.providers[0]!, "quotaBlockedUntil");
        assert.deepEqual(limited.providers[0]?.modelBlocks, [
          { model: "glm-5.4", blockedUntil: resetsAt },
        ]);
        yield* TestClock.adjust("1 hour");
        const afterReset = yield* encodeCapabilities(yield* service.capabilities(scope));
        assert.notProperty(afterReset.providers[0]!, "modelBlocks");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("lists capabilities without blocks when the usage-limit read fails", () =>
    Effect.gen(function* () {
      const glmInstanceId = ProviderInstanceId.make("glm");
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          getUsageLimitObservations: () =>
            Effect.fail(
              new OrchestratorProjectionError({
                threadId: parentThreadId,
                cause: new Error("projection unavailable"),
              }),
            ),
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [glmInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
          },
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: glmInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "glm-5.4",
            }),
          ]),
        }),
        adapterRegistryLayer([glmInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const listed = yield* encodeCapabilities(yield* service.capabilities(scope));
        assert.deepEqual(
          listed.providers[0]?.models.map(({ id }) => id),
          ["glm-5.4"],
        );
        assert.notProperty(listed.providers[0]!, "modelBlocks");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                  ],
                  promptInjectedValues: ["high"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) => model(slug, { isLegacy: slug === "oc/m03" })),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (search?: string) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getUsageLimitObservations: () => Effect.succeed([]),
                  getThreadRecords: () =>
                    Effect.succeed(
                      parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                    ),
                }),
                ServerSettings.layerTest({
                  favorites: [
                    { provider: codexInstanceId, model: "gpt-4" },
                    { provider: opencodeInstanceId, model: "oc/m10" },
                  ],
                  providerModelPreferences: {
                    [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
                  },
                }),
                providerRegistryLayer(catalog),
                adapterRegistryLayer([codexInstanceId, opencodeInstanceId]),
                Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          ),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect(
      "multi-word search narrows with AND first and falls back to OR across providers when AND matches nothing",
      () =>
        Effect.gen(function* () {
          const antigravityInstanceId = ProviderInstanceId.make("antigravity");
          const glmInstanceId = ProviderInstanceId.make("glm");
          const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
          const multiCatalog: ReadonlyArray<ServerProvider> = [
            {
              ...providerSnapshot({
                instanceId: antigravityInstanceId,
                driver: ProviderDriverKind.make("antigravity"),
              }),
              displayName: "Antigravity",
              models: [
                model("gemini-4-neon", { name: "Gemini 4 Neon" }),
                model("gemini-4-pro", { name: "Gemini 4 Pro" }),
              ],
            },
            {
              ...providerSnapshot({
                instanceId: glmInstanceId,
                driver: ProviderDriverKind.make("acpRegistry"),
              }),
              displayName: "GLM",
              models: [
                model("glm-5", { name: "GLM 5" }),
                model("glm-4.5-air", { name: "GLM 4.5 Air" }),
                model("glm-3", { name: "GLM 3", isLegacy: true }),
              ],
            },
            {
              ...providerSnapshot({
                instanceId: claudeInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
              }),
              displayName: "Claude",
              models: [
                model("claude-opus-4-6", { name: "Claude Opus 4.6" }),
                model("claude-sonnet-4-6", { name: "Claude Sonnet 4.6" }),
              ],
            },
            {
              ...providerSnapshot({
                instanceId: opencodeInstanceId,
                driver: ProviderDriverKind.make("opencode"),
              }),
              displayName: "OpenCode",
              models: [
                model("zhipu/glm-5", { name: "GLM 5" }),
                model("google/gemini-4-neon", { name: "Gemini 4 Neon" }),
                model("openai/gpt-6", { name: "GPT 6" }),
              ],
            },
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
              }),
              displayName: "Codex",
              models: [model("gpt-6", { name: "Sol" })],
            },
          ];

          const searchResult = (query: string) =>
            Effect.gen(function* () {
              const service = yield* OrchestratorMcpService.OrchestratorMcpService;
              return yield* service.capabilities(scope, { search: query });
            }).pipe(
              Effect.provide(
                layerOrchestratorService.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      NodeServices.layer,
                      NodeCrypto.layer,
                      Layer.mock(ThreadManagementService.ThreadManagementService)({
                        getUsageLimitObservations: () => Effect.succeed([]),
                        getThreadRecords: () =>
                          Effect.succeed(
                            parentProjection([], { instanceId: codexInstanceId, model: "gpt-6" }),
                          ),
                      }),
                      ServerSettings.layerTest(),
                      providerRegistryLayer(multiCatalog),
                      adapterRegistryLayer([
                        antigravityInstanceId,
                        glmInstanceId,
                        claudeInstanceId,
                        opencodeInstanceId,
                        codexInstanceId,
                      ]),
                      Layer.mock(ProjectService.ProjectService)({
                        getById: () => Effect.succeedNone,
                      }),
                      Layer.mock(SecretRequests.SecretRequests)({}),
                    ),
                  ),
                ),
              ),
            );

          // Zero models match both "neon" AND "glm", so OR fallback returns Antigravity's Neon,
          // OpenCode's matches, AND GLM's default catalog (since "neon" matched elsewhere).
          const neonGlm = yield* searchResult("neon glm");
          assert.equal(neonGlm.searchMatchMode, "any");
          assert.deepEqual(listing(neonGlm), [
            { id: antigravityInstanceId, models: ["gemini-4-neon"], omitted: 0 },
            { id: glmInstanceId, models: ["glm-5", "glm-4.5-air"], omitted: 1 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            { id: opencodeInstanceId, models: ["zhipu/glm-5", "google/gemini-4-neon"], omitted: 0 },
            { id: codexInstanceId, models: [], omitted: 0 },
          ]);

          // Naming two providers lists both providers' catalogs in OR fallback.
          const codexClaude = yield* searchResult("codex claude");
          assert.equal(codexClaude.searchMatchMode, "any");
          assert.deepEqual(listing(codexClaude), [
            { id: antigravityInstanceId, models: [], omitted: 0 },
            { id: glmInstanceId, models: [], omitted: 0 },
            { id: claudeInstanceId, models: ["claude-opus-4-6", "claude-sonnet-4-6"], omitted: 0 },
            { id: opencodeInstanceId, models: [], omitted: 0 },
            { id: codexInstanceId, models: ["gpt-6"], omitted: 0 },
          ]);

          // Naming one provider plus another provider's model returns both in OR fallback.
          const glmOpus = yield* searchResult("glm opus");
          assert.equal(glmOpus.searchMatchMode, "any");
          assert.deepEqual(listing(glmOpus), [
            { id: antigravityInstanceId, models: [], omitted: 0 },
            { id: glmInstanceId, models: ["glm-5", "glm-4.5-air"], omitted: 1 },
            { id: claudeInstanceId, models: ["claude-opus-4-6"], omitted: 0 },
            { id: opencodeInstanceId, models: ["zhipu/glm-5"], omitted: 0 },
            { id: codexInstanceId, models: [], omitted: 0 },
          ]);

          // Zero models match both "neon" AND "glm-5", so OR fallback returns both in one call.
          const orFallback = yield* searchResult("neon glm-5");
          assert.equal(orFallback.searchMatchMode, "any");
          assert.deepEqual(listing(orFallback), [
            { id: antigravityInstanceId, models: ["gemini-4-neon"], omitted: 0 },
            { id: glmInstanceId, models: ["glm-5"], omitted: 0 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            { id: opencodeInstanceId, models: ["zhipu/glm-5", "google/gemini-4-neon"], omitted: 0 },
            { id: codexInstanceId, models: [], omitted: 0 },
          ]);

          // Punctuation delimiters and edge punctuation normalize while preserving internal `-`, `.`, `/`, `:`.
          const punctuatedOr = yield* searchResult("gpt-6, (neon); glm-4.5-air:");
          assert.equal(punctuatedOr.searchMatchMode, "any");
          assert.deepEqual(listing(punctuatedOr), [
            { id: antigravityInstanceId, models: ["gemini-4-neon"], omitted: 0 },
            { id: glmInstanceId, models: ["glm-4.5-air"], omitted: 0 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            {
              id: opencodeInstanceId,
              models: ["google/gemini-4-neon", "openai/gpt-6"],
              omitted: 0,
            },
            { id: codexInstanceId, models: ["gpt-6"], omitted: 0 },
          ]);
          const punctuatedSingle = yield* searchResult("(zhipu/glm-5,)");
          assert.isUndefined(punctuatedSingle.searchMatchMode);
          assert.deepEqual(listing(punctuatedSingle), [
            { id: antigravityInstanceId, models: [], omitted: 0 },
            { id: glmInstanceId, models: [], omitted: 0 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            { id: opencodeInstanceId, models: ["zhipu/glm-5"], omitted: 0 },
            { id: codexInstanceId, models: [], omitted: 0 },
          ]);
          const punctuatedTrailing = yield* searchResult("gpt-6,");
          assert.isUndefined(punctuatedTrailing.searchMatchMode);
          assert.deepEqual(listing(punctuatedTrailing), [
            { id: antigravityInstanceId, models: [], omitted: 0 },
            { id: glmInstanceId, models: [], omitted: 0 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            { id: opencodeInstanceId, models: ["openai/gpt-6"], omitted: 0 },
            { id: codexInstanceId, models: ["gpt-6"], omitted: 0 },
          ]);

          // OR fallback must NOT dump a provider's default catalog when one word names the provider
          // and another names a non-matching model that matched nothing anywhere.
          for (const query of [
            "codex no-such-model",
            "claude no-such-model",
            "antigravity no-such-model",
          ]) {
            const unmatchedWithProvider = yield* searchResult(query);
            assert.equal(unmatchedWithProvider.searchMatchMode, "any", query);
            assert.deepEqual(
              listing(unmatchedWithProvider),
              [
                { id: antigravityInstanceId, models: [], omitted: 0 },
                { id: glmInstanceId, models: [], omitted: 0 },
                { id: claudeInstanceId, models: [], omitted: 0 },
                { id: opencodeInstanceId, models: [], omitted: 0 },
                { id: codexInstanceId, models: [], omitted: 0 },
              ],
              query,
            );
          }
          // For "glm no-such-model", the glm provider does not dump its catalog; opencode still
          // matches its model whose slug contains "glm".
          const glmUnmatched = yield* searchResult("glm no-such-model");
          assert.equal(glmUnmatched.searchMatchMode, "any");
          assert.deepEqual(listing(glmUnmatched), [
            { id: antigravityInstanceId, models: [], omitted: 0 },
            { id: glmInstanceId, models: [], omitted: 0 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            { id: opencodeInstanceId, models: ["zhipu/glm-5"], omitted: 0 },
            { id: codexInstanceId, models: [], omitted: 0 },
          ]);
          const codexNeon = yield* searchResult("codex neon");
          assert.equal(codexNeon.searchMatchMode, "any");
          assert.deepEqual(listing(codexNeon), [
            { id: antigravityInstanceId, models: ["gemini-4-neon"], omitted: 0 },
            { id: glmInstanceId, models: [], omitted: 0 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            { id: opencodeInstanceId, models: ["google/gemini-4-neon"], omitted: 0 },
            { id: codexInstanceId, models: ["gpt-6"], omitted: 0 },
          ]);

          // "claude opus" matches via AND, so Sonnet stays excluded and searchMatchMode is omitted.
          const andMatch = yield* searchResult("claude opus");
          assert.isUndefined(andMatch.searchMatchMode);
          assert.deepEqual(listing(andMatch), [
            { id: antigravityInstanceId, models: [], omitted: 0 },
            { id: glmInstanceId, models: [], omitted: 0 },
            { id: claudeInstanceId, models: ["claude-opus-4-6"], omitted: 0 },
            { id: opencodeInstanceId, models: [], omitted: 0 },
            { id: codexInstanceId, models: [], omitted: 0 },
          ]);

          // Completely unmatched multi-word queries stay empty across all providers.
          const unmatched = yield* searchResult("no-such-alpha no-such-beta");
          assert.equal(unmatched.searchMatchMode, "any");
          assert.deepEqual(listing(unmatched), [
            { id: antigravityInstanceId, models: [], omitted: 0 },
            { id: glmInstanceId, models: [], omitted: 0 },
            { id: claudeInstanceId, models: [], omitted: 0 },
            { id: opencodeInstanceId, models: [], omitted: 0 },
            { id: codexInstanceId, models: [], omitted: 0 },
          ]);
        }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4" },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<unknown> = [];
        let child = childProjection;
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: museInstanceId,
          model,
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(commands.length > 0 ? [task] : [])
                  : child,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                if (command.type === "delegated_task.request") {
                  child = makeThreadProjection({
                    thread: {
                      id: childThreadId,
                      title: "Child",
                      modelSelection: command.modelSelection,
                    },
                  });
                }
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              provider(availability === "already advertised" ? model : "muse-spark-1.3"),
            ]),
            refreshInstance: (instanceId) =>
              Effect.sync(() => {
                refreshedInstances.push(instanceId);
                return [provider(availability === "still unavailable" ? "muse-spark-1.3" : model)];
              }),
          }),
          adapterRegistryLayer([museInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: museInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [museInstanceId],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("delegates to a model only the parent project's folder config advertises", () =>
    Effect.gen(function* () {
      const opencodeInstanceId = ProviderInstanceId.make("opencode");
      const workspaceRoot = "/work/uni";
      const model = "uni/medium-local";
      const machineModels = [
        { slug: "opencode/big-pickle", name: "Big Pickle", isCustom: false, capabilities: null },
      ];
      const opencode: ServerProvider = {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: machineModels,
        workspaceSnapshots: [
          {
            cwd: workspaceRoot,
            checkedAt: "2026-09-13T00:00:00.000Z",
            slashCommands: [],
            skills: [],
            models: [
              ...machineModels,
              { slug: model, name: "Medium Local", isCustom: false, capabilities: null },
            ],
          },
        ],
      };
      const machine = { ...opencode, workspaceSnapshots: [] };
      let current: ServerProvider = machine;
      const directories: Array<string> = [];
      const commands: Array<unknown> = [];
      let child = childProjection;
      const task: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: opencodeInstanceId,
        model,
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [])
                : child,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              if (command.type === "delegated_task.request") {
                child = makeThreadProjection({
                  thread: {
                    id: childThreadId,
                    title: "Child",
                    modelSelection: command.modelSelection,
                  },
                });
              }
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => [current]),
          refreshInstance: () => Effect.succeed([machine]),
          refreshWorkspaceSnapshot: (input) =>
            Effect.sync(() => {
              if (input.modelsOnly || input.scanCwd === workspaceRoot) current = opencode;
              return [current];
            }),
        }),
        adapterRegistryLayer([opencodeInstanceId]),
        Layer.mock(ProjectService.ProjectService)({
          workspaceScanDirectory: (cwd) => {
            directories.push(cwd);
            return Effect.succeed(cwd);
          },
          getById: () => Effect.succeedSome({ id: projectId, workspaceRoot, scripts: [] } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope, { search: "local" });
        assert.deepEqual(
          capabilities.providers
            .find((provider) => provider.providerInstanceId === opencodeInstanceId)
            ?.models.map((listed) => listed.id),
          [model],
        );
        assert.deepEqual(directories, []);
        // A missing model at delegation time still triggers the full workspace retry.
        current = machine;
        const result = yield* service.delegateTask(scope, {
          task: "Review the change.",
          target: { providerInstanceId: opencodeInstanceId, model },
          mode: "async",
          clientRequestId: "folder-scoped-model",
        });
        assert.equal(result.model, model);
        assert.deepEqual(directories, [workspaceRoot]);
        assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
          instanceId: opencodeInstanceId,
          model,
        });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("gives a worktree child in a project whose folder holds several repositories", () =>
    Effect.gen(function* () {
      // A plain project folder: Git finds no repository at its root, only in a/ and b/.
      const workspaceRoot = "/work/several-repos";
      const commands: Array<unknown> = [];
      const task: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? (() => {
                    const parent = parentProjection(commands.length > 0 ? [task] : []);
                    return {
                      ...parent,
                      thread: { ...parent.thread, worktreePath: null },
                    } as OrchestrationV2ThreadProjection;
                  })()
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "parent",
              workspaceRoot,
              scripts: [],
            } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      const notARepository = (cwd: string) =>
        new GitCommandError({
          operation: "GitVcsDriver.resolveCommit",
          command: "git rev-parse --verify HEAD^{commit}",
          cwd,
          detail: "fatal: not a git repository (or any of the parent directories): .git",
        });
      const layerService = OrchestratorMcpService.layer.pipe(
        Layer.provide(layerTestSubagentActivity),
        Layer.provide(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(true),
            worktreesDirectory: Effect.succeed("/worktrees"),
          }),
        ),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
          }),
        ),
        Layer.provide(dependencies),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service
          .delegateTask(scope, {
            task: "Add a line to a/README.md.",
            isolation: "worktree",
            mode: "async",
            clientRequestId: "worktree-several-repos",
          })
          .pipe(Effect.result);
        assert.isTrue(
          Result.isSuccess(result),
          `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
        );
        assert.equal(
          (commands[0] as { workspaceStrategy?: { type: string } }).workspaceStrategy?.type,
          "worktree",
        );
      }).pipe(Effect.provide(layerService));
    }),
  );

  it.effect("warns a worktree delegate about the project setup script, naming the case", () =>
    Effect.gen(function* () {
      const workspaceRoot = "/work/setup-script";
      const siblingId = ThreadId.make("thread:mcp-providers-setup-sibling");
      const checkoutWarning =
        '1 thread is active in this checkout ("Other" (thread:mcp-providers-setup-sibling)). Use isolation: "worktree" to avoid concurrent edits.';
      const seatsWarning =
        '2 wave seats can share this checkout concurrently (seatIndex 0, seatIndex 1). Use isolation: "worktree" to avoid concurrent edits.';
      const setupScript = (async: boolean): ProjectScript => ({
        id: "setup",
        name: "Setup Worktree",
        command: "vp i",
        runOnWorktreeCreate: true,
        async,
      });
      interface Scene {
        readonly scripts: ReadonlyArray<ProjectScript>;
        readonly runtimeMode?: RuntimeMode;
        readonly busySibling?: boolean;
        /** Collects each command the scene dispatches. */
        readonly commands?: Array<OrchestrationV2ServerCommand>;
      }
      // Each scene builds its own service so the parent's mode and the project's scripts vary.
      const scene = (input: Scene) => {
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
          result: null,
        };
        const base = parentProjection([]);
        // The task exists on the parent only once dispatch has recorded it.
        let dispatched = false;
        const parent: OrchestrationV2ThreadProjection = {
          ...base,
          thread: {
            ...base.thread,
            worktreePath: null,
            runtimeMode: input.runtimeMode ?? "full-access",
          },
        };
        const sibling = {
          ...makeThreadShell({ id: siblingId }),
          title: "Other",
          projectId,
          worktreePath: null,
          activityRunStatus: "running",
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            // delegate_wave reads the admitted wave back for its members; none recorded here.
            getWave: () => Effect.undefined,
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? ({
                      ...parent,
                      subagents: dispatched ? [task] : [],
                    } as OrchestrationV2ThreadProjection)
                  : childProjection,
              ),
            getShellSnapshot: () =>
              Effect.succeed({
                threads: input.busySibling === true ? [sibling] : [],
                archivedThreads: [],
              } as never),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched = true;
                input.commands?.push(command);
                const storedEvents = [{ event: { type: "subagent.updated", payload: task } }];
                return (
                  command.type === "wave.request" && command.manifest !== undefined
                    ? {
                        sequence: 1,
                        storedEvents,
                        wave: {
                          waveId: "wave-setup-script",
                          memberCount: command.manifest.seats.length,
                        },
                      }
                    : { sequence: 1, storedEvents }
                ) as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
            getById: () =>
              Effect.succeedSome({
                id: projectId,
                title: "parent",
                workspaceRoot,
                scripts: input.scripts,
              } as never),
            snapshot: Effect.succeed({ projects: [{ id: projectId, workspaceRoot }] } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        return OrchestratorMcpService.layer.pipe(
          Layer.provide(layerTestSubagentActivity),
          Layer.provide(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(true),
              worktreesDirectory: Effect.succeed("/worktrees"),
            }),
          ),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: () =>
                Effect.fail(
                  new GitCommandError({
                    operation: "test",
                    command: "git rev-parse --show-toplevel",
                    cwd: workspaceRoot,
                    detail: "not a repository",
                  }),
                ),
            }),
          ),
          Layer.provide(dependencies),
        );
      };
      const runTask = (input: Scene, isolation: "shared" | "worktree") =>
        Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Add a line to README.md.",
            isolation,
            mode: "async",
            clientRequestId: `setup-script-task-${isolation}`,
          });
          return result.warnings ?? [];
        }).pipe(Effect.provide(scene(input)));
      const runWave = (input: Scene, seats: ReadonlyArray<"shared" | "worktree">) =>
        Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateWave(scope, {
            clientRequestId: "setup-script-wave",
            tasks: seats.map((isolation, seatIndex) => ({
              task: `Seat ${seatIndex}`,
              isolation,
            })),
          });
          return result.warnings ?? [];
        }).pipe(Effect.provide(scene(input)));
      // The brief of each worktree child the scene dispatched, in dispatch order.
      const worktreeBriefs = (commands: ReadonlyArray<OrchestrationV2ServerCommand>) =>
        commands.flatMap((command) =>
          command.type === "delegated_task.request"
            ? command.workspaceStrategy === undefined
              ? []
              : [command.task]
            : command.type === "wave.request" && command.manifest !== undefined
              ? command.manifest.seats.flatMap((seat) =>
                  seat.workspaceStrategy === undefined ? [] : [seat.brief],
                )
              : [],
        );

      const capabilities = (input: Scene) =>
        Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return (yield* encodeCapabilities(yield* service.capabilities(scope))).worktreeSetup;
        }).pipe(Effect.provide(scene(input)));
      assert.deepEqual(yield* capabilities({ scripts: [setupScript(true)] }), {
        name: "Setup Worktree",
        mode: "parallel",
      });
      assert.deepEqual(yield* capabilities({ scripts: [setupScript(false)] }), {
        name: "Setup Worktree",
        mode: "blocking",
      });
      assert.deepEqual(
        yield* capabilities({ scripts: [setupScript(true)], runtimeMode: "approval-required" }),
        { name: "Setup Worktree", mode: "skipped" },
      );
      assert.isUndefined(yield* capabilities({ scripts: [] }));
      assert.isUndefined(
        yield* capabilities({ scripts: [{ ...setupScript(true), stopOnSettle: true }] }),
      );

      // A task: one warning for a worktree, naming whether and when the script runs.
      assert.deepEqual(yield* runTask({ scripts: [setupScript(true)] }, "worktree"), [
        'The project setup script "Setup Worktree" runs in parallel with this child. Check hobotnica_worktree_status in the child for the result.',
      ]);
      assert.deepEqual(yield* runTask({ scripts: [setupScript(false)] }, "worktree"), [
        'The project setup script "Setup Worktree" must succeed before starting this child.',
      ]);
      assert.deepEqual(
        yield* runTask(
          { scripts: [setupScript(true)], runtimeMode: "approval-required" },
          "worktree",
        ),
        [
          'The project setup script "Setup Worktree" is skipped for this child under this thread\'s permissions.',
        ],
      );
      assert.deepEqual(yield* runTask({ scripts: [setupScript(true)] }, "shared"), []);
      assert.deepEqual(yield* runTask({ scripts: [] }, "worktree"), []);

      // A wave: one warning for all its worktree seats, still naming the case.
      assert.deepEqual(
        yield* runWave({ scripts: [setupScript(true)] }, ["worktree", "shared", "worktree"]),
        [
          'The project setup script "Setup Worktree" runs in parallel with the 2 worktree seats. Check hobotnica_worktree_status in the child for the result.',
        ],
      );
      assert.deepEqual(
        yield* runWave({ scripts: [setupScript(false)] }, ["worktree", "worktree"]),
        [
          'The project setup script "Setup Worktree" must succeed before starting the 2 worktree seats.',
        ],
      );
      assert.deepEqual(
        yield* runWave({ scripts: [setupScript(true)], runtimeMode: "approval-required" }, [
          "worktree",
          "worktree",
          "worktree",
        ]),
        [
          'The project setup script "Setup Worktree" is skipped for the 3 worktree seats under this thread\'s permissions.',
        ],
      );
      assert.deepEqual(yield* runWave({ scripts: [setupScript(true)] }, ["worktree"]), [
        'The project setup script "Setup Worktree" runs in parallel with the 1 worktree seat. Check hobotnica_worktree_status in the child for the result.',
      ]);
      assert.deepEqual(yield* runWave({ scripts: [setupScript(true)] }, ["shared"]), []);
      assert.deepEqual(yield* runWave({ scripts: [setupScript(true)] }, ["shared", "shared"]), [
        seatsWarning,
      ]);

      // The setup warning is last, after the checkout lines C4 ordered.
      const oneSeatWarning =
        'The project setup script "Setup Worktree" runs in parallel with the 1 worktree seat. Check hobotnica_worktree_status in the child for the result.';
      assert.deepEqual(
        yield* runWave({ scripts: [setupScript(true)], busySibling: true }, [
          "shared",
          "shared",
          "worktree",
        ]),
        [checkoutWarning, seatsWarning, oneSeatWarning],
      );
      const withoutScript = yield* runWave({ scripts: [], busySibling: true }, [
        "shared",
        "shared",
        "worktree",
      ]);
      assert.equal(withoutScript[0], checkoutWarning);
      assert.lengthOf(withoutScript, 2);

      // A `stopOnSettle` setup script is a server: no warning, and the child's brief goes out as
      // the caller wrote it.
      const serverScript: ProjectScript = { ...setupScript(false), stopOnSettle: true };
      const taskCommands: Array<OrchestrationV2ServerCommand> = [];
      assert.deepEqual(
        yield* runTask({ scripts: [serverScript], commands: taskCommands }, "worktree"),
        [],
      );
      assert.deepEqual(worktreeBriefs(taskCommands), ["Add a line to README.md."]);
      const waveCommands: Array<OrchestrationV2ServerCommand> = [];
      assert.deepEqual(
        yield* runWave({ scripts: [serverScript], commands: waveCommands }, ["worktree"]),
        [],
      );
      assert.deepEqual(worktreeBriefs(waveCommands), ["Seat 0"]);
    }),
  );

  // The child's launch has to carry the parent's branch, not only its commit.
  it.live("names the parent's branch as a worktree child's base", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const workspaceRoot = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-base-" }),
      );
      for (const args of [
        ["init", "-b", "main"],
        ["config", "user.email", "delegate@example.test"],
        ["config", "user.name", "Delegate"],
        ["commit", "--allow-empty", "-m", "main"],
        ["checkout", "-b", "release"],
        ["commit", "--allow-empty", "-m", "release"],
      ]) {
        yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
      }
      const commands: Array<unknown> = [];
      const task: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getWave: () => Effect.undefined,
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? (() => {
                    const parent = parentProjection(commands.length > 0 ? [task] : []);
                    return {
                      ...parent,
                      thread: { ...parent.thread, worktreePath: null, branch: "release" },
                    } as OrchestrationV2ThreadProjection;
                  })()
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              if (command.type === "wave.request") {
                return {
                  sequence: 1,
                  storedEvents: [],
                  ...(command.manifest === undefined
                    ? {}
                    : {
                        wave: {
                          waveId: "wave-base-ref",
                          memberCount: command.manifest.seats.length,
                        },
                      }),
                } as never;
              }
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "parent",
              workspaceRoot,
              scripts: [],
            } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          isNonGitProject: () => Effect.succeed(false),
          worktreesDirectory: Effect.succeed("/worktrees"),
        }),
        Layer.succeed(GitVcsDriver.GitVcsDriver, git),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.delegateTask(scope, {
          task: "Change a and b together.",
          isolation: "worktree",
          mode: "async",
          clientRequestId: "worktree-parent-branch",
        });
        const workspaceStrategy = (commands[0] as { workspaceStrategy?: unknown })
          .workspaceStrategy;
        assert.include(
          JSON.stringify(workspaceStrategy),
          "release",
          "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
        );

        commands.length = 0;
        yield* service.delegateWave(scope, {
          clientRequestId: "wave-top-level-base-ref",
          baseRef: "main",
          tasks: [
            { task: "Seat using wave baseRef", isolation: "worktree" },
            { task: "Seat overriding baseRef", isolation: "worktree", baseRef: "release" },
            {
              task: "Seat with branch inheriting wave baseRef",
              isolation: "worktree",
              branch: "fix-seat",
            },
          ],
        });
        const manifestCommand = commands.find(
          (
            command,
          ): command is {
            manifest: {
              seats: ReadonlyArray<{ workspaceStrategy?: { baseRef?: string; branch?: string } }>;
            };
          } =>
            typeof command === "object" &&
            command !== null &&
            "manifest" in command &&
            command.manifest !== undefined,
        );
        assert.deepEqual(
          manifestCommand?.manifest.seats.map((seat) => ({
            baseRef: seat.workspaceStrategy?.baseRef,
            branch: seat.workspaceStrategy?.branch,
          })),
          [
            { baseRef: "main", branch: undefined },
            { baseRef: "release", branch: undefined },
            { baseRef: "main", branch: "fix-seat" },
          ],
        );
      }).pipe(
        Effect.provide(
          OrchestratorMcpService.layer.pipe(
            Layer.provide(layerTestSubagentActivity),
            Layer.provide(dependencies),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          GitVcsDriver.layer.pipe(
            Layer.provideMerge(configTest("t3-mcp-delegate-base-")),
            Layer.provideMerge(layerNodePlatform),
          ),
        ),
      ),
      Effect.scoped,
    ),
  );

  it.effect("rejects delegation to a provider without a registered adapter", () =>
    Effect.gen(function* () {
      const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
      const forkShadow = yield* buildUnavailableProviderSnapshot({
        driverKind: "forkOnly",
        instanceId: forkOnlyInstanceId,
        reason: "Driver 'forkOnly' is not registered in this build.",
        checkedAt: "2026-09-13T00:00:00.000Z",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const byInstance = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: forkOnlyInstanceId },
            mode: "async",
            clientRequestId: "delegate-fork-1",
          })
          .pipe(Effect.flip);
        assert.equal(byInstance.code, "provider_unavailable");
        assert.isTrue(byInstance.message.includes("No V2 provider adapter is registered."));

        const byDriver = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("forkOnly") },
            mode: "async",
            clientRequestId: "delegate-fork-2",
          })
          .pipe(Effect.flip);
        assert.equal(byDriver.code, "provider_unavailable");
        assert.isTrue(
          byDriver.message.includes("No V2 provider adapter is registered for driver forkOnly."),
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports the dispatch cause instead of the generic wrapper when delegating fails", () =>
    Effect.gen(function* () {
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: new Error("refused by the orchestrator"),
              }) as never,
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      const error = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            mode: "async",
            clientRequestId: "delegate-dispatch-cause",
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      assert.equal(error.code, "orchestration_error");
      assert.equal(error.message, "Unable to create delegated task: refused by the orchestrator");
    }),
  );

  it.effect(
    "a review delegation carries the built-in verdict schema unless outputSchema says otherwise",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: new Error("refused by the orchestrator"),
                    }) as never,
                  ),
                ),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        const delegate = (input: Pick<OrchestratorMcpDelegateTaskInput, "role" | "outputSchema">) =>
          Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service
              .delegateTask(scope, { task: "Review the diff.", mode: "async", ...input })
              .pipe(Effect.flip);
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        const cases: ReadonlyArray<
          Pick<OrchestratorMcpDelegateTaskInput, "role" | "outputSchema">
        > = [
          { role: "review" },
          { role: "review", outputSchema: { type: "null" } },
          { role: "review", outputSchema: false },
          { role: "research" },
        ];
        for (const input of cases) {
          const error = yield* delegate(input);
          assert.equal(error.code, "orchestration_error");
        }
        assert.deepEqual(
          dispatched.map((command) => command.type),
          Array.from({ length: cases.length }, () => "delegated_task.request"),
        );
        const stored = dispatched.flatMap((command) =>
          command.type === "delegated_task.request" ? [command.outputSchema] : [],
        );
        assert.deepEqual(stored, [REVIEW_OUTPUT_SCHEMA, { type: "null" }, undefined, undefined]);
      }),
  );

  it.effect("omits retired batch thread creation from capabilities and service", () =>
    Effect.gen(function* () {
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      const { hasCreateThreads, features } = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const caps = yield* service.capabilities(scope);
        return {
          hasCreateThreads: "createThreads" in service,
          features: caps.features,
        };
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));

      assert.notProperty(features, "batchThreadCreation");
      assert.equal(hasCreateThreads, false);
    }),
  );

  it.effect("an unadvertised model refusal names advertised slugs to retry with", () =>
    Effect.gen(function* () {
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...codex,
            models: [
              { slug: "claude-opus-4-1", isLegacy: true },
              ...Array.from({ length: 9 }, (_, index) => ({ slug: `claude-opus-5-${index + 1}` })),
            ].map((model) => ({ ...model, name: model.slug, isCustom: false, capabilities: null })),
            version: "2.1.302",
            updateRequiredModels: [
              { slug: "claude-fable-5-2", name: "Claude Fable 5.2", minVersion: "2.1.321" },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const refuse = (model: string) =>
          service
            .delegateTask(scope, {
              task: "Summarize the diff.",
              target: { providerInstanceId: codexInstanceId, model },
              mode: "async",
              clientRequestId: `delegate-unadvertised-${model}`,
            })
            .pipe(Effect.flip);

        const prefixed = yield* refuse("anthropic/claude-opus-5-3");
        assert.equal(prefixed.code, "model_unavailable");
        assert.equal(
          prefixed.message,
          "Model anthropic/claude-opus-5-3 is not advertised by provider codex. " +
            "Did you mean claude-opus-5-3?",
        );

        const unmatched = yield* refuse("opus-5.5");
        assert.equal(
          unmatched.message,
          "Model opus-5.5 is not advertised by provider codex. Advertised models: " +
            "claude-opus-5-1, claude-opus-5-2, claude-opus-5-3, claude-opus-5-4, claude-opus-5-5, " +
            "claude-opus-5-6, claude-opus-5-7, claude-opus-5-8 and 2 more; " +
            "orchestrator_capabilities with search finds them.",
        );

        const updateRequired = yield* refuse("claude-fable-5-2");
        assert.equal(updateRequired.code, "model_unavailable");
        assert.include(updateRequired.message, "v2.1.302");
        assert.include(updateRequired.message, "2.1.321");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect(
    "suggests the native provider when a model is absent from the inherited provider and rejects hidden models",
    () =>
      Effect.gen(function* () {
        const antigravityInstanceId = ProviderInstanceId.make("antigravity");
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const disabledClaudeId = ProviderInstanceId.make("claude-disabled");
        const antigravity = {
          ...providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
          }),
          models: [
            {
              slug: "gemini-4-neon",
              name: "Gemini 4 Neon",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "gemini-3.8-flash",
              name: "Gemini 3.8 Flash",
              isCustom: false,
              capabilities: null,
            },
          ],
        } satisfies ServerProvider;
        const claude = {
          ...providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
          }),
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              aliases: ["opus", "opus-5.5"],
              isCustom: false,
              capabilities: null,
            },
          ],
        } satisfies ServerProvider;
        const disabledClaude = {
          ...claude,
          instanceId: disabledClaudeId,
        } satisfies ServerProvider;
        const neonScope = makeScope({
          environmentId: scope.environmentId,
          requestNamespace: "mcp:providers:neon",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-providers-neon",
            providerInstanceId: antigravityInstanceId,
          },
        });
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => {
              const projection = parentProjection([], {
                instanceId: antigravityInstanceId,
                model: "gemini-4-neon",
              });
              return Effect.succeed({
                ...projection,
                thread: { ...projection.thread, providerInstanceId: antigravityInstanceId },
                runs: projection.runs.map((run) => ({
                  ...run,
                  providerInstanceId: antigravityInstanceId,
                })),
              });
            },
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [disabledClaudeId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: {},
              },
            },
            providerModelPreferences: {
              [antigravityInstanceId]: {
                hiddenModels: ["gemini-3.8-flash"],
                modelOrder: [],
              },
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [disabledClaudeId]: { enabled: false },
                },
              },
            },
          }),
          providerRegistryLayer([antigravity, claude, disabledClaude]),
          adapterRegistryLayer([antigravityInstanceId, claudeInstanceId, disabledClaudeId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const inheritedOpus = yield* service
            .delegateTask(neonScope, {
              task: "Implement boss wave.",
              target: { model: "opus-5.5" },
              mode: "async",
              clientRequestId: "delegate-opus-without-provider",
            })
            .pipe(Effect.flip);
          assert.equal(inheritedOpus.code, "model_unavailable");
          assert.include(
            inheritedOpus.message,
            'Provider claudeAgent offers it as claude-opus-5-5; pass target.providerInstanceId: "claudeAgent".',
          );
          assert.notInclude(inheritedOpus.message, "claude-disabled");
          assert.notInclude(inheritedOpus.message, "gemini-3.8-flash");

          const hiddenGemini = yield* service
            .delegateTask(neonScope, {
              task: "Summarize diff.",
              target: { providerInstanceId: antigravityInstanceId, model: "gemini-3.8-flash" },
              mode: "async",
              clientRequestId: "delegate-hidden-gemini",
            })
            .pipe(Effect.flip);
          assert.equal(hiddenGemini.code, "model_unavailable");
          assert.include(
            hiddenGemini.message,
            "Model gemini-3.8-flash is hidden for provider antigravity.",
          );
          assert.include(hiddenGemini.message, "gemini-4-neon");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: altInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== codexInstanceId),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            instanceId === codexInstanceId
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId,
                    instanceId,
                  }),
                )
              : Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: altInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId, altInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ServerSettings.layerTest(),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect(
    "cross-provider delegation without a model picks the target provider's default model",
    () =>
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Review the diff.",
          title: null,
          model: "claude-opus-5-6",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        let delegated = false;
        const claudeProvider = {
          ...providerSnapshot({
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
          }),
          models: [
            {
              slug: "claude-fable-5-2",
              name: "Claude Fable 5.2",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "claude-opus-5-6",
              name: "Claude Opus 5.6",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        } satisfies ServerProvider;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(delegated ? [task] : [])
                  : childProjection,
              ),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            assertProviderInstanceEnabled: () => Effect.void,
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    delegated = true;
                  }),
                ),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: task },
                    },
                  ],
                } as never),
              ),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            claudeProvider,
          ]),
          adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          ServerSettings.layerTest(),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review the diff.",
            target: { driverKind: ProviderDriverKind.make("claudeAgent") },
            mode: "async",
            clientRequestId: "delegate-default-model-1",
          });
          assert.equal(result.status, "running");
          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 1);
          const request = commands[0] as {
            modelSelection: { instanceId: string; model: string };
          };
          assert.equal(request.modelSelection.instanceId, claudeInstanceId);
          assert.equal(request.modelSelection.model, "claude-opus-5-6");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            assertProviderInstanceEnabled: () => Effect.void,
            dispatch: (command) =>
              command.type === "delegated_task.wake-policy"
                ? Ref.update(wakePolicies, (policies) => [
                    ...policies,
                    command.completionWake,
                  ]).pipe(Effect.as({ sequence: 3, storedEvents: [] } as never))
                : Deferred.succeed(runCommitted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishDispatch)),
                    Effect.as({
                      sequence: 2,
                      storedEvents: [
                        {
                          sequence: 1,
                          commandId: null,
                          event: { type: "subagent.updated", payload: task },
                        },
                        {
                          sequence: 2,
                          commandId: null,
                          event: {
                            type: "run.created",
                            threadId: childThreadId,
                            payload: { id: childRunId, workspacePreparation: { type: "root" } },
                          },
                        },
                      ],
                    } as never),
                  ),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          ServerSettings.layerTest(),
        );
        const layerService = OrchestratorMcpService.layer.pipe(
          Layer.provide(layerTestSubagentActivity),
          Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
          Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* Effect.forkChild(
            service.delegateTask(scope, {
              task: "Summarize the diff.",
              target: { driverKind: ProviderDriverKind.make("codex") },
              mode,
              clientRequestId: `delegate-caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(Effect.provide(layerService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect(
    "retrying an accepted driver-only delegation replays even after the project disables every candidate",
    () =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const replayed = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const accepted = yield* Ref.make(false);
        const everyCandidateDisabled = yield* Ref.make(false);
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const delegation = {
          sequence: 1,
          storedEvents: [
            { sequence: 1, commandId: null, event: { type: "subagent.updated", payload: task } },
          ],
        } as never;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: (threadId) =>
              Ref.get(accepted).pipe(
                Effect.map((isAccepted) =>
                  threadId === parentThreadId
                    ? parentProjection(isAccepted ? [task] : [])
                    : childProjection,
                ),
              ),
            hasReceipt: () => Ref.get(accepted),
            isProviderInstanceEnabledForProject: () =>
              Ref.get(everyCandidateDisabled).pipe(Effect.map((disabled) => !disabled)),
            assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
              Effect.all([Ref.get(accepted), Ref.get(everyCandidateDisabled)]).pipe(
                Effect.flatMap(([isAccepted, disabled]) =>
                  isAccepted || !disabled
                    ? Effect.void
                    : Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      ),
                ),
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(Ref.set(accepted, true)),
                Effect.as(delegation),
              ),
            replayDelegatedTaskRequest: (threadId) =>
              Ref.update(replayed, (threads) => [...threads, threadId]).pipe(Effect.as(delegation)),
          }),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: altInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId, altInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          ServerSettings.layerTest(),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const first = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("codex") },
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.equal(first.status, "running");

          yield* Ref.set(everyCandidateDisabled, true);

          const retry = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("codex") },
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          });
          assert.equal(retry.status, "running");

          assert.lengthOf(yield* Ref.get(dispatched), 1);
          assert.deepEqual(yield* Ref.get(replayed), [parentThreadId]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect.each(["ordinary interrupt", "group interrupt", "group timeout"] as const)(
    "preserves the correct wake policy when a blocking delegation ends by %s",
    (exit) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const layerRegistry = ProviderAdapterRegistryTestkit.layerFromAdapters([
          {
            instanceId: codexInstanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("The child never starts: the effect worker is off."),
          },
        ]);
        const layerDatabase = SqliteTestkit.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-wait-cancelled" },
          layerRegistry,
          {
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            wrapProjectionStore: lifecycleOracle.wrapProjectionStore,
          },
        );
        const layerSettings = ServerSettings.layerTest({
          providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
        });
        const layerThreads = ThreadManagementServiceTestkit.layer.pipe(
          Layer.provideMerge(layerOrchestrator),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
          Layer.provideMerge(layerSettings),
        );
        const waiting = yield* Deferred.make<void>();
        const advertised = (model: string) =>
          providerSnapshot({ instanceId: codexInstanceId, driver, model });
        const providers = [advertised("gpt-5.4")];
        const layerWatchedThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            return {
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            } satisfies ThreadManagementService.ThreadManagementService["Service"];
          }),
        ).pipe(Layer.provideMerge(layerThreads));
        const layerTest = layerOrchestratorService.pipe(
          Layer.provideMerge(layerWatchedThreads),
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              layerRegistry,
              layerSettings,
              providerRegistryLayer(providers),
              Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
              Layer.mock(SecretRequests.SecretRequests)({}),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch(
            testCommands.threadCreate({
              commandId: CommandId.make("parent:create"),
              threadId: parentThreadId,
              projectId,
              title: "MCP parent",
              modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            }),
          );
          yield* orchestrator.dispatch(
            testCommands.messageDispatch({
              commandId: CommandId.make("parent:start"),
              threadId: parentThreadId,
              messageId: MessageId.make("parent:message"),
              text: "Delegate a review and wait for it.",
            }),
          );
          const grouped = exit !== "ordinary interrupt";
          const beforeDelegate = lifecycleOracle.observedEvents;
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
              ...(grouped ? { wakeGroup: "review" } : {}),
              target: { model: "gpt-5.4" },
              timeoutMs: 45_000,
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          if (exit === "group timeout") {
            yield* TestClock.adjust(45_000);
            assert.isTrue((yield* Fiber.join(call)).waitTimedOut);
          } else {
            yield* Fiber.interrupt(call);
          }
          assert.isAbove(lifecycleOracle.observedEvents, beforeDelegate);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(task?.completionWake, grouped ? "group_barrier" : "always");
          const retry = {
            task: "Review the change.",
            mode: "async",
            clientRequestId: "delegate-wait-cancelled",
            ...(grouped ? { wakeGroup: "review" } : {}),
            isolation: "shared",
            maxAutoContinuations: 1,
            contextMode: "none",
            runtimeMode: "inherit",
            interactionMode: "inherit",
            role: "general",
            outputSchema: false,
            target: { model: "gpt-5.4" },
          } as const;
          // The accepted task stays reachable after its model leaves the catalog.
          providers[0] = advertised("gpt-5.6");
          assert.equal((yield* service.delegateTask(scope, retry)).taskId, task?.id);
          const fresh = yield* service
            .delegateTask(scope, { ...retry, clientRequestId: "delegate-delisted" })
            .pipe(Effect.flip);
          assert.equal(fresh.code, "model_unavailable");
          for (const change of [
            { task: "Write the change." },
            { target: { providerInstanceId: codexInstanceId } },
            { outputSchema: { type: "string" } },
          ]) {
            const refusal = yield* service
              .delegateTask(scope, { ...retry, ...change })
              .pipe(Effect.flip);
            assert.equal(refusal.code, "invalid_request");
            assert.include(
              refusal.message,
              "clientRequestId already identifies a task with different input",
            );
          }
          assert.lengthOf((yield* orchestrator.getThreadProjection(parentThreadId)).subagents, 1);
        }).pipe(Effect.provide(layerTest));
      }).pipe(Effect.provide(layerNodePlatform)),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
          let delegated = false;
          const layerDependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getUsageLimitObservations: () => Effect.succeed([]),
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentModelSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: null,
                        event: { type: "subagent.updated", payload: task },
                      },
                    ],
                  } as never),
                ),
            }),
            ServerSettings.layerTest(),
            providerRegistryLayer([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver,
                model: "gpt-5.4",
                enabled: testCase.inheritedEnabled,
              }),
              providerSnapshot({
                instanceId: codexAltInstanceId,
                driver: testCase.candidateDriver,
                model: "codex-alt-model",
                enabled: testCase.peerEnabled,
              }),
            ]),
            adapterRegistryLayer(
              testCase.name === "explicit-disabled-without-adapter"
                ? [codexAltInstanceId]
                : [codexInstanceId, codexAltInstanceId],
            ),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              testCase.name === "inherited-unavailable"
                ? undefined
                : testCase.explicit
                  ? ({
                      providerInstanceId:
                        testCase.selectedInstanceId === null
                          ? codexInstanceId
                          : testCase.selectedInstanceId,
                    } as const)
                  : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        }
      }),
  );

  it.effect(
    "reports the child run's selection after a restart and the thread selection before launch",
    () =>
      Effect.gen(function* () {
        const runSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent-personal"),
          model: "claude-opus-4-6",
          options: [
            { id: "effort", value: "max" },
            { id: "fastMode", value: true },
          ],
        } as const;
        const threadSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        let hasRun = true;
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent-work"),
          model: "claude-sonnet-4-6",
          status: "running",
          result: null,
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection([task])
                  : makeThreadProjection({
                      ...childProjection,
                      thread: { ...childProjection.thread, modelSelection: threadSelection },
                      runs: hasRun
                        ? [
                            {
                              id: RunId.make("run:mcp-restarted-child"),
                              ordinal: 1,
                              status: "running",
                              modelSelection: runSelection,
                              activeAttemptId: RunAttemptId.make("attempt:mcp-restarted-child"),
                            },
                          ]
                        : [],
                      // Claude ran the requested Opus on Sonnet.
                      providerTurns: [
                        {
                          id: ProviderTurnId.make("provider-turn:mcp-restarted-child"),
                          providerThreadId: ProviderThreadId.make(
                            "provider-thread:mcp-restarted-child",
                          ),
                          nodeId: parentNodeId,
                          runAttemptId: RunAttemptId.make("attempt:mcp-restarted-child"),
                          nativeTurnRef: null,
                          status: "running",
                          startedAt: null,
                          completedAt: null,
                          ordinal: 1,
                          model: "claude-sonnet-4-6",
                        },
                      ],
                    }),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          for (const [selection, executedModel] of [
            [runSelection, "claude-sonnet-4-6"],
            [threadSelection, null],
          ] as const) {
            const result = yield* service.taskStatus(scope, { taskId });
            assert.equal(result.providerInstanceId, selection.instanceId);
            assert.equal(result.model, selection.model);
            assert.deepEqual(result.options, selection.options);
            assert.equal(result.executedModel, executedModel);
            hasRun = false;
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const cases = [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object",
            target: { options: {} },
            expected: { ...inherited, options: [] },
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
        ] as const;
        for (const testCase of cases) {
          const commands: Array<unknown> = [];
          const task: SubagentInput = {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
            result: null,
          };
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getUsageLimitObservations: () => Effect.succeed([]),
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(
                        commands.length > 0 ? [task] : [],
                        "parent" in testCase ? testCase.parent : inherited,
                      )
                    : childProjection,
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
            }),
            ServerSettings.layerTest(),
            providerRegistryLayer([
              {
                ...providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: inherited.model,
                }),
                models: [
                  ...[inherited.model, "other-model"].map((model) => ({
                    slug: model,
                    name: model,
                    isCustom: false,
                    capabilities: null,
                    ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
                  })),
                  {
                    slug: "ultracode-model",
                    name: "ultracode-model",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "effort",
                          label: "Reasoning",
                          type: "select",
                          options: [
                            { id: "high", label: "High" },
                            { id: "xhigh", label: "Extra High" },
                          ],
                        },
                        { id: "ultracode", label: "Ultracode", type: "boolean" },
                      ],
                    },
                  },
                ],
              },
              providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
              {
                ...providerSnapshot({
                  instanceId: antigravityId,
                  driver: ProviderDriverKind.make("antigravity"),
                }),
                models: [
                  {
                    slug: "gemini-4-neon",
                    name: "Gemini 4 Neon",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "thought_level",
                          role: "reasoning",
                          label: "Thinking",
                          type: "select",
                          options: [
                            { id: "medium", label: "Medium" },
                            { id: "high", label: "High" },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            ]),
            adapterRegistryLayer([codexInstanceId, peerId, antigravityId]),
            Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          );
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(capabilities.inheritedOptions, inherited.options);
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget(testCase.target),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        }
      }),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held: ModelSelection["options"],
      ) => {
        const commands: Array<unknown> = [];
        const task: SubagentInput = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: agentId,
          model: "default",
          status: "running",
          result: null,
        };
        const parent = () =>
          parentProjection(commands.length > 0 ? [task] : [], {
            instanceId: agentId,
            model: "default",
            ...(held === undefined ? {} : { options: held }),
          });
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? { ...parent(), thread: { ...parent().thread, runtimeMode } }
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: agentId,
                driver: ProviderDriverKind.make("acpRegistry"),
                model: "default",
              }),
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        role: "mode",
                        options: [
                          { id: "ask", label: "Ask" },
                          { id: "yolo", label: "YOLO" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
          adapterRegistryLayer([agentId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const outcome = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      };

      const refused = yield* delegateFrom("approval-required", undefined);
      assert.isTrue(Exit.isFailure(refused.outcome));
      assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
      assert.lengthOf(refused.commands, 0);

      // A parent already running in that mode hands it on; a full-access parent may pick it.
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access", undefined),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome), JSON.stringify(allowed.outcome));
        assert.deepEqual(
          (allowed.commands[0] as { modelSelection: { options: unknown } }).modelSelection.options,
          mode,
        );
      }
    }),
  );

  it.effect("accepts the inherited options it reports back as a delegate target", () =>
    Effect.gen(function* () {
      // t3_thread_launch keeps a model selection as given, so a thread can hold an option its model lacks.
      const inherited = {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "fastMode", value: false },
        ],
      } as const;
      const commands: Array<{ readonly modelSelection?: unknown }> = [];
      const task: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: inherited.model,
        status: "running",
        result: null,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [], inherited)
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command as { readonly modelSelection?: unknown });
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
            models: [
              {
                slug: inherited.model,
                name: inherited.model,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Reasoning",
                      type: "select",
                      options: [{ id: "low", label: "Low" }],
                    },
                  ],
                },
              },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const { inheritedOptions } = yield* service.capabilities(scope);
        yield* service.delegateTask(scope, {
          task: "Review the change.",
          target: yield* decodeTarget({ options: inheritedOptions }),
          mode: "async",
        });
        assert.deepEqual(commands[0]?.modelSelection, {
          ...inherited,
          options: [inherited.options[0]],
        });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("validates options against the model a target names by alias", () =>
    Effect.gen(function* () {
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getUsageLimitObservations: () => Effect.succeed([]),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection([]) : childProjection),
          dispatch: () => Effect.die("an invalid target must not dispatch"),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
            }),
            models: [
              {
                slug: "gpt-5.4",
                name: "gpt-5.4",
                aliases: ["gpt"],
                isCustom: false,
                capabilities: {
                  optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }],
                },
              },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      const error = yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service
          .delegateTask(scope, {
            task: "Review the change.",
            target: yield* decodeTarget({ model: "GPT", options: { bogus: "x" } }),
            mode: "async",
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      assert.equal(error.code, "invalid_request");
      assert.include(error.message, "Unknown option bogus");
    }),
  );

  it.effect(
    "reports the dispatch cause instead of the generic wrapper when interrupting fails",
    () =>
      Effect.gen(function* () {
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            interruptThread: (input) =>
              Effect.fail(
                new OrchestratorDispatchError({
                  commandId: input.commandId,
                  commandType: "thread.interrupt",
                  cause: new Error("refused by the orchestrator"),
                }) as never,
              ),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .interruptThread(scope, {
              threadId: parentThreadId,
              clientRequestId: "interrupt-dispatch-cause",
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        assert.equal(error.code, "orchestration_error");
        assert.equal(
          error.message,
          `Unable to interrupt thread ${parentThreadId}: refused by the orchestrator`,
        );
      }),
  );

  it.effect("reports why task_resume was refused and replays the stored reason", () =>
    Effect.gen(function* () {
      const failed: SubagentInput = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: codexInstanceId,
        model: "gpt-5.4",
        status: "failed",
        result: "Child failed",
      };
      const command = {
        commandId: CommandId.make("command:mcp:resume-refused"),
        commandType: "thread.delegatedTask.resume",
      };
      const reason = "This task failed and is not paused, so it cannot be resumed.";
      const cases = [
        {
          name: "string cause",
          error: new OrchestratorDispatchError({ ...command, reason: "invalid", cause: reason }),
          rows: [failed],
          code: "invalid_request",
          message: `task_resume refused: ${reason}`,
        },
        {
          name: "replayed reason",
          error: new OrchestratorCommandPreviouslyRejectedError({ ...command, detail: reason }),
          rows: [failed],
          code: "invalid_request",
          message: `task_resume was refused earlier for this clientRequestId: ${reason} Use a new clientRequestId to try again.`,
        },
        {
          name: "replayed v0.3.4 receipt",
          error: new OrchestratorCommandPreviouslyRejectedError({
            ...command,
            detail: `Failed to dispatch orchestration command ${command.commandType} (${command.commandId}).`,
          }),
          rows: [failed],
          code: "orchestration_error",
          message:
            "task_resume was refused earlier for this clientRequestId: The earlier call was refused. Use a new clientRequestId to try again.",
        },
        {
          name: "busy rejection",
          error: new OrchestratorDispatchError({
            ...command,
            reason: "busy",
            cause: "Another run is active on this thread.",
          }),
          rows: [failed],
          code: "invalid_request",
          message:
            "task_resume refused: Another run is active on this thread. Check task_status before retrying with a new clientRequestId.",
        },
        {
          name: "missing task",
          error: new OrchestratorDispatchError({ ...command, reason: "invalid", cause: reason }),
          rows: [],
          code: "task_not_found",
          message: `task_resume refused: ${reason}`,
        },
        {
          name: "failed read",
          error: new OrchestratorDispatchError({ ...command, reason: "invalid", cause: reason }),
          rows: [failed],
          readFails: true,
          code: "invalid_request",
          message: `task_resume refused: ${reason}`,
        },
        {
          name: "non-string cause",
          error: new OrchestratorDispatchError({
            ...command,
            cause: new Error("refused by the orchestrator"),
          }),
          rows: [failed],
          code: "orchestration_error",
          message: "task_resume refused: refused by the orchestrator",
        },
      ];
      for (const testCase of cases) {
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getUsageLimitObservations: () => Effect.succeed([]),
            getThreadRecords: () =>
              testCase.readFails === true
                ? Effect.fail(
                    new OrchestratorProjectionError({
                      threadId: parentThreadId,
                      cause: new Error("projection unavailable"),
                    }),
                  )
                : Effect.succeed(parentProjection(testCase.rows)),
            dispatch: () => Effect.fail(testCase.error as never),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        );
        const error = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service
            .resumeTask(scope, {
              taskId,
              expectedSourceRunId: RunId.make("run:mcp-resume-refused"),
              clientRequestId: "resume-refused",
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        assert.equal(error.code, testCase.code, testCase.name);
        assert.equal(error.message, testCase.message, testCase.name);
      }
    }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("refuses an explicit mode the target provider does not offer", () =>
      Effect.gen(function* () {
        const error = yield* resolveRuntimeMode("full-access", "auto-accept-edits", muse).pipe(
          Effect.flip,
        );
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "approval-required, full-access");
      }),
    );

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });
});

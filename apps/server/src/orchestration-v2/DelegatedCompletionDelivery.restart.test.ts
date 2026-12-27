import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { PROVIDER_STOP_REASON_SIGNAL } from "@hobotnica/provider-core/server/subagentProjection";
import {
  commands,
  events as testEvents,
  messageFixture,
  providerThreadFixture,
  subagentFixture,
  threadFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";
import {
  driver,
  modelSelection,
  seedParentWithTerminalTask,
  reconcileCommandId,
  runEvent,
  makeDelegatedCompletionDeliveryTest,
  seedRestartCancelledChild,
} from "./DelegatedCompletionDelivery.testkit.ts";

const { layerTest } = makeDelegatedCompletionDeliveryTest({ freshMigrations: true });

const parentProviderThreadId = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${String(threadId).replace("thread:", "")}`);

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
      const blockers: Array<RunId> = [];
      const watch = (run: { readonly id: RunId }) => blockers.push(run.id);
      for (const [pending, seeded] of [
        [true, recut],
        [true, resumed],
        [false, stopped],
      ] as const) {
        assert.equal(
          yield* orchestrator.delegatedTaskResultPending(seeded.childThreadId, undefined, watch),
          pending,
        );
      }
      // The run whose continuation is undecided, not the earlier run it was itself continuing.
      assert.deepEqual(blockers, [recutContinuationId, resumed.childRunId]);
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

  it.effect.each([
    { before: "nothing else", itemStatus: "interrupted", taskState: "claimed" },
    { before: "its steer effect settling", itemStatus: "interrupted", taskState: "claimed" },
    { before: "Stop", itemStatus: "cancelled", taskState: "delivered" },
    { before: "a closed cohort", itemStatus: "cancelled", taskState: "delivered" },
    { before: "a direct read", itemStatus: "cancelled", taskState: "acknowledged" },
    { before: "the provider reading it", itemStatus: "completed", taskState: "delivered" },
  ] as const)(
    "sends an accepted result steer again only while it is still owed ($before)",
    ({ before, itemStatus, taskState }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const name = `unread-result-${before.replaceAll(" ", "-")}`;
        const threadId = ThreadId.make(`thread:${name}`);
        const runId = RunId.make(`run:${name}`);
        const rootNodeId = NodeId.make(`node:${name}-root`);
        const taskId = NodeId.make(`node:${name}-task`);
        const messageId = MessageId.make(`message:${name}`);
        const itemId = IdAllocator.derive.userTurnItem({ messageId });
        const providerTurnId = ProviderTurnId.make(`provider-turn:${name}`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          runId,
          rootNodeId,
          taskId,
          deliveryState: before === "a direct read" ? "acknowledged" : "delivered",
          completionWake: "always",
          now,
        });
        const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const item = {
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: parentProviderThreadId(threadId),
          providerTurnId,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        };
        const steerEffectId = `effect:${name}:steer`;
        yield* eventSink.writeWithEffects({
          effects:
            before === "its steer effect settling"
              ? [
                  {
                    id: steerEffectId,
                    commandId: CommandId.make(`command:${name}:steer`),
                    threadId,
                    request: {
                      type: "provider-turn.steer",
                      providerSessionId: ProviderSessionId.make(`provider-session:${name}`),
                      providerThreadId: parentProviderThreadId(threadId),
                      providerTurnId,
                      messageId,
                    },
                  },
                ]
              : [],
          events: [
            testEvents.messageUpdated({
              id: `event:${name}:message`,
              runId,
              occurredAt: now,
              payload: messageFixture({
                id: messageId,
                threadId,
                runId,
                text: `Delegated task ${taskId} reached a terminal state.`,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
              }),
            }),
            testEvents.turnItemUpdated({
              id: `event:${name}:item`,
              runId,
              occurredAt: now,
              payload: turnItemFixture({
                ...item,
                id: itemId,
                ordinal: 1,
                status: before === "the provider reading it" ? "completed" : "pending",
                type: "notification",
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "completed",
                summary: "Delegated task finished",
              }),
            }),
            ...(before === "Stop"
              ? [
                  testEvents.turnItemUpdated({
                    id: `event:${name}:stop`,
                    runId,
                    occurredAt: now,
                    payload: turnItemFixture({
                      ...item,
                      id: TurnItemId.make(`turn-item:${name}:stop`),
                      ordinal: 2,
                      status: "completed",
                      type: "run_interrupt_request",
                      message: "Stop",
                    }),
                  }),
                ]
              : []),
            ...(before === "a closed cohort"
              ? [
                  testEvents.runUpdated({
                    id: `event:${name}:closed`,
                    threadId,
                    runId,
                    occurredAt: now,
                    payload: {
                      ...parentRun,
                      delegatedCompletion: {
                        disposition: "stopped",
                        nextGeneration: 2,
                        delivery: null,
                      },
                    },
                  }),
                ]
              : []),
          ],
        });

        yield* sql`
          UPDATE orchestration_v2_effect_outbox SET status = 'running', attempt_count = 1
          WHERE effect_id = ${steerEffectId}
        `;

        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
        // The replacement owns the result now, so another recovery must not reserve one more.
        yield* orchestrator.recoverDelegatedTasks;

        const recovered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(recovered.turnItems.find((row) => row.id === itemId)?.status, itemStatus);
        assert.equal(
          recovered.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
          taskState,
        );
        const cohort = recovered.runs.find((row) => row.id === runId)?.delegatedCompletion;
        if (taskState !== "claimed") {
          assert.isNull(cohort?.delivery);
          return;
        }
        assert.equal(cohort?.nextGeneration, 3);
        assert.equal(cohort?.delivery?.generation, 2);
        assert.notEqual(cohort?.delivery?.messageId, messageId);
        assert.deepEqual(cohort?.delivery?.taskIds, [taskId]);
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

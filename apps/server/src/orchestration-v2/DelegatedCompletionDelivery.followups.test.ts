import * as Exit from "effect/Exit";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { assert, it, vi } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@hobotnica/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementServiceTestkit from "./ThreadManagementService.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { layerOrchestratorService, makeScope } from "../mcp/OrchestratorMcpService.testkit.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import {
  commands,
  events as testEvents,
  messageFixture,
  subagentFixture,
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

const { layerTest } = makeDelegatedCompletionDeliveryTest();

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
            assert.isUndefined((yield* childShell)?.limitRecovery);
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

    it.effect.each(["acknowledge", "dispose"] as const)(
      "offers a result reopened behind an open wake when that wake's only task is taken by %s",
      (resolution) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const name = `reopened-behind-${resolution}`;
          const threadId = ThreadId.make(`thread:${name}`);
          const runId = RunId.make(`run:${name}`);
          const reopenedTaskId = NodeId.make(`node:${name}-a`);
          const takenTaskId = NodeId.make(`node:${name}-b`);
          yield* seedParentWithTerminalTask({
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            runId,
            rootNodeId: NodeId.make(`node:${name}-root`),
            taskId: takenTaskId,
            deliveryState: "claimed",
            deliveryTaskIds: [takenTaskId],
            siblingTasks: [{ id: reopenedTaskId, deliveryState: "pending" }],
            completionWake: "always",
            now,
          });

          const base = {
            commandId: CommandId.make(`command:${name}`),
            parentThreadId: threadId,
            taskId: takenTaskId,
          };
          yield* orchestrator.dispatch(
            resolution === "acknowledge"
              ? {
                  ...base,
                  type: "delegated_task.completion-delivery.acknowledge",
                  observedByRunId: runId,
                }
              : { ...base, type: "delegated_task.completion-delivery.dispose" },
          );

          const projection = yield* orchestrator.getThreadProjection(threadId);
          const deliveryState = (taskId: NodeId) =>
            projection.subagents.find((row) => row.id === taskId)?.completionDelivery?.state;
          assert.equal(
            deliveryState(takenTaskId),
            resolution === "acknowledge" ? "acknowledged" : "disposed",
          );
          assert.equal(deliveryState(reopenedTaskId), "claimed");
          const cohort = projection.runs.find((run) => run.id === runId)?.delegatedCompletion;
          assert.equal(cohort?.nextGeneration, 3);
          assert.equal(cohort?.delivery?.generation, 2);
          assert.deepEqual(cohort?.delivery?.taskIds, [reopenedTaskId]);
          let wake = yield* requests.take;
          while (wake.threadId !== threadId) wake = yield* requests.take;
          assert.deepEqual(wake.delegatedCompletion, {
            parentRunId: runId,
            generation: 2,
            messageId: cohort?.delivery?.messageId,
          });
        }),
    );
  },
);

const layerTaskCancel = layerOrchestratorService.pipe(
  Layer.provide(ThreadManagementServiceTestkit.layer),
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      ServerSettings.layerTest(),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
  Layer.provideMerge(layerTest),
);

it.layer(layerTaskCancel)("task_cancel of a subagent follow-up", (it) => {
  /** A child whose original task T1 is done, with a live delegated task of its own. */
  const setup = Effect.fnUntraced(function* (name: string) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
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
    const { childThreadId, childRunId } = yield* seedRestartCancelledChild({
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
    const descendant = yield* seedRestartCancelledChild({
      parentThreadId: childThreadId,
      projectId,
      parentRunId: childRunId,
      rootNodeId: NodeId.make(`node:${name}-child-root`),
      name: `${name}-descendant`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });

    const runFor = (key: string, threadId = childThreadId) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(
          Effect.map(({ runs }) =>
            runs.find((run) => run.userMessageId === `message:${name}-${key}`)!,
          ),
        );
    const send = Effect.fnUntraced(function* (
      key: string,
      message: Partial<Parameters<typeof commands.messageDispatch>[0]>,
    ) {
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make(`command:${name}-${key}`),
          threadId: childThreadId,
          messageId: MessageId.make(`message:${name}-${key}`),
          text: `Do ${key}.`,
          dispatchMode: { type: "queue_after_active" },
          ...message,
        }),
      );
      return yield* runFor(key, message.threadId);
    });
    const setStatus = (run: OrchestrationV2Run, status: "running" | "completed" | "cancelled") =>
      eventSink.writeWithEffects({
        commandId: reconcileCommandId(`${run.id}-${status}`),
        events: [
          testEvents.runUpdated({
            id: `event:${run.id}-${status}`,
            threadId: run.threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          }),
        ],
        // A turn the restart cut off keeps its task open while its continuation is pending.
        effects:
          status === "cancelled"
            ? [
                {
                  id: `effect:restart-continuation:${run.id}`,
                  commandId: reconcileCommandId(`${run.id}-${status}`),
                  threadId: run.threadId,
                  request: { type: "provider-runtime.continue", sourceRunId: run.id },
                },
              ]
            : [],
      });
    const descendantRun = yield* send("descendant-turn", {
      createdBy: "agent",
      creationSource: "mcp",
      threadId: descendant.childThreadId,
      senderThreadId: childThreadId,
    });
    yield* setStatus(descendantRun, "running");
    const interruptedRunIds = (threadId: ThreadId) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(
          Effect.map(({ turnItems }) =>
            turnItems.flatMap((item) =>
              item.type === "run_interrupt_request" ? [item.runId] : [],
            ),
          ),
        );
    const removeForkOrigin = Effect.gen(function* () {
      const { thread } = yield* orchestrator.getThreadProjection(childThreadId);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:${name}-unforked`),
            type: "thread.metadata-updated",
            threadId: childThreadId,
            occurredAt: now,
            payload: { ...thread, forkedFrom: null },
          },
        ],
      });
    });
    return {
      runFor,
      removeForkOrigin,
      send,
      sendFollowUp: (key: string) =>
        send(key, { createdBy: "agent", creationSource: "mcp", senderThreadId: parentThreadId }),
      sendUnbound: (key: string, kind: "compaction" | "third agent") =>
        send(
          key,
          kind === "compaction"
            ? { text: "/compact" }
            : {
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make(`thread:${name}-stranger`),
              },
        ),
      setStatus,
      cancel: (taskId: NodeId) =>
        service.cancelTask(
          makeScope({
            environmentId: EnvironmentId.make(`environment:${name}`),
            requestNamespace: `provider-session:${name}`,
            thread: {
              threadId: parentThreadId,
              providerSessionId: `provider-session:${name}`,
              providerInstanceId: modelSelection.instanceId,
            },
          }),
          { taskId, clientRequestId: `cancel-${name}` },
        ),
      childInterrupts: interruptedRunIds(childThreadId),
      descendantInterrupts: interruptedRunIds(descendant.childThreadId),
      descendantRunId: descendantRun.id,
    };
  });

  it.effect("cancels only the queued follow-up while an unbound compaction runs", () =>
    Effect.gen(function* () {
      const child = yield* setup("cancel-queued-followup");
      const compaction = yield* child.sendUnbound("compact", "compaction");
      assert.isUndefined(compaction.delegatedTaskId);
      yield* child.setStatus(compaction, "running");
      const followUp = yield* child.sendFollowUp("t2");
      assert.equal(followUp.status, "queued");

      yield* child.cancel(followUp.delegatedTaskId!);

      assert.equal((yield* child.runFor("t2")).status, "cancelled");
      assert.equal((yield* child.runFor("compact")).status, "running");
      assert.deepEqual(yield* child.childInterrupts, []);
      assert.deepEqual(yield* child.descendantInterrupts, []);
    }),
  );

  it.effect.each([
    { kind: "compaction", forked: true },
    { kind: "third agent", forked: true },
    // Nothing names an owner for the unbound turn here, which must not count as a match.
    { kind: "compaction", forked: false },
  ] as const)(
    "leaves a newer unbound turn alone after the follow-up finished ($kind, forked: $forked)",
    ({ kind, forked }) =>
      Effect.gen(function* () {
        const child = yield* setup(`cancel-finished-followup-${kind.replace(" ", "-")}-${forked}`);
        const followUp = yield* child.sendFollowUp("t2");
        yield* child.setStatus(followUp, "completed");
        const newer = yield* child.sendUnbound("newer", kind);
        assert.isUndefined(newer.delegatedTaskId);
        yield* child.setStatus(newer, "running");
        if (!forked) yield* child.removeForkOrigin;

        yield* child.cancel(followUp.delegatedTaskId!);

        assert.equal((yield* child.runFor("newer")).status, "running");
        assert.deepEqual(yield* child.childInterrupts, []);
        assert.deepEqual(yield* child.descendantInterrupts, []);
      }),
  );

  it.effect.each(["own turn", "continuation"] as const)(
    "stops the follow-up's live %s and its descendants",
    (live) =>
      Effect.gen(function* () {
        const child = yield* setup(`cancel-live-followup-${live.replace(" ", "-")}`);
        const followUp = yield* child.sendFollowUp("t2");
        let current = followUp;
        if (live === "continuation") {
          yield* child.setStatus(followUp, "cancelled");
          current = yield* child.send("continued", {
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: followUp.id,
          });
        }
        yield* child.setStatus(current, "running");

        yield* child.cancel(followUp.delegatedTaskId!);

        assert.include(yield* child.childInterrupts, current.id);
        assert.deepEqual(yield* child.descendantInterrupts, [child.descendantRunId]);
      }),
  );
});

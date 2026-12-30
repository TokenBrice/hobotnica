import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@hobotnica/provider-core/server/ProviderContinuationRequests";
import {
  commands,
  events as testEvents,
  providerThreadFixture,
  runFixture,
  subagentFixture,
  turnItemFixture,
} from "./testkit/OrchestrationBuilders.ts";

import {
  driver,
  instanceId,
  modelSelection,
  runSelection,
  composerSelection,
  nextTurnSelectionHarness,
} from "./SteeringCompletion.testkit.ts";

it.effect.each(
  (
    [
      [false, "during delivery"],
      [false, "before dispatch"],
      [true, "after delivery"],
      [true, "without native steering"],
      [true, "with interrupting native steering"],
      [true, "settled only"],
      [false, "during continuation"],
      ["question", "during delivery"],
    ] as const
  ).map(([kind, timing]) => ({
    mailbox: kind === true,
    question: kind === "question",
    timing,
    label:
      kind === "question" ? "delegated task question" : kind ? "mailbox notification" : "steering",
  })),
)("delivers $label when completion wins $timing", ({ mailbox, question, timing }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`steering-completion-${timing.replaceAll(" ", "-")}`);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const steerEntered = yield* Deferred.make<void>();
    const rejectSteer = yield* Deferred.make<void>();
    let steerCalls = 0;
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: timing !== "without native steering",
        activeSteeringInterruptsTools: timing === "with interrupting native steering",
      },
    };
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed(
                providerThreadFixture({
                  id: ProviderThreadId.make(`provider-thread:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  status: "idle",
                  createdAt: now,
                }),
              ),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                started.push(turn);
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steerCalls += 1;
                if (timing === "after delivery" || timing === "during continuation") return;
                yield* Deferred.succeed(steerEntered, undefined);
                yield* Deferred.await(rejectSteer);
                return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn already completed",
                });
              }),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:steering-completion");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:steering-completion"),
          title: "Steering race",
          modelSelection,
          worktreePath: cwd,
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("message:first"),
          text: "first",
        }),
      );
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;
      const messageId = MessageId.make("message:steering");
      const taskId = NodeId.make("task:mailbox");
      if (mailbox) {
        const sink = yield* EventSink.EventSinkV2;
        const current = yield* orchestrator.getThreadProjection(threadId);
        const parentRun = current.runs.find((run) => run.id === first.runId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "mailbox:cohort",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId, taskIds: [taskId] },
                },
              },
            }),
            testEvents.subagentUpdated({
              id: "mailbox:task",
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: subagentFixture({
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                prompt: "Do background work",
                title: "Background test",
                completionWake: timing === "settled only" ? "settled_only" : "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              }),
            }),
          ],
        });
      }
      if (question) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
      }
      const dispatchSteer = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "fix the popover",
        attachments: [
          {
            type: "image",
            id: "steering-screenshot",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
        dispatchMode:
          mailbox || question
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
        createdBy: mailbox || question ? "agent" : "user",
        creationSource: mailbox || question ? "server" : "web",
        ...(question
          ? {
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
            }
          : {}),
        ...(mailbox
          ? {
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: 1,
                taskIds: [taskId],
              },
            }
          : {}),
      });
      if (timing !== "before dispatch") yield* dispatchSteer;
      if (timing === "during continuation") {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const turn = projection.providerTurns[0]!;
        const failed = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "failed",
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(continued.runs[0]?.status, "running");
        assert.equal(
          continued.messages.find((message) => message.id === messageId)?.runId,
          first.runId,
        );
        return;
      }
      if (timing === "after delivery") yield* worker.drain();
      const delivery =
        timing === "during delivery" ? yield* worker.runOnce().pipe(Effect.forkScoped) : null;
      if (delivery !== null) yield* Deferred.await(steerEntered);
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      if (delivery !== null) {
        yield* Deferred.succeed(rejectSteer, undefined);
        yield* Fiber.join(delivery);
      }
      if (delivery !== null && !question) {
        const requeued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(requeued.runs.some((run) => run.status === "queued"));
        assert.isFalse(
          requeued.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ),
          "a steer that fell back to the queue must not appear delivered",
        );
        const item = requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        );
        assert.equal(item?.status, "pending");
        assert.isNull(item?.startedAt);
        assert.isNull(item?.completedAt);
      }
      if (timing === "before dispatch") yield* dispatchSteer;
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      if (timing === "after delivery") {
        assert.equal(steerCalls, 1);
        assert.equal(started.length, 1);
        if (mailbox) {
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, null);
          assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
          assert.equal(
            delivered.turnItems.filter((item) => item.type === "notification").length,
            1,
          );
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("duplicate-acceptance"),
            threadId,
            messageId,
          });
          yield* worker.drain();
          assert.equal(steerCalls, 1);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          const acknowledged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
        }
        return;
      }
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, messageId);
      if (mailbox) assert.include(started[1]?.message.text ?? "", String(taskId));
      else assert.equal(started[1]?.message.text, "fix the popover");
      assert.deepEqual(started[1]?.message.attachments, [
        {
          type: "image",
          id: "steering-screenshot",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ]);
      assert.equal(steerCalls, timing === "during delivery" ? 1 : 0);
      const final = yield* orchestrator.getThreadProjection(threadId);
      if (question) {
        assert.deepEqual(final.thread.modelSelection, composerSelection);
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
      }
      if (!mailbox && !question) {
        assert.equal(
          final.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "completed",
        );
      }
      assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
      assert.equal(
        final.messages.find((message) => message.id === messageId)?.runId,
        started[1]?.runId,
      );
      assert.equal(
        final.turnItems.filter((item) =>
          mailbox || question
            ? item.type === "notification"
            : item.type === "user_message" && item.messageId === messageId,
        ).length,
        1,
      );
      if (!mailbox && !question) {
        assert.equal(
          final.visibleTurnItems.filter(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
      }
      yield* worker.drain();
      assert.equal(started.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `steering-completion-${timing}` },
          ProviderAdapterRegistryTestkit.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect.each([
  { notice: "delegated task question", goal: null, steers: true },
  { notice: "delegated task question", goal: null, steers: false, summary: "/review is ready" },
  { notice: "background command", goal: "active", steers: true },
  { notice: "background command", goal: null, steers: false },
] as const)(
  "a $notice notice steers into the running turn: $steers (goal $goal)",
  ({ notice, goal, steers, ...row }) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `notice-steer-${notice.replaceAll(" ", "-")}-${goal ?? "none"}-${steers}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
        if (goal !== null) {
          const providerThread = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              testEvents.providerThreadUpdated({
                id: "event:goal-active",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...providerThread, goal: { objective: "Ship it", status: goal } },
              }),
            ],
          });
        }
        const messageId = MessageId.make("message:notice");
        const notification =
          notice === "delegated task question"
            ? {
                source: {
                  kind: "delegated_task" as const,
                  taskIds: [NodeId.make("task:question")],
                  childThreadId: ThreadId.make("thread:question-child"),
                },
                outcome: "updated" as const,
                summary: "summary" in row ? row.summary : "Delegated task has a question",
              }
            : {
                source: { kind: "command" as const },
                outcome: "completed" as const,
                summary: "Background command finished",
              };
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("notice-wake"),
            threadId,
            messageId,
            text: `${notification.summary}\nexit 0: built 12 files`,
            notification,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          }),
        );
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          steered,
          steers ? [`${notification.summary}\nexit 0: built 12 files`] : [],
        );
        assert.lengthOf(started, 1);
        assert.equal(
          after.runs.some((run) => run.status === "queued"),
          !steers,
        );
        const message = after.messages.find((candidate) => candidate.id === messageId);
        assert.deepEqual(message?.notification, notification);
        if (steers) assert.equal(message?.runId, started[0]?.runId);
        assert.deepEqual(after.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
);

const declinedSteerTimings = [
  "complete",
  "stop-before-decline",
  "stop-after-decline",
  "queued-model",
  "two-steers",
] as const;

it.effect.each(declinedSteerTimings)(
  "persists a declined steer without blocking the worker: %s",
  (timing) =>
    Effect.gen(function* () {
      let beforeDecline: Effect.Effect<void> = Effect.void;
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `steering-declined-${timing}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.suspend(() => beforeDecline).pipe(
            Effect.andThen(
              Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                }),
              ),
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const stop = orchestrator
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: first.runId,
            holdQueue: true,
          })
          .pipe(Effect.asVoid, Effect.orDie);
        if (timing === "stop-before-decline") beforeDecline = stop;
        const steerSelection = { ...runSelection, model: "steer-model" };
        if (timing === "queued-model") {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make("queued-model"),
              threadId,
              messageId: MessageId.make("message:queued-model"),
              text: "already queued",
              modelSelection: composerSelection,
              dispatchMode: { type: "queue_after_active" },
            }),
          );
          beforeDecline = Effect.forEach(["queued-later", "steer-later", "queued-last"], (id) =>
            orchestrator.dispatch(
              commands.messageDispatch({
                commandId: CommandId.make(id),
                threadId,
                messageId: MessageId.make(`message:${id}`),
                text: id,
                dispatchMode:
                  id === "steer-later"
                    ? { type: "steer_active", targetRunId: first.runId }
                    : { type: "queue_after_active" },
              }),
            ),
          ).pipe(Effect.asVoid, Effect.orDie);
        }
        if (timing === "two-steers") {
          // The second steer arrives before the first is declined.
          beforeDecline = orchestrator
            .dispatch(
              commands.messageDispatch({
                commandId: CommandId.make("steer-second"),
                threadId,
                messageId: MessageId.make("message:steer-second"),
                text: "second",
                dispatchMode: { type: "steer_active", targetRunId: first.runId },
              }),
            )
            .pipe(
              Effect.andThen(Effect.sync(() => (beforeDecline = Effect.void))),
              Effect.asVoid,
              Effect.orDie,
            );
        }
        const messageId = MessageId.make("message:declined");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId,
          text: "follow up",
          suppressedRosterIds: ["review"],
          attachments: [],
          ...(timing === "queued-model" ? { modelSelection: steerSelection } : {}),
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const pending = yield* orchestrator.getThreadProjection(threadId);
        const queued = pending.runs.find(
          (run) => run.userMessageId === messageId && run.id !== first.runId,
        );
        const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
          CommandId.make("steer"),
        );
        assert.deepEqual(
          effects.map((effect) => [effect.request.type, effect.status]),
          [["provider-turn.steer", "succeeded"]],
        );
        assert.equal(started.length, 1);
        if (timing === "stop-before-decline") {
          assert.isUndefined(queued);
          return;
        }
        assert.equal(queued?.status, "queued");
        assert.equal(queued?.userMessageId, messageId);
        assert.deepEqual(
          pending.messages.find((message) => message.id === messageId)?.suppressedRosterIds,
          ["review"],
        );
        if (timing === "queued-model") {
          assert.deepEqual(queued?.modelSelection, steerSelection);
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [
              MessageId.make("message:queued-model"),
              messageId,
              MessageId.make("message:queued-later"),
              MessageId.make("message:steer-later"),
              MessageId.make("message:queued-last"),
            ],
          );
          return;
        }
        if (timing === "two-steers") {
          assert.deepEqual(
            pending.runs
              .filter((run) => run.status === "queued")
              .toSorted(
                (left, right) =>
                  (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
              )
              .map((run) => run.userMessageId),
            [messageId, MessageId.make("message:steer-second")],
          );
          return;
        }
        if (timing === "stop-after-decline") {
          yield* stop;
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queued?.id)?.queueHeld, true);
          assert.equal(started.length, 1);
          return;
        }
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const turn = pending.providerTurns[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, messageId);
        assert.equal(started[1]?.runId, queued?.id);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("steers a live wave report before acknowledging its empty task list", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<string>();
    const resume = yield* Deferred.make<void>();
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-wave-report",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        Deferred.succeed(entered, turn.message.text).pipe(Effect.andThen(Deferred.await(resume))),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const { runId } = started[0]!;
      const messageId = MessageId.make("message:steered-wave");
      const summary = "Wave Review Council settled (2 members): Reviewer 1 completed.";
      const getRun = orchestrator
        .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
        .pipe(Effect.map(({ runs }) => runs[0]!));
      const run = yield* getRun;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          testEvents.runUpdated({
            id: "event:steered-wave:cohort",
            threadId,
            runId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...run,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: {
                  generation: 1,
                  messageId,
                  taskIds: [],
                  waveNotice: { id: "wave:live:final", text: summary },
                },
              },
            },
          }),
        ],
      });
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("steered-wave"),
          threadId,
          messageId,
          text: "",
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      const drain = yield* Effect.forkScoped(worker.drain());
      const delivery = yield* Effect.raceFirst(
        Deferred.await(entered),
        Fiber.join(drain).pipe(Effect.as(null)),
      );
      assert.equal(delivery, summary);
      assert.equal((yield* getRun).delegatedCompletion?.delivery?.messageId, messageId);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(drain);
      assert.isNull((yield* getRun).delegatedCompletion?.delivery);
    }).pipe(Effect.provide(layer));
  }),
);

// regression: #41509 a declined steer of a delegated completion wake must still queue the wake
it.effect("queues a delegated completion wake whose steer the provider declined", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-declined-delegated-completion",
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterSteerDeclinedError({
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId: turn.providerTurnId,
          }),
        ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const messageId = MessageId.make("message:declined-wake");
      const taskId = NodeId.make("task:declined-wake");
      const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.id === first.runId,
      )!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          testEvents.runUpdated({
            id: "event:declined-wake:cohort",
            threadId,
            runId: first.runId,
            occurredAt: now,
            payload: {
              ...parentRun,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId, taskIds: [taskId] },
              },
            },
          }),
          testEvents.subagentUpdated({
            id: "event:declined-wake:task",
            runId: first.runId,
            nodeId: taskId,
            occurredAt: now,
            payload: subagentFixture({
              id: taskId,
              threadId,
              runId: first.runId,
              parentNodeId: first.rootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              prompt: "Do background work",
              title: "Background test",
              completionWake: "always",
              completionDelivery: { state: "claimed", observedByRunId: null },
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            }),
          }),
        ],
      });
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("wake"),
          threadId,
          messageId,
          text: "Delegated task completed",
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId: first.runId, generation: 1, taskIds: [taskId] },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      yield* worker.drain();
      const effects = yield* (yield* EffectOutbox.EffectOutboxV2).listByCommandId(
        CommandId.make("wake"),
      );
      assert.deepEqual(
        effects.map((effect) => [effect.request.type, effect.status]),
        [["provider-turn.steer", "succeeded"]],
        "the declined steer's queue fallback was rejected",
      );
      const pending = yield* orchestrator.getThreadProjection(threadId);
      const queued = pending.runs.find(
        (run) => run.userMessageId === messageId && run.id !== first.runId,
      );
      assert.equal(queued?.status, "queued");

      const turn = pending.providerTurns[0]!;
      const settled = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      assert.equal(started[1]?.message.messageId, messageId, "the parent was never woken");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("hands accepted wakes the provider dropped unread to one new delivery", () =>
  Effect.gen(function* () {
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "steering-dropped-delegated-completion",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;
      const cohort = orchestrator
        .getThreadRecords(threadId, ["runs"], { runIds: [first.runId] })
        .pipe(Effect.map(({ runs }) => runs[0]!));
      const wakes = [1, 2].map((generation) => ({
        generation,
        messageId: MessageId.make(`message:dropped-wake-${generation}`),
        taskId: NodeId.make(`task:dropped-wake-${generation}`),
      }));
      const taskIds = wakes.map((wake) => wake.taskId);
      for (const { generation, messageId, taskId } of wakes) {
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            testEvents.runUpdated({
              id: `event:dropped-wake:cohort-${generation}`,
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...(yield* cohort),
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: generation + 1,
                  delivery: { generation, messageId, taskIds: [taskId] },
                },
              },
            }),
            testEvents.subagentUpdated({
              id: `event:dropped-wake:task-${generation}`,
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: subagentFixture({
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                prompt: "Do background work",
                title: "Background test",
                completionWake: "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              }),
            }),
          ],
        });
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make(`dropped-wake-${generation}`),
            threadId,
            messageId,
            text: "Delegated task completed",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: { parentRunId: first.runId, generation, taskIds: [taskId] },
            createdBy: "agent",
            creationSource: "server",
          }),
        );
        yield* worker.drain();
        assert.isNull((yield* cohort).delegatedCompletion?.delivery);
        // The provider only queued the accepted steer, then its connection closed.
        yield* Queue.offer(events, {
          type: "steer.updated",
          driver,
          threadId,
          runId: first.runId,
          messageId,
          status: "cancelled",
        });
      }
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      const reopened = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.delegatedCompletion?.delivery?.generation === 3,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "interrupted",
        failure: null,
        threadDisposition: "broken",
      });
      yield* Fiber.join(reopened);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.sameMembers(
        [...((yield* cohort).delegatedCompletion?.delivery?.taskIds ?? [])],
        taskIds,
      );
      for (const taskId of taskIds) {
        assert.equal(
          after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
          "claimed",
        );
      }
      assert.deepEqual(
        after.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
        ["interrupted", "interrupted"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { unread: "a wake accepted late", inFlight: "wake", earlier: false },
  { unread: "wakes accepted before and after", inFlight: "wake", earlier: true },
  {
    unread: "a wake accepted before, with a message in flight",
    inFlight: "message",
    earlier: true,
  },
] as const)(
  "keeps a nested child open past its run's end until it reads $unread",
  ({ inFlight, earlier }) =>
    Effect.gen(function* () {
      const steerEntered = yield* Deferred.make<void>();
      const releaseSteer = yield* Deferred.make<void>();
      const lateMessageId = MessageId.make(`message:nested-${inFlight}:late`);
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `nested-unread-${inFlight}-${earlier}`,
        true,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          turn.message.messageId === lateMessageId
            ? Deferred.succeed(steerEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSteer)),
              )
            : Effect.void,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const now = yield* DateTime.now;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);

        const parentThreadId = ThreadId.make("thread:nested-grandparent");
        const parentRunId = RunId.make("run:nested-grandparent");
        const childTaskId = NodeId.make("task:nested-child");
        yield* orchestrator.dispatch(
          commands.threadCreate({
            commandId: CommandId.make("create-grandparent"),
            threadId: parentThreadId,
            projectId: thread.projectId,
            title: "Grandparent",
            modelSelection: runSelection,
          }),
        );
        const task = {
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          prompt: "Do background work",
          title: "Nested task",
          completionWake: "always",
          startedAt: now,
          updatedAt: now,
        } as const;
        yield* sink.write({
          events: [
            testEvents.runUpdated({
              id: "event:nested:grandparent-run",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: runFixture({
                id: parentRunId,
                threadId: parentThreadId,
                modelSelection: runSelection,
                userMessageId: MessageId.make("message:nested-grandparent"),
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
              }),
            }),
            testEvents.subagentUpdated({
              id: "event:nested:child-task",
              runId: parentRunId,
              nodeId: childTaskId,
              occurredAt: now,
              payload: subagentFixture({
                ...task,
                id: childTaskId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId: NodeId.make("node:nested-grandparent"),
                childThreadId: threadId,
                completionDelivery: { state: "pending", observedByRunId: null },
                status: "running",
              }),
            }),
            {
              id: EventId.make("event:nested:child-lineage"),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: now,
              payload: {
                ...thread,
                lineage: {
                  parentThreadId,
                  relationshipToParent: "subagent",
                  rootThreadId: parentThreadId,
                },
                forkedFrom: { type: "node", nodeId: childTaskId },
              },
            },
          ],
        });

        const cohort = orchestrator
          .getThreadRecords(threadId, ["runs"], { runIds: [first.runId] })
          .pipe(Effect.map(({ runs }) => runs[0]!));
        const sendWake = Effect.fnUntraced(function* () {
          const delivery = (yield* cohort).delegatedCompletion!.delivery!;
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make(`dispatch:${delivery.messageId}`),
              threadId,
              messageId: delivery.messageId,
              text: "Delegated task completed",
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
              createdBy: "agent",
              creationSource: "server",
            }),
          );
        });
        const leafSettles = Effect.fnUntraced(function* (name: "earlier" | "late") {
          const taskId = NodeId.make(`task:nested-leaf:${name}`);
          const run = yield* cohort;
          const generation = run.delegatedCompletion?.nextGeneration ?? 1;
          yield* sink.write({
            events: [
              testEvents.runUpdated({
                id: `event:nested:cohort-${name}`,
                threadId,
                runId: first.runId,
                occurredAt: now,
                payload: {
                  ...run,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: generation + 1,
                    delivery: {
                      generation,
                      messageId: MessageId.make(`message:nested-wake:${name}`),
                      taskIds: [taskId],
                    },
                  },
                },
              }),
              testEvents.subagentUpdated({
                id: `event:nested:leaf-${name}`,
                runId: first.runId,
                nodeId: taskId,
                occurredAt: now,
                payload: subagentFixture({
                  ...task,
                  id: taskId,
                  threadId,
                  runId: first.runId,
                  parentNodeId: first.rootNodeId,
                  completionDelivery: { state: "claimed", observedByRunId: null },
                  status: "completed",
                  result: "done",
                  completedAt: now,
                }),
              }),
            ],
          });
          yield* sendWake();
        });
        const reportUnread = (messageId: MessageId) =>
          Queue.offer(events, {
            type: "steer.updated",
            driver,
            threadId,
            runId: first.runId,
            messageId,
            status: "pending",
          });
        const awaitEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(matches),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const endRun = Effect.fnUntraced(function* (host: typeof first) {
          const ended = yield* awaitEvent(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === host.runId &&
              event.payload.status === "completed",
          );
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
            (row) => row.runAttemptId === host.attemptId,
          )!;
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: host.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* Fiber.join(ended);
        });

        const childHistory: string[] = [];
        const childSettled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (event.type === "run.updated" && event.threadId === threadId)
                if (event.payload.status === "completed")
                  childHistory.push(`${event.payload.userMessageId} ended`);
              if (event.type === "subagent.updated" && event.payload.id === childTaskId)
                childHistory.push(`task ${event.payload.status}`);
            }),
          ),
          Stream.takeUntil(
            (event) =>
              event.type === "subagent.updated" &&
              event.payload.id === childTaskId &&
              event.payload.status === "completed",
          ),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );

        const earlierMessageId = MessageId.make("message:nested-wake:earlier");
        if (earlier) {
          yield* leafSettles("earlier");
          yield* worker.drain();
          assert.isNull((yield* cohort).delegatedCompletion?.delivery);
          yield* reportUnread(earlierMessageId);
        }
        if (inFlight === "wake") {
          yield* leafSettles("late");
        } else {
          yield* orchestrator.dispatch(
            commands.messageDispatch({
              commandId: CommandId.make("nested-message"),
              threadId,
              messageId: lateMessageId,
              text: "Also check this",
              modelSelection: runSelection,
              dispatchMode: { type: "steer_active", targetRunId: first.runId },
            }),
          );
        }
        const steerDelivery = yield* worker.runOnce().pipe(Effect.forkScoped);
        yield* Deferred.await(steerEntered);
        if (inFlight === "wake") yield* reportUnread(lateMessageId);
        yield* endRun(first);
        assert.isTrue(yield* orchestrator.delegatedTaskResultPending(threadId));

        const nextTurnRuns = (previous: typeof first) =>
          awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.ordinal > previous.providerTurnOrdinal,
          );
        const reopened = yield* awaitEvent(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.delegatedCompletion?.delivery?.messageId !== earlierMessageId &&
            event.payload.delegatedCompletion?.delivery?.taskIds.includes(
              NodeId.make("task:nested-leaf:earlier"),
            ) === true,
        );
        const resent = yield* nextTurnRuns(first);
        yield* Deferred.succeed(releaseSteer, undefined);
        yield* Fiber.join(steerDelivery);
        yield* worker.drain();
        let host = first;
        if (inFlight === "wake") {
          yield* Fiber.join(resent);
          host = started[1]!;
          assert.equal(host.message.messageId, lateMessageId);
          if (earlier) yield* endRun(host);
        }
        if (earlier) {
          yield* Fiber.join(reopened);
          const sent = yield* nextTurnRuns(host);
          yield* sendWake();
          yield* worker.drain();
          yield* Fiber.join(sent);
          host = started.at(-1)!;
        }
        yield* endRun(host);
        yield* worker.drain();
        yield* Fiber.join(childSettled);

        assert.deepEqual(
          childHistory.filter((entry, index) => childHistory.indexOf(entry) === index),
          [...started.map((turn) => `${turn.message.messageId} ended`), "task completed"],
        );
        assert.lengthOf(started, 1 + (inFlight === "wake" ? 1 : 0) + (earlier ? 1 : 0));
        const { subagents: leaves } = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          leaves.map((leaf) => leaf.completionDelivery?.state),
          leaves.map(() => "delivered" as const),
        );
      }).pipe(Effect.provide(layer));
    }),
);

const restartCompletionWake = Effect.fn("restartCompletionWake")(function* (
  harness: Pick<
    Effect.Success<ReturnType<typeof nextTurnSelectionHarness>>,
    "events" | "started" | "startFirstTurn"
  >,
  siblingFinishesFirst: boolean,
  userRunBeforeWake = false,
  intentNamesTarget = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* harness.startFirstTurn;
  const watchRun = (runId: string, status: string) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const watchTurnRunning = (ordinal: number) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.ordinal === ordinal,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  const finishTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    Effect.gen(function* () {
      const providerTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
        (candidate) => candidate.runAttemptId === turn.attemptId,
      )!;
      const settled = yield* watchRun(turn.runId, "completed");
      yield* Queue.offer(harness.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          ...providerTurn,
          status: "completed",
          completedAt: yield* DateTime.now,
        },
      });
      yield* Queue.offer(harness.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: turn.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(settled);
      yield* worker.drain();
    });

  const origin = harness.started[0]!;
  const firstTaskId = NodeId.make("task:steered-wake-first");
  const siblingTaskId = NodeId.make("task:steered-wake-sibling");
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [firstTaskId, siblingTaskId].map((taskId) =>
      testEvents.subagentUpdated({
        id: `event:seed:${taskId}`,
        runId: origin.runId,
        nodeId: taskId,
        occurredAt: now,
        payload: subagentFixture({
          id: taskId,
          threadId,
          runId: origin.runId,
          parentNodeId: origin.rootNodeId,
          origin: "app_owned" as const,
          createdBy: "agent" as const,
          driver,
          providerInstanceId: instanceId,
          remoteChild: {
            environmentId: EnvironmentId.make("environment:box"),
            threadId: ThreadId.make(`thread:remote:${taskId}`),
            label: "box",
          },
          prompt: "Do background work",
          completionWake: "always" as const,
          completionDelivery: { state: "pending" as const, observedByRunId: null },
          status: "running" as const,
          startedAt: now,
          updatedAt: now,
        }),
      }),
    ),
  });
  yield* finishTurn(origin);
  // The wake queues behind a user run that started after the origin run finished.
  if (userRunBeforeWake) {
    const userRunning = yield* watchTurnRunning(2);
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("command:user-run"),
        threadId,
        messageId: MessageId.make("message:user-run"),
        text: "unrelated question",
        modelSelection: runSelection,
      }),
    );
    yield* worker.drain();
    yield* Fiber.join(userRunning);
  }

  const completeTask = (taskId: NodeId) =>
    orchestrator.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make(`command:remote-complete:${taskId}`),
      parentThreadId: threadId,
      taskId,
      status: "completed",
      result: `${taskId} finished`,
      stoppedThere: "ran-out",
    });
  yield* completeTask(firstTaskId);
  const firstDelivery = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
    (run) => run.id === origin.runId,
  )!.delegatedCompletion!.delivery!;
  assert.deepEqual(firstDelivery.taskIds, [firstTaskId]);
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make("command:first-wake"),
      threadId,
      messageId: firstDelivery.messageId,
      text: "Delegated task completed",
      modelSelection: runSelection,
      dispatchMode: { type: "queue_after_active" },
      delegatedCompletion: {
        parentRunId: origin.runId,
        generation: firstDelivery.generation,
        taskIds: firstDelivery.taskIds,
      },
      createdBy: "agent",
      creationSource: "server",
    }),
  );
  const wakeOrdinal = userRunBeforeWake ? 3 : 2;
  const wakeRunning = yield* watchTurnRunning(wakeOrdinal);
  if (userRunBeforeWake) yield* finishTurn(harness.started[1]!);
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
  yield* Fiber.join(wakeRunning);
  const wake = harness.started[wakeOrdinal - 1]!;
  assert.equal(wake.message.messageId, firstDelivery.messageId);
  if (userRunBeforeWake) {
    // The wake's run holds a compaction, so the origin run's records are older than the window.
    const compactedAt = yield* DateTime.now;
    yield* sink.write({
      events: [
        testEvents.turnItemUpdated({
          id: "event:wake-compaction",
          runId: wake.runId,
          nodeId: wake.rootNodeId,
          occurredAt: compactedAt,
          payload: turnItemFixture({
            id: TurnItemId.make("item:wake-compaction"),
            threadId,
            runId: wake.runId,
            nodeId: wake.rootNodeId,
            ordinal: 1_000,
            status: "completed" as const,
            startedAt: compactedAt,
            completedAt: compactedAt,
            updatedAt: compactedAt,
            type: "compaction" as const,
            driver,
          }),
        }),
      ],
    });
  }

  if (siblingFinishesFirst) {
    yield* completeTask(siblingTaskId);
  }

  // The provider cannot steer natively, so the steer restarts the wake run.
  const steeredRunning = yield* watchTurnRunning(wakeOrdinal + 1);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:steer-wake"),
    threadId,
    messageId: MessageId.make("message:steer-wake"),
    text: "also check the logs",
    attachments: [],
    modelSelection: runSelection,
    ...(intentNamesTarget
      ? { dispatchMode: { type: "start_immediately" as const }, deliveryIntent: "restart" as const }
      : { dispatchMode: { type: "steer_active" as const, targetRunId: wake.runId } }),
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(steeredRunning);
  const steered = harness.started[wakeOrdinal]!;
  assert.equal(steered.runId, wake.runId);
  assert.equal(
    (yield* orchestrator.getThreadProjection(threadId)).attempts.find(
      (attempt) => attempt.id === steered.attemptId,
    )?.reason,
    "steering_restart",
  );
  return {
    threadId,
    origin,
    wake,
    steered,
    firstTaskId,
    siblingTaskId,
    watchRun,
    finishTurn,
    completeTask,
  };
});

it.effect("wakes the parent for a sibling result after a steer restarts the completion wake", () =>
  Effect.gen(function* () {
    const harness = yield* nextTurnSelectionHarness("steered-completion-wake", true, false);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const {
        threadId,
        origin,
        wake,
        steered,
        firstTaskId,
        siblingTaskId,
        watchRun,
        finishTurn,
        completeTask,
      } = yield* restartCompletionWake(harness, false);

      // A follow-up queued behind the wake starts once the terminal-run listener has settled it.
      const followUp = MessageId.make("message:follow-up");
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("command:follow-up"),
          threadId,
          messageId: followUp,
          text: "follow up",
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      const followUpRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === followUp,
      )!;
      const followUpStarted = yield* watchRun(followUpRun.id, "starting");
      yield* finishTurn(steered);
      yield* Fiber.join(followUpStarted);
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === wake.runId,
        )?.status,
        "completed",
      );

      yield* completeTask(siblingTaskId);
      const final = yield* orchestrator.getThreadProjection(threadId);
      const tasks = new Map(
        final.subagents.map((task) => [task.id, task.completionDelivery?.state]),
      );
      assert.deepInclude(
        final.runs.find((run) => run.id === origin.runId)?.delegatedCompletion?.delivery ?? {},
        { generation: 2, taskIds: [siblingTaskId] },
        "the sibling finished after the steered wake but no new completion wake was reserved",
      );
      assert.equal(tasks.get(siblingTaskId), "claimed");
      assert.equal(
        tasks.get(firstTaskId),
        "delivered",
        "the steered wake run's own task stays claimed after that run completed",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each([false, true])(
  "settles a steered completion wake whose parent run is before the last compaction (restart by intent: %s)",
  (intentNamesTarget) =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        `steered-wake-after-compaction-${intentNamesTarget}`,
        true,
        false,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, steered, firstTaskId, finishTurn } = yield* restartCompletionWake(
          harness,
          false,
          true,
          intentNamesTarget,
        );
        yield* finishTurn(steered);
        const tasks = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        assert.equal(
          tasks.find((task) => task.id === firstTaskId)?.completionDelivery?.state,
          "delivered",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect(
  "offers the next completion wake when a steer restarts a wake a sibling finished behind",
  () =>
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness(
        "steered-completion-wake-behind",
        true,
        false,
      );
      const offers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
      const requests = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: (request) => Effect.sync(() => void offers.push(request)),
        take: Effect.never,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, origin, firstTaskId, siblingTaskId } = yield* restartCompletionWake(
          harness,
          true,
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const delivery = projection.runs.find((run) => run.id === origin.runId)?.delegatedCompletion
          ?.delivery;
        assert.deepInclude(delivery ?? {}, { generation: 2, taskIds: [siblingTaskId] });
        const tasks = new Map(
          projection.subagents.map((task) => [task.id, task.completionDelivery?.state]),
        );
        assert.equal(tasks.get(firstTaskId), "delivered");
        assert.equal(tasks.get(siblingTaskId), "claimed");
        assert.deepEqual(offers.at(-1)?.delegatedCompletion, {
          parentRunId: origin.runId,
          generation: 2,
          messageId: delivery!.messageId,
        });
      }).pipe(Effect.provide(harness.layer.pipe(Layer.provide(requests))));
    }),
);

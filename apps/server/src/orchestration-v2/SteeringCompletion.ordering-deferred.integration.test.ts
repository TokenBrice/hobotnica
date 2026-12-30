import { assert, it } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistryTestkit from "./ProviderAdapterRegistry.testkit.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@hobotnica/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import { commands, providerThreadFixture } from "./testkit/OrchestrationBuilders.ts";

import {
  driver,
  instanceId,
  modelSelection,
  runSelection,
  nextTurnSelectionHarness,
} from "./SteeringCompletion.testkit.ts";

it.effect.each([
  { steerAccepted: true, expectedOrder: ["first", "older", "newest"] },
  { steerAccepted: false, expectedOrder: ["first", "older", "steer", "newest"] },
] as const)(
  "queues an incoming message behind older queued work while a steer is unsettled (steerAccepted: $steerAccepted)",
  ({ steerAccepted, expectedOrder }) =>
    Effect.gen(function* () {
      const steerEntered = yield* Deferred.make<void>();
      const releaseSteer = yield* Deferred.make<void>();
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `unsettled-steer-order-${steerAccepted}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(steerEntered, undefined);
            yield* Deferred.await(releaseSteer);
            if (!steerAccepted) {
              return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: turn.providerTurnId,
                cause: "turn already completed",
              });
            }
          }),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const watchRun = (runId: typeof first.runId, status: "completed" | "running") =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === runId &&
                event.payload.status === status,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );

        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("older"),
            threadId,
            messageId: MessageId.make("message:older"),
            text: "older",
            modelSelection: runSelection,
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const steerMessageId = MessageId.make("message:steer");
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("steer"),
            threadId,
            messageId: steerMessageId,
            text: "steer",
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
          }),
        );
        const steerDelivery = yield* worker.runOnce().pipe(Effect.forkScoped);
        yield* Deferred.await(steerEntered);

        const beforeComplete = yield* orchestrator.getThreadProjection(threadId);
        const firstTurn = beforeComplete.providerTurns[0]!;
        if (steerAccepted) {
          const steerItem = beforeComplete.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === steerMessageId,
          )!;
          const readSteer = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "turn-item.updated" &&
                event.payload.id === steerItem.id &&
                event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          const now = yield* DateTime.now;
          yield* Queue.offer(events, {
            type: "turn_item.updated",
            driver,
            turnItem: { ...steerItem, status: "completed", completedAt: now, updatedAt: now },
          });
          yield* Fiber.join(readSteer);
        }

        const firstCompleted = yield* watchRun(first.runId, "completed");
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...firstTurn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: firstTurn.providerThreadId,
          providerTurnId: firstTurn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(firstCompleted);

        // Arrive after first completed but before the unsettled steer drains.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("newest"),
            threadId,
            messageId: MessageId.make("message:newest"),
            text: "newest",
            modelSelection: runSelection,
          }),
        );

        const queuedWhileUnsettled = (yield* orchestrator.getThreadProjection(threadId)).runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
        assert.deepEqual(
          started.map((turn) => turn.message.text),
          ["first"],
          "newest must not overtake older while a steer is unsettled",
        );
        assert.deepEqual(
          queuedWhileUnsettled.map((run) => run.userMessageId),
          [MessageId.make("message:older"), MessageId.make("message:newest")],
        );

        yield* Deferred.succeed(releaseSteer, undefined);
        yield* Fiber.join(steerDelivery);
        yield* worker.drain();

        // Complete each promoted turn in order until the queue empties.
        for (let index = 1; index < expectedOrder.length; index += 1) {
          assert.equal(started.length, index + 1);
          const current = started[index]!;
          const turnRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.payload.runAttemptId === current.attemptId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          const currentProjection = yield* orchestrator.getThreadProjection(threadId);
          const existingTurn = currentProjection.providerTurns.find(
            (turn) => turn.runAttemptId === current.attemptId,
          );
          if (existingTurn === undefined) {
            yield* Fiber.join(turnRunning);
          } else {
            yield* Fiber.interrupt(turnRunning);
          }
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
            (candidate) => candidate.runAttemptId === current.attemptId,
          )!;
          if (index + 1 < expectedOrder.length) {
            const done = yield* watchRun(current.runId, "completed");
            const nextStarted = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id !== current.runId &&
                  event.payload.status === "starting",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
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
              runOrdinal: current.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(done);
            yield* Fiber.join(nextStarted);
            yield* worker.drain();
          }
        }

        assert.deepEqual(
          started.map((turn) => turn.message.text),
          [...expectedOrder],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  {
    name: "starts the queued run after a validation failure when an in-flight steer settles",
    failureClass: "validation_error" as const,
    expectStarted: true,
    expectHeld: false,
  },
  {
    name: "preserves the queue hold after a provider failure when an in-flight steer settles",
    failureClass: "provider_error" as const,
    expectStarted: false,
    expectHeld: true,
  },
  {
    name: "preserves the queue hold after a usage-limit failure when an in-flight steer settles",
    failureClass: "usage_limit" as const,
    expectStarted: false,
    expectHeld: false,
  },
] as const)("$name", ({ failureClass, expectStarted, expectHeld }) =>
  Effect.gen(function* () {
    const steerEntered = yield* Deferred.make<void>();
    const releaseSteer = yield* Deferred.make<void>();
    const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      `failed-run-unsettled-steer-${failureClass}`,
      false,
      true,
      Effect.void,
      true,
      undefined,
      (turn) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(steerEntered, undefined);
          yield* Deferred.await(releaseSteer);
          return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
            driver,
            providerThreadId: turn.providerThread.id,
            providerTurnId: turn.providerTurnId,
            cause: "turn already failed",
          });
        }),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const first = started[0]!;

      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("older"),
          threadId,
          messageId: MessageId.make("message:older"),
          text: "older",
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
        }),
      );
      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "steer",
          modelSelection: runSelection,
          dispatchMode: { type: "steer_active", targetRunId: first.runId },
        }),
      );
      const steerDelivery = yield* worker.runOnce().pipe(Effect.forkScoped);
      yield* Deferred.await(steerEntered);

      const failed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "failed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const now = yield* DateTime.now;
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "failed", completedAt: now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        failureItemOrdinal: first.runOrdinal * 100 + 2,
        status: "failed",
        failure:
          failureClass === "usage_limit"
            ? {
                class: "usage_limit",
                message: "Usage limit reached",
                code: "rate_limit",
                retryable: true,
                resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
              }
            : {
                class: failureClass,
                message:
                  failureClass === "validation_error" ? "Invalid request" : "Provider crashed",
                code: failureClass,
                retryable: failureClass !== "validation_error",
              },
        threadDisposition: "reusable",
      });
      yield* Fiber.join(failed);
      assert.deepEqual(
        started.map((item) => item.message.text),
        ["first"],
      );

      yield* Deferred.succeed(releaseSteer, undefined);
      yield* Fiber.join(steerDelivery);
      yield* worker.drain();

      assert.deepEqual(
        started.map((item) => item.message.text),
        expectStarted ? ["first", "older"] : ["first"],
      );
      const after = yield* orchestrator.getThreadProjection(threadId);
      const olderRun = after.runs.find(
        (run) => run.userMessageId === MessageId.make("message:older"),
      );
      if (expectStarted) {
        assert.equal(olderRun?.status, "running");
      } else {
        assert.equal(olderRun?.status, "queued");
        assert.equal(olderRun?.queueHeld === true, expectHeld);
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "promotes the queued run when a steer settles after run.finalize has already completed",
  () =>
    Effect.gen(function* () {
      const steerEntered = yield* Deferred.make<void>();
      const releaseSteer = yield* Deferred.make<void>();
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steer-settles-after-run-finalize",
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(steerEntered, undefined);
            yield* Deferred.await(releaseSteer);
            return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
              cause: "turn already failed",
            });
          }),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;

        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("older"),
            threadId,
            messageId: MessageId.make("message:older"),
            text: "older",
            modelSelection: runSelection,
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("steer"),
            threadId,
            messageId: MessageId.make("message:steer"),
            text: "steer",
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
          }),
        );
        const steerDelivery = yield* worker.runOnce().pipe(Effect.forkScoped);
        yield* Deferred.await(steerEntered);

        const failed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === first.runId &&
              event.payload.status === "failed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        const now = yield* DateTime.now;
        const beforeFail = yield* orchestrator.getThreadProjection(threadId);
        const turn = beforeFail.providerTurns[0]!;
        const providerThread = beforeFail.providerThreads[0]!;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          failureItemOrdinal: first.runOrdinal * 100 + 2,
          status: "failed",
          failure: {
            class: "validation_error",
            message: "Invalid request",
            code: "validation_error",
            retryable: false,
          },
          threadDisposition: "reusable",
        });
        yield* Fiber.join(failed);

        // Enqueue a late steer after run.finalize so run.finalize runs first while hasUnsettledSteer is true.
        yield* outbox.enqueue([
          {
            id: "effect:late-steer-after-finalize",
            commandId: CommandId.make("command:late-steer-after-finalize"),
            threadId,
            request: {
              type: "provider-turn.steer",
              providerSessionId: providerThread.providerSessionId!,
              providerThreadId: providerThread.id,
              providerTurnId: turn.id,
              messageId: MessageId.make("message:steer"),
            },
          },
        ]);

        yield* Deferred.succeed(releaseSteer, undefined);
        yield* Fiber.join(steerDelivery);

        // Claim and execute run.finalize while the late steer is still pending in the outbox.
        assert.isTrue(yield* worker.runOnce());
        const finalizeRow = yield* outbox.get(`effect:run.finalize:${first.runId}`);
        assert.equal(finalizeRow._tag === "Some" ? finalizeRow.value.status : null, "succeeded");
        assert.deepEqual(
          started.map((item) => item.message.text),
          ["first"],
        );

        // Settling the last steer after run.finalize already succeeded must still promote older.
        yield* worker.drain();
        assert.deepEqual(
          started.map((item) => item.message.text),
          ["first", "older"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  "steers when non-interrupting",
  "queues without active steering",
  "queues with interrupting steering",
  "falls back on turn completion",
  "drops stale follow-up after unwatch",
  "cancels pending steer when unwatched before worker delivers",
  "falls back cleanly on steerDeclined",
] as const)("delivers pull-request watch updates mid-turn: %s", (mode) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`pr-watch-steer-${mode.replaceAll(" ", "-")}`);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const steered: ProviderAdapter.ProviderAdapterV2SteerInput[] = [];
    const steerEntered = yield* Deferred.make<void>();
    const releaseSteer = yield* Deferred.make<void>();
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: mode !== "queues without active steering",
        activeSteeringInterruptsTools: mode === "queues with interrupting steering",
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
                steered.push(turn);
                if (mode === "falls back cleanly on steerDeclined") {
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                  });
                }
                if (
                  mode === "falls back on turn completion" ||
                  mode === "drops stale follow-up after unwatch"
                ) {
                  yield* Deferred.succeed(steerEntered, undefined);
                  yield* Deferred.await(releaseSteer);
                  return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                    cause: "turn already completed",
                  });
                }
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
      const threadId = ThreadId.make("thread:pr-watch-steer");
      const key = { host: "github.com", repository: "acme/repo", number: 2775 };
      const watchEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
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
          projectId: ProjectId.make("project:pr-watch-steer"),
          title: "PR watch steer",
          modelSelection,
          worktreePath: cwd,
        }),
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("watch"),
        threadId,
        ...key,
        watching: true,
        link: { url: "https://github.com/acme/repo/pull/2775", source: "agent" },
      });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);

      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("message:first"),
          text: "working on PR",
        }),
      );
      const running = yield* watchEvent(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;

      const wakeId = MessageId.make("message:pr-watch-wake");
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-wake"),
        threadId,
        ...key,
        startedAt: initialWatch.startedAt,
        watch: { ...initialWatch, headSha: "head-a", wakes: 1 },
        wake: {
          messageId: wakeId,
          text: "Update on pull request #2775: checks failed",
          notification: {
            source: { kind: "monitor" },
            outcome: "failed",
            summary: "#2775: checks failed",
          },
        },
      });

      const finishFirstTurn = Effect.gen(function* () {
        const completed = yield* watchEvent(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "completed",
        );
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        const now = yield* DateTime.now;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: now },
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
      });

      if (mode === "steers when non-interrupting") {
        yield* worker.drain();
        assert.equal(steered.length, 1);
        assert.equal(steered[0]?.message.messageId, wakeId);
        assert.equal(started.length, 1);
        const proj = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(proj.runs.some((run) => run.status === "queued"));
        assert.isTrue(
          proj.visibleTurnItems.some(
            ({ item }) =>
              item.type === "notification" &&
              item.runId === first.runId &&
              item.summary === "#2775: checks failed",
          ),
        );
        return;
      }

      if (
        mode === "queues without active steering" ||
        mode === "queues with interrupting steering"
      ) {
        yield* worker.drain();
        assert.equal(steered.length, 0);
        const queuedProj = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(
          queuedProj.runs.some((run) => run.status === "queued" && run.userMessageId === wakeId),
        );
        yield* finishFirstTurn;
        yield* worker.drain();
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, wakeId);
        return;
      }

      if (mode === "cancels pending steer when unwatched before worker delivers") {
        // PR is unwatched after the steer effect is committed, before the effect worker delivers it.
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("unwatch-before-deliver"),
          threadId,
          ...key,
          watching: false,
        });
        yield* worker.drain();
        assert.equal(steered.length, 0);
        assert.equal(started.length, 1);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(after.runs.some((run) => run.status === "queued"));
        const noticeItem = after.turnItems.find(
          (item) => item.type === "notification" && item.summary === "#2775: checks failed",
        );
        assert.equal(noticeItem?.status, "cancelled");
        return;
      }

      if (mode === "falls back cleanly on steerDeclined") {
        yield* worker.drain();
        assert.equal(steered.length, 1);
        const queuedProj = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(
          queuedProj.runs.some((run) => run.status === "queued" && run.userMessageId === wakeId),
        );
        // Retained fallback item must stay hidden in full projection, bounded window, and shell count.
        assert.isFalse(
          queuedProj.visibleTurnItems.some(
            ({ item }) =>
              (item.type === "notification" && item.summary === "#2775: checks failed") ||
              (item.type === "user_message" && item.messageId === wakeId),
          ),
        );
        const window = yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 20 });
        assert.equal(window.projection.visibleTurnItems.length, queuedProj.visibleTurnItems.length);
        const shell = yield* orchestrator.getThreadShell(threadId);
        assert.equal(shell?.visibleItemCount, queuedProj.visibleTurnItems.length);
        // A second wake on the same PR must not steer past the declined queued wake; it coalesces.
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-wake-2"),
          threadId,
          ...key,
          startedAt: initialWatch.startedAt,
          watch: { ...initialWatch, headSha: "head-a", wakes: 2 },
          wake: {
            messageId: MessageId.make("message:pr-watch-wake-2"),
            text: 'Update on pull request #2775: 1 new comment\n\nLook into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and Hobotnica wakes you on the next change. When you hand the work back to the user, call watch_pull_request(action:"unwatch") first so the thread returns to their inbox.',
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "#2775: new comments",
            },
            includesRemarks: true,
          },
        });
        // A comment-limit end notice (watch: null while PR is still open) must not overtake the
        // queued wake; it coalesces into the single queued turn and drops the watching closing.
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-wake-end"),
          threadId,
          ...key,
          startedAt: initialWatch.startedAt,
          watch: null,
          wake: {
            messageId: MessageId.make("message:pr-watch-wake-end"),
            text: "Pull request #2775 reached the comment watch limit, so Hobotnica stopped watching it.",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "#2775: watch limit reached",
            },
          },
        });
        yield* worker.drain();
        assert.equal(steered.length, 1);
        const coalescedProj = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(
          coalescedProj.runs.filter((run) => run.status === "queued"),
          1,
        );
        yield* finishFirstTurn;
        yield* worker.drain();
        assert.equal(started.length, 2);
        assert.include(started[1]?.message.text ?? "", "checks failed");
        assert.include(started[1]?.message.text ?? "", "1 new comment");
        assert.include(started[1]?.message.text ?? "", "reached the comment watch limit");
        assert.notInclude(started[1]?.message.text ?? "", "This PR stays linked and watched");
        return;
      }

      const delivery = yield* worker.runOnce().pipe(Effect.forkScoped);
      yield* Deferred.await(steerEntered);
      yield* finishFirstTurn;
      if (mode === "drops stale follow-up after unwatch") {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("unwatch"),
          threadId,
          ...key,
          watching: false,
        });
      }
      yield* Deferred.succeed(releaseSteer, undefined);
      yield* Fiber.join(delivery);
      yield* worker.drain();
      if (mode === "drops stale follow-up after unwatch") {
        assert.equal(started.length, 1);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const noticeItem = after.turnItems.find(
          (item) => item.type === "notification" && item.summary === "#2775: checks failed",
        );
        assert.equal(noticeItem?.status, "cancelled");
      } else {
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, wakeId);
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `pr-watch-steer-${mode}` },
          ProviderAdapterRegistryTestkit.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect.each([
  "steers once running",
  "preserves queue order if deferred steer declines",
  "stays queued when provider lacks active steering",
  "unparks when target fails before running",
  "cancels if unwatched before running",
] as const)("handles pull-request watch updates arriving while a run is starting: %s", (mode) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`pr-watch-deferred-${mode.replaceAll(" ", "-")}`);
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const steered: ProviderAdapter.ProviderAdapterV2SteerInput[] = [];
    const allowRunning = yield* Deferred.make<void>();
    const startEntered = yield* Deferred.make<void>();
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      turns: {
        ...CodexProviderCapabilitiesV2.turns,
        supportsActiveSteering: mode !== "stays queued when provider lacks active steering",
        activeSteeringInterruptsTools: false,
      },
    };
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(startEntered, undefined);
          yield* Deferred.await(allowRunning);
          if (mode === "unparks when target fails before running") {
            return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver,
              providerSessionId: input.providerSessionId,
              cause: "session open failed",
            });
          }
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
                steered.push(turn);
                if (mode === "preserves queue order if deferred steer declines") {
                  return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                  });
                }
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
      const threadId = ThreadId.make("thread:pr-watch-deferred");
      const key = { host: "github.com", repository: "acme/repo", number: 2775 };
      const watchEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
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
          projectId: ProjectId.make("project:pr-watch-deferred"),
          title: "PR watch deferred",
          modelSelection,
          worktreePath: cwd,
        }),
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("watch"),
        threadId,
        ...key,
        watching: true,
        link: { url: "https://github.com/acme/repo/pull/2775", source: "agent" },
      });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);

      yield* orchestrator.dispatch(
        commands.messageDispatch({
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("message:first"),
          text: "starting turn",
        }),
      );
      const startFiber = yield* worker.runOnce().pipe(Effect.forkScoped);
      yield* Deferred.await(startEntered);

      // Two updates arrive while the turn is still starting; they coalesce into one parked wake.
      const wake1 = MessageId.make("message:deferred-wake-1");
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("wake-1"),
        threadId,
        ...key,
        startedAt: initialWatch.startedAt,
        watch: { ...initialWatch, headSha: "head-a", wakes: 1 },
        wake: {
          messageId: wake1,
          text: 'Update on pull request #2775:\n- Checks failed on head-a\n\nLook into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and Hobotnica wakes you on the next change. When you hand the work back to the user, call watch_pull_request(action:"unwatch") first so the thread returns to their inbox.',
          notification: {
            source: { kind: "monitor" },
            outcome: "failed",
            summary: "#2775: checks failed",
          },
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("wake-2"),
        threadId,
        ...key,
        startedAt: initialWatch.startedAt,
        watch: { ...initialWatch, headSha: "head-a", wakes: 2 },
        wake: {
          messageId: MessageId.make("message:deferred-wake-2"),
          text: 'Update on pull request #2775:\n- 1 new comment\n\nLook into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and Hobotnica wakes you on the next change. When you hand the work back to the user, call watch_pull_request(action:"unwatch") first so the thread returns to their inbox.',
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "#2775: new comments",
          },
          includesRemarks: true,
        },
      });
      const parked = yield* orchestrator.getThreadProjection(threadId);
      const firstRun = parked.runs.find(
        (run) => run.userMessageId === MessageId.make("message:first"),
      )!;
      const parkedRuns = parked.runs.filter((run) => run.status === "queued");
      assert.lengthOf(parkedRuns, 1);
      assert.equal(parkedRuns[0]?.steerWhenReadyRunId, firstRun.id);
      const parkedMessage = parked.messages.find((m) => m.id === parkedRuns[0]!.userMessageId)!;
      assert.equal(
        parkedMessage.notification?.summary,
        "#2775: checks failed; #2775: new comments",
      );
      assert.include(parkedMessage.text, "This PR stays linked and watched");
      assert.notInclude(parkedMessage.text, "Each PR Hobotnica still watches");

      if (mode === "preserves queue order if deferred steer declines") {
        // A user message queues behind the parked wake while the first turn is still starting.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("later-user"),
            threadId,
            messageId: MessageId.make("message:later-user"),
            text: "later user message",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
      }

      if (mode === "cancels if unwatched before running") {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("unwatch"),
          threadId,
          ...key,
          watching: false,
        });
        // Eager pruning cancels the queued wake immediately while the turn is still starting.
        const pruned = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(pruned.runs.some((run) => run.status === "queued"));
      }

      const settledDeferred =
        mode === "steers once running" ||
        mode === "preserves queue order if deferred steer declines"
          ? yield* watchEvent(
              (event) =>
                event.type === "turn-item.updated" && event.payload.type === "notification",
            )
          : mode === "stays queued when provider lacks active steering" ||
              mode === "unparks when target fails before running"
            ? yield* watchEvent(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === parkedRuns[0]!.id &&
                  event.payload.steerWhenReadyRunId === undefined,
              )
            : null;
      yield* Deferred.succeed(allowRunning, undefined);
      yield* Fiber.join(startFiber);
      if (mode === "unparks when target fails before running") {
        // Exhaust start retries so the target run settles as failed and unparks the queued wake.
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* TestClock.adjust("10 seconds");
          yield* worker.drain();
        }
      }
      if (settledDeferred !== null) yield* Fiber.join(settledDeferred);
      yield* worker.drain();

      if (mode === "steers once running") {
        assert.equal(steered.length, 1);
        assert.include(steered[0]?.message.text ?? "", "Checks failed on head-a");
        assert.include(steered[0]?.message.text ?? "", "1 new comment");
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(after.runs.some((run) => run.status === "queued"));
      } else if (mode === "preserves queue order if deferred steer declines") {
        assert.equal(steered.length, 1);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const queuedOrder = after.runs
          .filter((run) => run.status === "queued")
          .toSorted(
            (left, right) =>
              (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
          )
          .map((run) => run.userMessageId);
        // The declined parked wake stays ahead of the user message that arrived after it.
        assert.deepEqual(queuedOrder, [wake1, MessageId.make("message:later-user")]);
      } else if (mode === "unparks when target fails before running") {
        assert.equal(steered.length, 0);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const remaining = after.runs.filter((run) => run.status === "queued");
        assert.lengthOf(remaining, 1);
        assert.isUndefined(remaining[0]?.steerWhenReadyRunId);
      } else if (mode === "stays queued when provider lacks active steering") {
        assert.equal(steered.length, 0);
        const after = yield* orchestrator.getThreadProjection(threadId);
        const remaining = after.runs.filter((run) => run.status === "queued");
        assert.lengthOf(remaining, 1);
        assert.isUndefined(remaining[0]?.steerWhenReadyRunId);
        // Advancing headSha eagerly trims the outdated checks section while preserving comments.
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("advance-head"),
          threadId,
          ...key,
          startedAt: initialWatch.startedAt,
          watch: { ...initialWatch, headSha: "head-b", wakes: 2 },
        });
        const trimmed = yield* orchestrator.getThreadProjection(threadId);
        const trimmedMessage = trimmed.messages.find((m) => m.id === remaining[0]!.userMessageId)!;
        assert.equal(trimmedMessage.notification?.summary, "#2775: new comments");
        assert.notInclude(trimmedMessage.text, "Checks failed on head-a");
        assert.include(trimmedMessage.text, "1 new comment");
      } else {
        assert.equal(steered.length, 0);
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `pr-watch-deferred-${mode}` },
          ProviderAdapterRegistryTestkit.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

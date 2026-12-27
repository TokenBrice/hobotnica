import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as ProviderAdapter from "@hobotnica/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { commands, events as testEvents } from "./testkit/OrchestrationBuilders.ts";
import { makeStubAdapter } from "../testUtils/layers.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
// Holds model-selection planning until both racing commands have read no receipt.
let capabilityGate: Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error> | undefined;
const adapter = makeStubAdapter("No provider process needed for metadata controls", {
  getCapabilities: () =>
    (capabilityGate ?? Effect.void).pipe(Effect.as(CodexProviderCapabilitiesV2)),
});
const layerTest = ProviderReplayHarness.replayHarnessLayer("receipt-race", [adapter]);

it.effect("a receipt for a different command type cannot resume the same thread's queue", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:receipt-type");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("command:receipt-type:create"),
        threadId,
        projectId: ProjectId.make("project:receipt-type"),
        title: "Receipt type",
        modelSelection,
      }),
    );
    yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("command:receipt-type:queued"),
        threadId,
        messageId: MessageId.make("message:receipt-type"),
        text: "Wait for the drain",
      }),
    );
    yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;
    const commandId = CommandId.make("command:receipt-type:shared");
    const rename = {
      type: "thread.metadata.update" as const,
      commandId,
      threadId,
      title: "Renamed",
    };
    const original = yield* orchestrator.dispatch(rename);
    const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
    assert.deepInclude(runs[0], { status: "queued", queueHeld: true, drainHeld: true });
    const effects = sql`SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`;
    const before = yield* effects;
    const error = yield* orchestrator
      .dispatch({ type: "queue.resume", commandId, threadId })
      .pipe(Effect.flip);
    assert.deepInclude(error, {
      _tag: "OrchestratorCommandIdConflictError",
      receiptCommandType: rename.type,
      commandType: "queue.resume",
      receiptThreadId: threadId,
      commandThreadId: threadId,
    });
    assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs, runs);
    assert.deepEqual(yield* effects, before);
    assert.deepEqual(yield* orchestrator.dispatch(rename), { ...original, replayed: true });

    const edit = {
      type: "queued-run.edit" as const,
      commandId: CommandId.make("command:receipt-type:rejected"),
      threadId,
      runId: RunId.make("run:missing"),
      text: "Edit a missing run",
    };
    assert.equal(
      (yield* orchestrator.dispatch(edit).pipe(Effect.flip))._tag,
      "OrchestratorCommandRejectedError",
    );
    assert.equal(
      (yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: edit.commandId,
          threadId,
        })
        .pipe(Effect.flip))._tag,
      "OrchestratorCommandIdConflictError",
    );
    assert.equal(
      (yield* orchestrator.dispatch(edit).pipe(Effect.flip))._tag,
      "OrchestratorCommandPreviouslyRejectedError",
    );
    assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs, runs);
    assert.deepEqual(yield* effects, before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a command id reused concurrently for two threads succeeds for only one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadIds = [ThreadId.make("thread:race-a"), ThreadId.make("thread:race-b")];
    for (const threadId of threadIds) {
      yield* orchestrator.dispatch(
        commands.threadCreate({
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project:receipt-race"),
          title: threadId,
          modelSelection,
        }),
      );
    }

    const arrived = yield* Ref.make(0);
    const bothArrived = yield* Deferred.make<void>();
    capabilityGate = Effect.gen(function* () {
      if ((yield* Ref.updateAndGet(arrived, (count) => count + 1)) === 2) {
        yield* Deferred.succeed(bothArrived, undefined);
      }
      yield* Deferred.await(bothArrived);
    });
    const setModel = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:shared"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
    const exits = yield* Effect.forEach(threadIds, (threadId) => Effect.exit(setModel(threadId)), {
      concurrency: "unbounded",
    }).pipe(Effect.ensuring(Effect.sync(() => (capabilityGate = undefined))));

    const winner = exits.findIndex(Exit.isSuccess);
    const loser = exits.findIndex(Exit.isFailure);
    assert.isAtLeast(winner, 0);
    assert.isAtLeast(loser, 0);
    const winnerExit = exits[winner]!;
    const loserExit = exits[loser]!;
    assert.isTrue(Exit.isSuccess(winnerExit) && Exit.isFailure(loserExit));
    if (Exit.isFailure(loserExit)) {
      const error = Cause.findErrorOption(loserExit.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
        if (error.value._tag === "OrchestratorCommandIdConflictError") {
          assert.equal(error.value.receiptThreadId, threadIds[winner]);
          assert.equal(error.value.commandThreadId, threadIds[loser]);
        }
      }
    }

    const models = yield* Effect.forEach(threadIds, (threadId) =>
      projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.modelSelection.model)),
    );
    assert.equal(models[winner], "gpt-6");
    assert.equal(models[loser], "gpt-5.1-codex");

    const noOpArrived = yield* Ref.make(0);
    const bothNoOpsArrived = yield* Deferred.make<void>();
    const getThreadRecords = projections.getThreadRecords;
    using _records = vi.spyOn(projections, "getThreadRecords").mockImplementation((...args) =>
      Effect.gen(function* () {
        if ((yield* Ref.updateAndGet(noOpArrived, (count) => count + 1)) === 2) {
          yield* Deferred.succeed(bothNoOpsArrived, undefined);
        }
        yield* Deferred.await(bothNoOpsArrived);
        return yield* getThreadRecords(...args);
      }),
    );
    // Nothing is left running, so settling background work writes no events.
    const settleNothing = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("command:shared-noop"),
        threadId,
        providerThreadId: ProviderThreadId.make("provider-thread:shared-noop"),
        providerTurnId: ProviderTurnId.make("provider-turn:shared-noop"),
      });
    const noOpExits = yield* Effect.forEach(
      threadIds,
      (threadId) => Effect.exit(settleNothing(threadId)),
      {
        concurrency: "unbounded",
      },
    );
    const noOpWinner = noOpExits.findIndex(Exit.isSuccess);
    const noOpLoser = noOpExits.findIndex(Exit.isFailure);
    assert.isAtLeast(noOpWinner, 0);
    assert.isAtLeast(noOpLoser, 0);
    const noOpFailure = noOpExits[noOpLoser]!;
    if (Exit.isFailure(noOpFailure)) {
      const error = Cause.findErrorOption(noOpFailure.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
      }
    }
    const noOpReplay = yield* settleNothing(threadIds[noOpWinner]!);
    const noOpSuccess = noOpExits[noOpWinner]!;
    if (Exit.isSuccess(noOpSuccess)) {
      assert.equal(noOpReplay.sequence, noOpSuccess.value.sequence);
      assert.deepEqual(noOpReplay.storedEvents, []);
    }

    // The winner's own thread still replays its receipt.
    const replay = yield* setModel(threadIds[winner]!);
    if (Exit.isSuccess(winnerExit)) {
      assert.equal(replay.sequence, winnerExit.value.sequence);
      assert.isAbove(replay.storedEvents.length, 0);
      assert.deepEqual(
        replay.storedEvents.map((stored) => stored.sequence),
        winnerExit.value.storedEvents.map((stored) => stored.sequence),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records an eventless refusal but accepts a repeat of the same run output", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:eventless");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create:eventless"),
        threadId,
        projectId: ProjectId.make("project:eventless"),
        title: "Eventless commands",
        modelSelection,
      }),
    );
    const missing = {
      type: "runtime-request.delivery.fail",
      threadId,
      requestId: RuntimeRequestId.make("missing"),
      commandId: CommandId.make("missing:eventless"),
    } as const;
    assert.include(yield* orchestrator.dispatch(missing).pipe(Effect.flip), {
      _tag: "OrchestratorDispatchError",
      reason: "invalid",
    });
    assert.equal(
      (yield* orchestrator.dispatch(missing).pipe(Effect.flip))._tag,
      "OrchestratorCommandPreviouslyRejectedError",
    );
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("message:eventless"),
        messageId: MessageId.make("message:eventless"),
        threadId,
        text: "Report a result",
        outputSchema: { type: "object" },
      }),
    );
    const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
    // Submitting the result must not decode unrelated runs.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run:unrelated', ${threadId}, 0, 'codex', 'completed', '2026-01-01', '{}')`;
    const submit = {
      type: "run.output.submit",
      threadId,
      runId,
      commandId: CommandId.make("submit:first"),
      value: { head: "abc" },
    } as const;
    const first = yield* orchestrator.dispatch(submit);
    const repeated = { ...submit, commandId: CommandId.make("submit:repeat") };
    const result = yield* orchestrator.dispatch(repeated);
    assert.deepEqual(result, { sequence: first.sequence, storedEvents: [] });
    assert.deepEqual(yield* orchestrator.dispatch(repeated), { ...result, replayed: true });
    assert.include(
      yield* orchestrator
        .dispatch({
          ...submit,
          commandId: CommandId.make("submit:changed"),
          value: { head: "def" },
        })
        .pipe(Effect.flip),
      { reason: "invalid" },
    );
  }).pipe(Effect.provide(layerTest)),
);

const unreadableProvider = new ProviderAdapter.ProviderAdapterProtocolError({
  driver: ProviderDriverKind.make("codex"),
  detail: "capabilities unavailable",
});

/** One message queued behind a drain, whose start then meets whatever the gate is set to. */
const queuedThread = Effect.fn("queuedThread")(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* Effect.addFinalizer(() => Effect.sync(() => (capabilityGate = undefined)));
  yield* orchestrator.dispatch(
    commands.threadCreate({
      commandId: CommandId.make(`create:${name}`),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Transient start",
      modelSelection,
    }),
  );
  yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
  yield* orchestrator.dispatch(
    commands.messageDispatch({
      commandId: CommandId.make(`send:${name}`),
      threadId,
      messageId: MessageId.make(`message:${name}`),
      text: "Wait for the drain",
    }),
  );
  yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;
  return {
    threadId,
    resume: orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make(`resume:${name}`),
      threadId,
    }),
    read: orchestrator.getThreadProjection(threadId).pipe(
      Effect.map(({ runs, turnItems }) => ({
        status: runs[0]?.status,
        errors: turnItems.filter((item) => item.type === "error").length,
      })),
    ),
  };
});

/** Fails every start, and hands out one arrival per attempt; an attempt reads three times. */
const failingGate = Effect.gen(function* () {
  const arrivals = yield* Queue.unbounded<void>();
  capabilityGate = Queue.offer(arrivals, undefined).pipe(
    Effect.andThen(Effect.fail(unreadableProvider)),
  );
  return Queue.take(arrivals).pipe(Effect.repeat({ times: 2 }), Effect.asVoid);
});

/** Waits out work holding the thread's dispatch lock. */
const afterThreadWork = Effect.fn("afterThreadWork")(function* (threadId: ThreadId, name: string) {
  yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    type: "thread.metadata.update",
    commandId: CommandId.make(`settle:${name}`),
    threadId,
    title: name,
  });
});

it.effect("starts a queued run through one failed read", () =>
  Effect.gen(function* () {
    const { resume, read } = yield* queuedThread("one-failed-read");
    let remaining = 1;
    capabilityGate = Effect.suspend(() =>
      remaining-- > 0 ? Effect.fail(unreadableProvider) : Effect.void,
    );
    yield* resume;
    assert.deepEqual(yield* read, { status: "starting", errors: 0 });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("retries a queued run on an idle thread once its provider reads again", () =>
  Effect.gen(function* () {
    const { threadId, resume, read } = yield* queuedThread("idle-retry");
    const attempted = yield* failingGate;
    yield* resume;
    yield* attempted;
    assert.deepEqual(yield* read, { status: "queued", errors: 0 });

    const reached = yield* Deferred.make<void>();
    capabilityGate = Deferred.succeed(reached, undefined).pipe(Effect.asVoid);
    yield* TestClock.adjust("1 second");
    yield* Deferred.await(reached);
    yield* afterThreadWork(threadId, "retried");
    assert.deepEqual(yield* read, { status: "starting", errors: 0 });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("fails a queued run visibly once its start retries run out", () =>
  Effect.gen(function* () {
    const { threadId, resume, read } = yield* queuedThread("exhausted");
    const attempted = yield* failingGate;
    yield* resume;
    yield* attempted;
    for (const seconds of [1, 5, 15, 30, 60]) {
      assert.deepEqual(yield* read, { status: "queued", errors: 0 });
      yield* TestClock.adjust(`${seconds} seconds`);
      yield* attempted;
      yield* afterThreadWork(threadId, `after-${seconds}`);
    }
    assert.deepEqual(yield* read, { status: "failed", errors: 1 });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("unparks a steer although the queue cannot start when its target run ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const { threadId, resume } = yield* queuedThread("unpark");
    yield* resume;
    const steerId = MessageId.make("message:unpark:steer");
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("steer:unpark"),
        threadId,
        messageId: steerId,
        text: "Steer once it runs",
        deliveryIntent: "steer",
        dispatchMode: { type: "queue_after_active" },
      }),
    );
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const target = runs[0]!;
    const parked = runs.find((run) => run.userMessageId === steerId)!;
    assert.equal(parked.steerWhenReadyRunId, target.id);

    const attempted = yield* failingGate;
    const unparked = yield* eventSink.stream({ threadId }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === parked.id &&
          event.payload.steerWhenReadyRunId === undefined,
      ),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        testEvents.runUpdated({
          id: "event:unpark:completed",
          threadId,
          occurredAt: now,
          payload: { ...target, status: "completed", completedAt: now },
        }),
      ],
    });
    yield* attempted;
    yield* Fiber.join(unparked);
    const kept = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.id === parked.id,
    );
    assert.equal(kept?.status, "queued");
    assert.isUndefined(kept?.steerWhenReadyRunId);
  }).pipe(Effect.provide(layerTest)),
);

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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { CodexProviderCapabilitiesV2 } from "./Adapters/codexIdentity.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { commands } from "./testkit/OrchestrationBuilders.ts";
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

it.effect.each([
  ["one failed read", 1],
  ["a provider that stays unreadable", Number.POSITIVE_INFINITY],
] as const)("keeps a queued run startable through %s", ([, failures]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:transient-start");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create:transient-start"),
        threadId,
        projectId: ProjectId.make("project:transient-start"),
        title: "Transient start",
        modelSelection,
      }),
    );
    yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
    yield* orchestrator.dispatch(
      commands.messageDispatch({
        commandId: CommandId.make("send:transient-start"),
        threadId,
        messageId: MessageId.make("message:transient-start"),
        text: "Wait for the drain",
      }),
    );
    yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;
    let remaining: number = failures;
    capabilityGate = Effect.suspend(() =>
      remaining-- > 0
        ? Effect.fail(
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: ProviderDriverKind.make("codex"),
              detail: "capabilities unavailable",
            }),
          )
        : Effect.void,
    );
    const resumed = yield* orchestrator
      .dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume:transient-start"),
        threadId,
      })
      .pipe(Effect.exit, Effect.ensuring(Effect.sync(() => (capabilityGate = undefined))));

    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.isEmpty(after.turnItems.filter((item) => item.type === "error"));
    if (failures === 1) {
      assert.isTrue(Exit.isSuccess(resumed));
      assert.equal(after.runs[0]?.status, "starting");
      return;
    }
    assert.isTrue(Exit.isFailure(resumed));
    assert.equal(after.runs[0]?.status, "queued");
    yield* orchestrator.resumeQueuedRuns;
    assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status, "starting");
  }).pipe(Effect.provide(layerTest)),
);

import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { AdoptedWork } from "../provider/worker/AdoptedWork.ts";

it.effect("reconciles worker write acknowledgements before cancelling process-bound effects", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:adopted");
    const providerSessionId = ProviderSessionId.make("session:adopted");
    const requestId = RuntimeRequestId.make("request:written");
    const workerId = "before-restart";
    const request = { type: "runtime-request.respond", requestId, providerSessionId } as const;
    const enqueue = (id: string, data: EffectOutbox.OrchestrationEffectRequestV2) =>
      outbox.enqueue([{ id, commandId: CommandId.make(`command:${id}`), threadId, request: data }]);
    yield* enqueue("written", request);
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "written");
    yield* enqueue("unwritten", {
      ...request,
      requestId: RuntimeRequestId.make("request:unwritten"),
    });
    yield* enqueue("stale-session", {
      ...request,
      providerSessionId: ProviderSessionId.make("session:stale"),
    });
    const runId = RunId.make("run:started");
    yield* enqueue("started", { type: "provider-turn.start", runId });

    const adopted = new Map([
      [
        threadId,
        {
          providerSessionId,
          startedRunIds: new Set([runId]),
          writtenResponses: new Set([requestId]),
        },
      ],
    ]);
    assert.deepEqual(
      yield* outbox.reconcileAfterProcessLoss.pipe(Effect.provideService(AdoptedWork, adopted)),
      { cancelled: 1, requeued: 0 },
    );
    assert.equal(Option.getOrThrow(yield* outbox.get("written")).status, "succeeded");
    assert.equal(Option.getOrThrow(yield* outbox.get("started")).status, "succeeded");
    assert.equal(Option.getOrThrow(yield* outbox.get("stale-session")).status, "cancelled");
    const pending = Option.getOrThrow(yield* outbox.claimNext({ workerId: "after-restart" }));
    assert.equal(pending.id, "unwritten");
    assert.deepEqual(pending.request, {
      ...request,
      requestId: RuntimeRequestId.make("request:unwritten"),
    });
    assert.deepEqual(
      yield* outbox.reconcileAfterProcessLoss.pipe(Effect.provideService(AdoptedWork, adopted)),
      { cancelled: 0, requeued: 1 },
    );
    assert.equal(Option.getOrThrow(yield* outbox.get("unwritten")).status, "pending");
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);

it.effect("redelivers an adopted turn's pending and leased Stop after restart", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:adopted-stop");
    const providerSessionId = ProviderSessionId.make("session:adopted-stop");
    const workerId = "stop-worker";
    const request = {
      type: "provider-turn.interrupt",
      providerSessionId,
      providerThreadId: ProviderThreadId.make("provider-thread:stop"),
      providerTurnId: ProviderTurnId.make("provider-turn:stop"),
    } as const;
    const enqueue = (id: string) =>
      outbox.enqueue([{ id, commandId: CommandId.make(`command:${id}`), threadId, request }]);
    yield* enqueue("leased-stop");
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "leased-stop");
    yield* enqueue("pending-stop");
    const adopted = new Map([
      [
        threadId,
        {
          providerSessionId,
          startedRunIds: new Set<RunId>(),
          writtenResponses: new Set<RuntimeRequestId>(),
        },
      ],
    ]);
    assert.deepEqual(
      yield* outbox.reconcileAfterProcessLoss.pipe(Effect.provideService(AdoptedWork, adopted)),
      { cancelled: 0, requeued: 1 },
    );
    for (const id of ["leased-stop", "pending-stop"]) {
      const effect = Option.getOrThrow(yield* outbox.claimNext({ workerId }));
      assert.equal(effect.id, id);
      assert.deepEqual(effect.request, request);
      assert.isTrue(yield* outbox.succeed({ effectId: id, workerId }));
    }
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);

it.effect("prunes succeeded settlement cleanup claims and keeps running claims", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "settlement-prune-worker";
    const settledAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    const enqueueAndClaim = (id: string) =>
      Effect.gen(function* () {
        yield* outbox.enqueue([
          {
            id,
            commandId: CommandId.make(`command:${id}`),
            threadId: ThreadId.make("thread:settlement-prune"),
            request: { type: "thread.settle-cleanup", settledAtMs },
          },
        ]);
        assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, id);
        assert.isTrue(yield* outbox.setSettlementScriptClaim(id, workerId, true));
      });
    const succeededId = "effect:settlement-succeeded";
    const runningId = "effect:settlement-running";
    yield* enqueueAndClaim(succeededId);
    assert.isTrue(yield* outbox.succeed({ effectId: succeededId, workerId }));
    yield* enqueueAndClaim(runningId);

    assert.equal(yield* outbox.pruneSettled, 0);
    yield* TestClock.adjust(EffectOutbox.SETTLED_EFFECT_RETENTION);
    yield* TestClock.adjust("1 millis");
    assert.equal(yield* outbox.pruneSettled, 1);
    assert.isTrue(Option.isNone(yield* outbox.get(succeededId)));
    const running = Option.getOrThrow(yield* outbox.get(runningId));
    assert.equal(running.status, "running");
    assert.deepInclude(running.request, { scriptClaimed: true });
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);

it.effect("claims an answer past held starts and preserves their order when drain ends", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:drain");
    const enqueue = (id: string, request: EffectOutbox.OrchestrationEffectRequestV2) =>
      outbox.enqueue([{ id, commandId: CommandId.make(`command:${id}`), threadId, request }]);
    const workerId = "drain-worker";
    yield* enqueue("start-1", { type: "provider-turn.start", runId: RunId.make("run:held-1") });
    yield* enqueue("start-2", { type: "provider-turn.start", runId: RunId.make("run:held-2") });
    yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
    assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));

    yield* enqueue("answer", {
      type: "runtime-request.respond",
      requestId: RuntimeRequestId.make("request:drain"),
      providerSessionId: ProviderSessionId.make("session:drain"),
      decision: "accept",
    });
    assert.isTrue(Option.isSome(yield* outbox.nextClaimableAt()));
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "answer");
    assert.isTrue(yield* outbox.succeed({ effectId: "answer", workerId }));
    assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));

    yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "start-1");
    assert.isTrue(yield* outbox.succeed({ effectId: "start-1", workerId }));
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "start-2");
  }).pipe(
    Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect("claims the checkpoint finalizer once ahead of a waiting continuation", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:checkpoint");
    const runId = RunId.make("run:checkpoint");
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${runId}, ${threadId}, 1, 'codex', 'codex', 'completed', '2026-01-01',
        '{"checkpoint":{"state":"pending"}}')
    `;
    yield* outbox.enqueue([
      {
        id: "continue",
        commandId: CommandId.make("command:continue"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
      {
        id: `effect:run.finalize:${runId}`,
        commandId: CommandId.make("command:finalize"),
        threadId,
        request: { type: "run.finalize", runId, scopeId: CheckpointScopeId.make("scope") },
      },
    ]);
    const finalizer = Option.getOrThrow(yield* outbox.claimNext({ workerId: "first" }));
    assert.equal(finalizer.request.type, "run.finalize");
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "other" })));
    yield* outbox.succeed({ effectId: finalizer.id, workerId: "first" });
    const recheck = Option.getOrThrow(yield* outbox.claimNext({ workerId: "other" }));
    assert.deepEqual(recheck.request, { type: "run.finalize.recheck", runId });
    yield* outbox.succeed({ effectId: recheck.id, workerId: "other" });
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "other" })));
    yield* sql`UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.checkpoint.state', 'unavailable')
      WHERE run_id = ${runId}`;
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId: "other" })).id, "continue");
  }).pipe(
    Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

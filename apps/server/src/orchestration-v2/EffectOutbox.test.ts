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

it.effect(
  "admits delegated starts first in, first out per instance while other work keeps flowing",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "admission-worker";
      const seat = (name: string, instance: string, limit: number | null, status = "starting") =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:${name}`);
          const runId = RunId.make(`run:${name}`);
          const payload = limit === null ? "{}" : `{"delegatedAdmissionLimit":${limit}}`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
            VALUES (${runId}, ${threadId}, 1, ${instance}, ${instance}, ${status}, '2026-01-01', ${payload})
          `;
          return { threadId, runId };
        });
      const queue = (name: string, target: { threadId: ThreadId; runId: RunId }) =>
        outbox.enqueue([
          {
            id: name,
            commandId: CommandId.make(`command:${name}`),
            threadId: target.threadId,
            request: { type: "provider-turn.start", runId: target.runId },
          },
        ]);
      const claim = Effect.map(
        outbox.claimNext({ workerId }),
        Option.map(({ id }) => id),
      );
      const settleRun = (runId: RunId, status: string) =>
        sql`UPDATE orchestration_v2_projection_runs SET status = ${status} WHERE run_id = ${runId}`;

      // A thread a person took over keeps running interactively without using a delegated slot.
      yield* seat("interactive", "pooled", null, "running");
      const seats = yield* Effect.forEach(["s1", "s2", "s3", "s4", "s5"], (name) =>
        seat(name, "pooled", 2),
      );
      const other = yield* seat("other-instance", "process", 2);
      for (const [index, target] of seats.entries()) yield* queue(`start-s${index + 1}`, target);
      yield* queue("start-other", other);
      yield* outbox.enqueue([
        {
          id: "answer",
          commandId: CommandId.make("command:answer"),
          threadId: ThreadId.make("thread:parent"),
          request: {
            type: "runtime-request.respond",
            requestId: RuntimeRequestId.make("request:parent"),
            providerSessionId: ProviderSessionId.make("session:parent"),
            decision: "accept",
          },
        },
      ]);

      const claimed = [yield* claim, yield* claim, yield* claim, yield* claim];
      assert.deepEqual(claimed.map(Option.getOrThrow).toSorted(), [
        "answer",
        "start-other",
        "start-s1",
        "start-s2",
      ]);
      assert.isTrue(Option.isNone(yield* claim));
      // Waiting starts hold no worker slot and schedule no retry.
      assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));

      // Settling the start effect alone frees nothing: the slot is the in-flight turn.
      assert.isTrue(yield* outbox.succeed({ effectId: "start-s1", workerId }));
      yield* settleRun(seats[0]!.runId, "running");
      assert.isTrue(Option.isNone(yield* claim));

      yield* settleRun(seats[0]!.runId, "completed");
      assert.deepEqual(yield* claim, Option.some("start-s3"));
      assert.isTrue(Option.isNone(yield* claim));

      // A paused turn releases its slot too, and the oldest waiting start takes it.
      yield* settleRun(seats[1]!.runId, "waiting");
      assert.deepEqual(yield* claim, Option.some("start-s4"));
      assert.isTrue(Option.isNone(yield* claim));

      // Queued starts outlive the process; ungated starts are retired as before.
      const ungated = yield* seat("ungated", "pooled", null);
      yield* queue("start-ungated", ungated);
      yield* outbox.reconcileAfterProcessLoss.pipe(Effect.provideService(AdoptedWork, new Map()));
      assert.equal(Option.getOrThrow(yield* outbox.get("start-s5")).status, "pending");
      assert.equal(Option.getOrThrow(yield* outbox.get("start-ungated")).status, "cancelled");
      yield* settleRun(seats[3]!.runId, "failed");
      assert.deepEqual(yield* claim, Option.some("start-s5"));
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

it.effect("admits past a waiting start its own thread blocks and admits none while draining", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "admission-head-worker";
    const seat = (name: string) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:${name}`);
        const runId = RunId.make(`run:${name}`);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
          VALUES (${runId}, ${threadId}, 1, 'pooled', 'pooled', 'starting', '2026-01-01',
            '{"delegatedAdmissionLimit":1}')
        `;
        return { threadId, runId };
      });
    const blocked = yield* seat("blocked");
    const ready = yield* seat("ready");
    // An earlier effect still running on the first seat's thread holds its start back.
    yield* outbox.enqueue([
      {
        id: "blocker",
        commandId: CommandId.make("command:blocker"),
        threadId: blocked.threadId,
        request: {
          type: "runtime-request.respond",
          requestId: RuntimeRequestId.make("request:blocker"),
          providerSessionId: ProviderSessionId.make("session:blocker"),
          decision: "accept",
        },
      },
    ]);
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "blocker");
    for (const [id, target] of [
      ["start-blocked", blocked],
      ["start-ready", ready],
    ] as const) {
      yield* outbox.enqueue([
        {
          id,
          commandId: CommandId.make(`command:${id}`),
          threadId: target.threadId,
          request: { type: "provider-turn.start", runId: target.runId },
        },
      ]);
    }
    // By capacity alone the older start is next and the younger one queues behind it.
    assert.isFalse(yield* outbox.awaitsDelegatedAdmission(blocked.runId));
    assert.isTrue(yield* outbox.awaitsDelegatedAdmission(ready.runId));

    yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
    assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
    yield* sql`UPDATE server_drain_state SET draining = 0 WHERE id = 1`;

    // The blocked head does not stall the instance: the next ready start takes the free slot.
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "start-ready");
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId })));
  }).pipe(
    Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect(
  "counts a delegated run still preparing its checkout as queued behind a full instance",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const run = (name: string, status: string) =>
        sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
        VALUES (${`run:${name}`}, ${`thread:${name}`}, 1, 'pooled', 'pooled', ${status}, '2026-01-01',
          '{"delegatedAdmissionLimit":2}')
      `;
      yield* run("preparing", "preparing");
      yield* run("first", "running");
      assert.isFalse(yield* outbox.awaitsDelegatedAdmission(RunId.make("run:preparing")));
      yield* run("second", "running");
      assert.isTrue(yield* outbox.awaitsDelegatedAdmission(RunId.make("run:preparing")));
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

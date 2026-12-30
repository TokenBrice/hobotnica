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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

it.effect("cancels every process-bound effect a previous server process left behind", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:process-loss");
    const providerSessionId = ProviderSessionId.make("session:process-loss");
    const workerId = "before-restart";
    const respond = {
      type: "runtime-request.respond",
      requestId: RuntimeRequestId.make("request:written"),
      providerSessionId,
    } as const;
    const enqueue = (id: string, data: EffectOutbox.OrchestrationEffectRequestV2) =>
      outbox.enqueue([{ id, commandId: CommandId.make(`command:${id}`), threadId, request: data }]);
    yield* enqueue("leased-response", respond);
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, "leased-response");
    yield* enqueue("pending-stop", {
      type: "provider-turn.interrupt",
      providerSessionId,
      providerThreadId: ProviderThreadId.make("provider-thread:stop"),
      providerTurnId: ProviderTurnId.make("provider-turn:stop"),
    });
    yield* enqueue("started", { type: "provider-turn.start", runId: RunId.make("run:started") });

    assert.deepEqual(yield* outbox.reconcileAfterProcessLoss(), { cancelled: 3, requeued: 0 });
    for (const id of ["leased-response", "pending-stop", "started"]) {
      assert.equal(Option.getOrThrow(yield* outbox.get(id)).status, "cancelled", id);
    }
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "after-restart" })));
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqliteTestkit.layerMemory)))),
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
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqliteTestkit.layerMemory)))),
);

it.effect("serializes settlement script claims across settled co-users by enqueue order", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadA = ThreadId.make("thread:co-a");
    const threadB = ThreadId.make("thread:co-b");
    const threadC = ThreadId.make("thread:co-c");
    const settledAtA = DateTime.toEpochMillis(yield* DateTime.now);
    const settledAtB = settledAtA - 60_000; // Backdated auto-settlement timestamp.

    yield* outbox.enqueue([
      {
        id: "effect:co-a",
        commandId: CommandId.make("command:co-a"),
        threadId: threadA,
        request: { type: "thread.settle-cleanup", settledAtMs: settledAtA },
      },
    ]);
    yield* TestClock.adjust("1 second");
    yield* outbox.enqueue([
      {
        id: "effect:co-b",
        commandId: CommandId.make("command:co-b"),
        threadId: threadB,
        request: { type: "thread.settle-cleanup", settledAtMs: settledAtB },
      },
    ]);

    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId: "w1" })).id, "effect:co-a");
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId: "w2" })).id, "effect:co-b");

    // Earlier-enqueued effect yields while the later co-user cleanup is running.
    assert.isFalse(
      yield* outbox.setSettlementScriptClaim("effect:co-a", "w1", true, [
        { threadId: threadB, settledAtMs: settledAtB },
      ]),
    );
    // Later-enqueued effect wins even though its settledAtMs is backdated earlier.
    assert.isTrue(
      yield* outbox.setSettlementScriptClaim("effect:co-b", "w2", true, [
        { threadId: threadA, settledAtMs: settledAtA },
      ]),
    );
    assert.isTrue(yield* outbox.succeed({ effectId: "effect:co-b", workerId: "w2" }));

    // Earlier-enqueued effect still yields after the later winner succeeded with scriptClaimed=true.
    assert.isFalse(
      yield* outbox.setSettlementScriptClaim("effect:co-a", "w1", true, [
        { threadId: threadB, settledAtMs: settledAtB },
      ]),
    );
    assert.isTrue(yield* outbox.succeed({ effectId: "effect:co-a", workerId: "w1" }));

    // A later settlement on a third co-user is NOT blocked by earlier succeeded settlements.
    yield* TestClock.adjust("1 minute");
    const settledAtC = DateTime.toEpochMillis(yield* DateTime.now);
    yield* outbox.enqueue([
      {
        id: "effect:co-c",
        commandId: CommandId.make("command:co-c"),
        threadId: threadC,
        request: { type: "thread.settle-cleanup", settledAtMs: settledAtC },
      },
    ]);
    assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId: "w3" })).id, "effect:co-c");
    assert.isTrue(
      yield* outbox.setSettlementScriptClaim("effect:co-c", "w3", true, [
        { threadId: threadA, settledAtMs: settledAtA },
        { threadId: threadB, settledAtMs: settledAtB },
      ]),
    );
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(SqliteTestkit.layerMemory)))),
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
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
);

it.effect("never holds a thread's work behind a turn checkpoint recorded before the upgrade", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:legacy-checkpoint");
    const runId = RunId.make("run:legacy-checkpoint");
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
    const continuation = Option.getOrThrow(yield* outbox.claimNext({ workerId: "first" }));
    assert.equal(continuation.id, "continue");
    yield* outbox.succeed({ effectId: continuation.id, workerId: "first" });
    const finalizer = Option.getOrThrow(yield* outbox.claimNext({ workerId: "first" }));
    assert.equal(finalizer.request.type, "run.finalize");
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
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
      yield* outbox.reconcileAfterProcessLoss();
      assert.equal(Option.getOrThrow(yield* outbox.get("start-s5")).status, "pending");
      assert.equal(Option.getOrThrow(yield* outbox.get("start-ungated")).status, "cancelled");
      yield* settleRun(seats[3]!.runId, "failed");
      assert.deepEqual(yield* claim, Option.some("start-s5"));
    }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
);

it.effect("admits another parent's delegated start ahead of a large wave's queued seats", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "fair-admission-worker";
    const seat = (name: string, parentThreadId: string) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:${name}`);
        const runId = RunId.make(`run:${name}`);
        const lineage = JSON.stringify({ lineage: { parentThreadId } });
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, created_at, updated_at, payload_json)
          VALUES (${threadId}, 'project', ${name}, '2026-01-01', '2026-01-01', ${lineage})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
          VALUES (${runId}, ${threadId}, 1, 'codex', 'pooled', 'starting', '2026-01-01',
            '{"delegatedAdmissionLimit":2}')
        `;
        yield* outbox.enqueue([
          {
            id: `start-${name}`,
            commandId: CommandId.make(`command:${name}`),
            threadId,
            request: { type: "provider-turn.start", runId },
          },
        ]);
        return runId;
      });
    const claim = Effect.map(
      outbox.claimNext({ workerId }),
      Option.map(({ id }) => id),
    );

    const wave = yield* Effect.forEach(["a1", "a2", "a3", "a4"], (name) =>
      seat(name, "thread:parent-a"),
    );
    yield* seat("b1", "thread:parent-b");
    assert.isTrue(yield* outbox.awaitsDelegatedAdmission(wave[1]!));

    assert.deepEqual(yield* claim, Option.some("start-a1"));
    // Parent A already holds a slot, so parent B's only task goes next.
    assert.isTrue(yield* outbox.awaitsDelegatedAdmission(wave[1]!));
    assert.deepEqual(yield* claim, Option.some("start-b1"));
    assert.isTrue(Option.isNone(yield* claim));

    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${wave[0]!}`;
    assert.isFalse(yield* outbox.awaitsDelegatedAdmission(wave[1]!));
    assert.deepEqual(yield* claim, Option.some("start-a2"));
    assert.isTrue(Option.isNone(yield* claim));
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
);

it.effect("keeps unrelated effects claimable when a delegated thread row is malformed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "malformed-thread-worker";
    const delegatedThread = ThreadId.make("thread:malformed");
    const delegatedRun = RunId.make("run:malformed");
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, created_at, updated_at, payload_json)
      VALUES (${delegatedThread}, 'project', 'malformed', '2026-01-01', '2026-01-01', '{not json')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${delegatedRun}, ${delegatedThread}, 1, 'codex', 'pooled', 'starting', '2026-01-01',
        '{"delegatedAdmissionLimit":1}')
    `;
    yield* outbox.enqueue([
      {
        id: "start-malformed",
        commandId: CommandId.make("command:start-malformed"),
        threadId: delegatedThread,
        request: { type: "provider-turn.start", runId: delegatedRun },
      },
      {
        id: "unrelated",
        commandId: CommandId.make("command:unrelated"),
        threadId: ThreadId.make("thread:unrelated"),
        request: {
          type: "runtime-request.respond",
          requestId: RuntimeRequestId.make("request:unrelated"),
          providerSessionId: ProviderSessionId.make("session:unrelated"),
          decision: "accept",
        },
      },
    ]);

    // The malformed row falls back to its own thread as the parent and is still admitted.
    assert.isFalse(yield* outbox.awaitsDelegatedAdmission(delegatedRun));
    const claimed = new Set<string>();
    for (let index = 0; index < 2; index++) {
      claimed.add(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id);
    }
    assert.deepEqual([...claimed].toSorted(), ["start-malformed", "unrelated"]);
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
);

it.effect("counts in-flight delegated runs through the recovery index on every claim", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    yield* outbox.claimNext({ workerId: "plan-worker" }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    const claims = statements.filter(([query]) => query.includes("delegated_parent_in_flight"));
    assert.isNotEmpty(claims);
    for (const [query, params] of claims) {
      const plan = (yield* sql.unsafe<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      )).map((row) => row.detail);
      assert.isTrue(
        plan.some((detail) => /^SEARCH run .*projection_runs_recovery_idx/.test(detail)),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((detail) => /^SCAN run\b/.test(detail)),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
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
  }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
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
    }).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory)))),
);

it.effect("lists threads awaiting delegated admission and notifies admission watchers", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const workerId = "admission-watch-worker";
    const awaitChange = yield* outbox.watchAdmissionChanges;
    const seat = (name: string) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:${name}`);
        const runId = RunId.make(`run:${name}`);
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
          VALUES (${runId}, ${threadId}, 1, 'codex', 'codex', 'starting', '2026-01-01',
            '{"delegatedAdmissionLimit":1}')
        `;
        yield* outbox.enqueue([
          {
            id: `start-${name}`,
            commandId: CommandId.make(`command:${name}`),
            threadId,
            request: { type: "provider-turn.start", runId },
          },
        ]);
        return { threadId, runId };
      });

    const first = yield* seat("first");
    assert.deepEqual([...(yield* outbox.listThreadsAwaitingDelegatedAdmission)], []);

    const second = yield* seat("second");
    assert.deepEqual([...(yield* outbox.listThreadsAwaitingDelegatedAdmission)], [second.threadId]);

    // Claiming a provider-turn.start triggers the coalescing admission watcher.
    assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId })));
    yield* awaitChange;
    assert.deepEqual([...(yield* outbox.listThreadsAwaitingDelegatedAdmission)], [second.threadId]);

    // Completing the active seat frees the slot; draining holds the waiting seat again.
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${first.runId}`;
    yield* outbox.notifyAvailable();
    yield* awaitChange;
    assert.deepEqual([...(yield* outbox.listThreadsAwaitingDelegatedAdmission)], []);

    yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
    yield* outbox.notifyAvailable();
    yield* awaitChange;
    assert.deepEqual([...(yield* outbox.listThreadsAwaitingDelegatedAdmission)], [second.threadId]);
  }).pipe(
    Effect.scoped,
    Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory))),
  ),
);

const isolatedOutbox = EffectOutbox.layer.pipe(Layer.provideMerge(SqliteTestkit.layerMemory));

const insertStart = Effect.fnUntraced(function* (
  name: string,
  runPayload: string,
  instance = "pooled",
) {
  const sql = yield* SqlClient.SqlClient;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const threadId = ThreadId.make(`thread:${name}`);
  const runId = RunId.make(`run:${name}`);
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
    VALUES (${runId}, ${threadId}, 1, ${instance}, ${instance}, 'starting', '2026-01-01', ${runPayload})
  `;
  yield* outbox.enqueue([
    {
      id: `start-${name}`,
      commandId: CommandId.make(`command:${name}`),
      threadId,
      request: { type: "provider-turn.start", runId },
    },
  ]);
  return { threadId, runId };
});

it.effect("quarantines held starts on unreadable threads until a restart that can read them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const delegated = yield* insertStart("delegated", '{"delegatedAdmissionLimit":1}');
    const quota = yield* insertStart(
      "quota",
      '{"usageLimitContinuationOfRunId":"run:limited"}',
      "limited",
    );
    const ordinary = yield* insertStart("ordinary", "{}", "limited");
    const quarantinedThreadIds = [delegated.threadId, quota.threadId, ordinary.threadId];
    const read = (name: string) => Effect.map(outbox.get(`start-${name}`), Option.getOrThrow);
    // Quarantined with its thread, but not a provider start.
    yield* outbox.enqueue([
      {
        id: "stop-ordinary",
        commandId: CommandId.make("command:stop-ordinary"),
        threadId: ordinary.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: ProviderSessionId.make("session:ordinary"),
          providerThreadId: ProviderThreadId.make("provider-thread:ordinary"),
          providerTurnId: ProviderTurnId.make("provider-turn:ordinary"),
        },
      },
    ]);

    assert.deepEqual(yield* outbox.quarantinedStartIds, []);
    assert.deepEqual(yield* outbox.reconcileAfterProcessLoss({ quarantinedThreadIds }), {
      cancelled: 0,
      requeued: 0,
    });
    assert.deepEqual((yield* outbox.quarantinedStartIds).toSorted(), [
      "start-delegated",
      "start-ordinary",
      "start-quota",
    ]);
    assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "quarantine-worker" })));

    // The quarantined seat runs nothing, so it does not fill its provider's only slot.
    const healthy = yield* insertStart("healthy", '{"delegatedAdmissionLimit":1}');
    assert.isFalse(yield* outbox.awaitsDelegatedAdmission(healthy.runId));
    assert.deepEqual([...(yield* outbox.listThreadsAwaitingDelegatedAdmission)], []);
    assert.equal(
      Option.getOrThrow(yield* outbox.claimNext({ workerId: "quarantine-worker" })).id,
      "start-healthy",
    );
    assert.isTrue(
      yield* outbox.succeed({ effectId: "start-healthy", workerId: "quarantine-worker" }),
    );
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'
      WHERE run_id = ${healthy.runId}`;
    for (const name of ["delegated", "quota", "ordinary"])
      assert.deepInclude(yield* read(name), { status: "pending", attemptCount: 0 }, name);

    // The next restart reads the threads again: held starts survive, the ordinary one retires.
    assert.equal((yield* outbox.reconcileAfterProcessLoss()).cancelled, 2);
    assert.deepEqual(yield* outbox.quarantinedStartIds, []);
    assert.equal((yield* read("ordinary")).status, "cancelled");
    for (const name of ["delegated", "quota"])
      assert.deepInclude(yield* read(name), { status: "pending", attemptCount: 0 }, name);
    const claimed = [
      Option.getOrThrow(yield* outbox.claimNext({ workerId: "after-repair" })).id,
      Option.getOrThrow(yield* outbox.claimNext({ workerId: "after-repair" })).id,
    ];
    assert.deepEqual(claimed.toSorted(), ["start-delegated", "start-quota"]);
  }).pipe(Effect.provide(isolatedOutbox)),
);

it.effect("claims past an unreadable effect payload while the fleet drains", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* insertStart("unreadable", "{}");
    yield* sql`UPDATE orchestration_v2_effect_outbox SET payload_json = '{not json'`;
    yield* sql`UPDATE server_drain_state SET draining = 1 WHERE id = 1`;
    const threadId = ThreadId.make("thread:answer");
    yield* outbox.enqueue([
      {
        id: "answer",
        commandId: CommandId.make("command:answer"),
        threadId,
        request: {
          type: "runtime-request.respond",
          requestId: RuntimeRequestId.make("request:answer"),
          providerSessionId: ProviderSessionId.make("session:answer"),
          decision: "accept",
        },
      },
    ]);
    assert.isTrue(Option.isSome(yield* outbox.nextClaimableAt()));
    assert.equal(
      Option.getOrThrow(yield* outbox.claimNext({ workerId: "drain-worker" })).id,
      "answer",
    );
    assert.isFalse(
      yield* outbox.hasUnclaimedProviderStart(
        ThreadId.make("thread:unreadable"),
        RunId.make("run:unreadable"),
      ),
    );
  }).pipe(Effect.provide(isolatedOutbox)),
);

it.effect("keeps a settlement waiter registered when another one is interrupted", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* insertStart("awaited", "{}");
    const workerId = "settle-worker";
    assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId })));
    const wait = outbox
      .awaitSettled("start-awaited")
      .pipe(Effect.forkChild({ startImmediately: true }));
    const interrupted = yield* wait;
    const kept = yield* wait;
    yield* Fiber.interrupt(interrupted);
    assert.isUndefined(kept.pollUnsafe());
    assert.isTrue(yield* outbox.succeed({ effectId: "start-awaited", workerId }));
    yield* Fiber.join(kept);
    // Settled and unknown effects have nothing to wait for.
    yield* outbox.awaitSettled("start-awaited");
    yield* outbox.awaitSettled("never-enqueued");
  }).pipe(Effect.provide(isolatedOutbox)),
);

it.effect("seeks a candidate thread's unsettled effects instead of its whole history", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    yield* outbox.claimNext({ workerId: "plan-worker" }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    const claims = statements.filter(([query]) => query.includes("AS active"));
    assert.isNotEmpty(claims);
    for (const [query, params] of claims) {
      const plan = (yield* sql.unsafe<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      )).map((row) => row.detail);
      assert.isTrue(
        plan.some((detail) => /^SEARCH active .*thread_id=\? AND status=\?/.test(detail)),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(isolatedOutbox)),
);

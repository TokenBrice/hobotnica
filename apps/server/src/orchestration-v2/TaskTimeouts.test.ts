import { assert, it } from "@effect/vitest";
import { NodeId, RunAttemptId, RunId, ThreadId } from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as TaskTimeouts from "./TaskTimeouts.ts";

it.effect.each(["read failure", "claim failure", "early wake"] as const)(
  "rearms a delegated deadline without a change signal after %s",
  (scenario) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const task = {
        task_id: NodeId.make("task"),
        parent_thread_id: ThreadId.make("parent"),
        child_thread_id: ThreadId.make("child"),
        child_run_id: RunId.make("run"),
        attempt_id: RunAttemptId.make("attempt"),
        timeout_at: 100,
      };
      const error = new SqlError.SqlError({
        reason: new SqlError.LockTimeoutError({ cause: null }),
      });
      let reads = 0;
      let claims = 0;
      let finished = 0;
      yield* TaskTimeouts.runTimers(
        {
          ...TaskTimeouts.make(sql),
          deadlines: Effect.suspend(() => {
            reads++;
            if (scenario === "read failure" && reads === 1) return Effect.fail(error);
            return Effect.succeed([{ ...task, timeout_at: reads === 1 ? 100 : 2000 }]);
          }),
          claim: () =>
            Effect.suspend(() => {
              claims++;
              if (claims === 1 && scenario === "claim failure") return Effect.fail(error);
              return Effect.succeed(claims > 1 || scenario === "read failure");
            }),
        },
        Effect.never,
        () =>
          Effect.sync(() => {
            finished++;
          }),
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust("1999 millis");
      assert.equal(finished, 0);
      yield* TestClock.adjust("1 millis");
      assert.equal(finished, 1);
      assert.equal(reads, 2);
    }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("only synchronous requests block a delegated execution deadline", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const child = ThreadId.make("child");
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id,project_id,title,created_at,updated_at,payload_json)
      VALUES (${child},'project','Child','','','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id,thread_id,parent_node_id,provider,child_thread_id,origin,status,updated_at,payload_json)
      VALUES ('task','parent','node','codex',${child},'app_owned','running','','{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_task_timeouts
      (task_id,parent_thread_id,child_thread_id,attempt_id,budget_ms,remaining_ms,timeout_at,updated_at)
      VALUES ('task','parent',${child},'attempt',100,100,100,'')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id,thread_id,node_id,kind,status,created_at,payload_json) VALUES
      ('async',${child},'node','user_input','pending','','{"responseCapability":{"type":"message"}}'),
      ('input',${child},'node','user_input','pending','','{"responseCapability":{"type":"live"}}'),
      ('approval',${child},'node','approval','pending','','{}')`;
    const timers = TaskTimeouts.make(sql);
    const event = {
      type: "runtime-request.updated",
      threadId: child,
      payload: { kind: "user_input" },
    } as Parameters<typeof timers.apply>[0];
    const now = yield* DateTime.now;
    yield* timers.apply(event, now);
    assert.deepEqual(
      yield* sql`SELECT blocker_id FROM orchestration_v2_projection_task_timeout_blockers ORDER BY blocker_id`,
      [{ blocker_id: "approval" }, { blocker_id: "input" }],
    );
    yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id <> 'async'`;
    yield* timers.apply(event, now);
    assert.deepEqual(yield* sql`SELECT timeout_at FROM orchestration_v2_projection_task_timeouts`, [
      { timeout_at: 100 },
    ]);
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

it.effect("a slow claim finish does not hold up another task's deadline", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const task = (name: string, timeoutAt: number) => ({
      task_id: NodeId.make(name),
      parent_thread_id: ThreadId.make("parent"),
      child_thread_id: ThreadId.make(`child:${name}`),
      child_run_id: RunId.make(`run:${name}`),
      attempt_id: RunAttemptId.make(`attempt:${name}`),
      timeout_at: timeoutAt,
    });
    let armed = [task("slow", 100)];
    const changes = yield* Queue.unbounded<void>();
    const release = yield* Deferred.make<void>();
    const finished: Array<string> = [];
    yield* TaskTimeouts.runTimers(
      {
        ...TaskTimeouts.make(sql),
        deadlines: Effect.sync(() => armed),
        claim: ({ task_id }) =>
          Effect.sync(() => {
            armed = armed.filter((row) => row.task_id !== task_id);
            return true;
          }),
      },
      Queue.take(changes),
      ({ task_id }) =>
        (task_id === "slow" ? Deferred.await(release) : Effect.void).pipe(
          Effect.andThen(Effect.sync(() => finished.push(task_id))),
          Effect.asVoid,
        ),
    ).pipe(Effect.forkScoped);
    yield* TestClock.adjust("100 millis");
    // The claim cleared the first deadline, so this reconcile removes its timer.
    armed = [task("prompt", 200)];
    yield* Queue.offer(changes, undefined);
    yield* TestClock.adjust("100 millis");
    assert.deepEqual(finished, ["prompt"]);
    yield* Deferred.succeed(release, undefined);
    yield* TestClock.adjust("1 millis");
    assert.deepEqual(finished, ["prompt", "slow"]);
  }).pipe(Effect.provide(SqliteTestkit.layerMemory)),
);

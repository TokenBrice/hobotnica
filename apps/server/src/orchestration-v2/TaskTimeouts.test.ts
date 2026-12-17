import { assert, it } from "@effect/vitest";
import { NodeId, RunAttemptId, RunId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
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

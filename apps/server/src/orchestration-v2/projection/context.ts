import * as TaskTimeouts from "../TaskTimeouts.ts";
import * as Queue from "effect/Queue";
import * as WakeGroups from "../WakeGroups.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The SQL client and stores every projection module reads from its context. */
export const acquireProjectionServices = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const wakeGroups = WakeGroups.make(sql);
  const timeoutChanges = yield* Queue.sliding<void>(1);
  const taskTimeouts = {
    ...TaskTimeouts.make(sql),
    changed: Queue.take(timeoutChanges),
    notify: Queue.offer(timeoutChanges, undefined).pipe(Effect.asVoid),
  };
  return { sql, wakeGroups, timeoutChanges, taskTimeouts };
});

export type ProjectionServices = Effect.Success<typeof acquireProjectionServices>;

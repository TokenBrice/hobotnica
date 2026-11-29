import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE server_drain_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      draining INTEGER NOT NULL DEFAULT 0,
      requested_at TEXT,
      deadline_at TEXT,
      staged_release TEXT,
      previous_release TEXT,
      reason TEXT
    )
  `;
  yield* sql`INSERT INTO server_drain_state (id) VALUES (1)`;
});

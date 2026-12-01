import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_verification_logs (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL REFERENCES orchestration_v2_projection_turn_items(turn_item_id) ON DELETE CASCADE,
      output TEXT NOT NULL,
      truncated INTEGER NOT NULL,
      PRIMARY KEY (thread_id, item_id)
    )
  `;
});

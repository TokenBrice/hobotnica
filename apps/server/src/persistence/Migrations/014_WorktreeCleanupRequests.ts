import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE worktree_cleanup_requests (
      caller_thread_id TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      delete_branch INTEGER NOT NULL,
      result_json TEXT,
      PRIMARY KEY (caller_thread_id, client_request_id)
    )
  `;
});

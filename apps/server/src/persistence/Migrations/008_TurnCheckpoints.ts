import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_turn_checkpoints (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      checkpoint_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      capture_session TEXT NOT NULL,
      shared_checkout_overlap INTEGER NOT NULL DEFAULT 0,
      provider_requested INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, run_id)
    )
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_checkpoint_operations (
      request_id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      phase TEXT NOT NULL,
      journal_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX orchestration_v2_checkpoint_operations_blocking_thread
      ON orchestration_v2_checkpoint_operations (thread_id)
      WHERE phase NOT IN ('completed', 'failed')
  `;
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN rolled_back_at TEXT`;
  yield* sql`
    UPDATE orchestration_v2_projection_runs
    SET rolled_back_at = completed_at,
      payload_json = CASE WHEN json_valid(payload_json)
        THEN json_set(payload_json, '$.rolledBackAt', completed_at)
        ELSE payload_json END
    WHERE status = 'rolled_back' AND completed_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_pending_checkpoint
      ON orchestration_v2_projection_runs (thread_id)
      WHERE (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.checkpoint.state') END) = 'pending'
  `;
});

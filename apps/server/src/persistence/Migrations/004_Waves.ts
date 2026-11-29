import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_waves (
      wave_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      parent_run_id TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL,
      parent_node_id TEXT NOT NULL,
      roster_id TEXT,
      roster_name TEXT,
      title TEXT,
      status TEXT NOT NULL,
      max_parallel INTEGER NOT NULL,
      wake_policy TEXT NOT NULL,
      total_members INTEGER NOT NULL,
      settled_members INTEGER NOT NULL,
      failed_members INTEGER NOT NULL,
      early_failure_notified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      settled_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_waves_thread_created_idx
      ON orchestration_v2_projection_waves (thread_id, created_at)
  `;
  yield* sql`
    CREATE UNIQUE INDEX orchestration_v2_waves_thread_request_idx
      ON orchestration_v2_projection_waves (thread_id, client_request_id)
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_wave_members (
      wave_id TEXT NOT NULL,
      seat_index INTEGER NOT NULL,
      seat_id TEXT NOT NULL,
      task_id TEXT,
      thread_id TEXT,
      parent_thread_id TEXT NOT NULL,
      label TEXT,
      resolved_brief TEXT,
      resolved_target_json TEXT NOT NULL,
      status TEXT NOT NULL,
      settled_at TEXT,
      PRIMARY KEY (wave_id, seat_index)
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_wave_members_task_idx
      ON orchestration_v2_projection_wave_members (task_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_wave_members_parent_idx
      ON orchestration_v2_projection_wave_members (parent_thread_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_wave_members_thread_idx
      ON orchestration_v2_projection_wave_members (thread_id)
  `;
});

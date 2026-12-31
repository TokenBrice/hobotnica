import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_thread_watches (
      watch_id TEXT PRIMARY KEY,
      watcher_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_run_id TEXT NOT NULL,
      wake_group TEXT,
      notify_on_blocked INTEGER NOT NULL DEFAULT 1,
      notified_blocker_ids_json TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL CHECK (state IN ('active', 'settled_delivered', 'cancelled')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_watches_target_state_idx
    ON orchestration_v2_thread_watches(target_thread_id, state)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_watches_watcher_state_idx
    ON orchestration_v2_thread_watches(watcher_thread_id, state)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_thread_watches_watcher_group_idx
    ON orchestration_v2_thread_watches(watcher_thread_id, wake_group)
    WHERE wake_group IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_threads_cos_scope_idx
    ON orchestration_v2_projection_threads(project_id, json_extract(payload_json, '$.chiefOfStaffScope'))
    WHERE deleted_at IS NULL AND json_valid(payload_json)
      AND json_extract(payload_json, '$.chiefOfStaffScope') IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_threads_launched_by_idx
    ON orchestration_v2_projection_threads(json_extract(payload_json, '$.launchedByThreadId'))
    WHERE deleted_at IS NULL AND json_valid(payload_json)
      AND json_extract(payload_json, '$.launchedByThreadId') IS NOT NULL
  `;
});

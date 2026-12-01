import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_wake_groups (
      parent_thread_id TEXT NOT NULL,
      parent_run_id TEXT NOT NULL,
      wake_group TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'settled_notice_owed', 'settled_delivered', 'disposed')),
      member_task_ids_json TEXT NOT NULL,
      settled_notice_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (parent_thread_id, parent_run_id, wake_group)
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_wake_groups_thread_state_idx
    ON orchestration_v2_projection_wake_groups(parent_thread_id, state)
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_task_timeouts (
      task_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL,
      child_run_id TEXT,
      attempt_id TEXT,
      budget_ms INTEGER NOT NULL,
      remaining_ms INTEGER NOT NULL,
      timeout_at INTEGER,
      claimed_attempt_id TEXT,
      claimed_at TEXT,
      mode_refused_attempt_id TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_task_timeouts_deadline_idx
    ON orchestration_v2_projection_task_timeouts(timeout_at) WHERE timeout_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_task_timeouts_claimed_idx
    ON orchestration_v2_projection_task_timeouts(claimed_attempt_id)
    WHERE claimed_attempt_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_task_timeouts_child_thread_idx
    ON orchestration_v2_projection_task_timeouts(child_thread_id)
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_projection_task_timeout_blockers (
      timed_task_id TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      blocker_kind TEXT NOT NULL CHECK (blocker_kind IN (
        'approval', 'user_input', 'secret_request', 'paused_task', 'auth_refresh'
      )),
      blocker_id TEXT NOT NULL,
      PRIMARY KEY (timed_task_id, source_thread_id, blocker_kind, blocker_id)
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_task_timeout_blockers_source_idx
    ON orchestration_v2_projection_task_timeout_blockers(source_thread_id, blocker_kind, blocker_id)
  `;
});

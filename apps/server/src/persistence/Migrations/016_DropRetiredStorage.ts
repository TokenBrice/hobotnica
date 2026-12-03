import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP TABLE IF EXISTS issue_tracker_accounts`;
  yield* sql`DROP TABLE IF EXISTS issue_tracker_bindings`;
  yield* sql`DROP TABLE IF EXISTS layout_command_approvals`;
  yield* sql`DROP TABLE IF EXISTS provider_session_runtime`;
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_turn_checkpoints`;
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_checkpoint_operations`;
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_verification_logs`;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_checkpoint_scopes_parent_idx`;

  yield* sql`ALTER TABLE orchestration_v2_projection_threads DROP COLUMN default_provider`;
  yield* sql`ALTER TABLE orchestration_v2_projection_threads DROP COLUMN runtime_mode`;
  yield* sql`ALTER TABLE orchestration_v2_projection_threads DROP COLUMN interaction_mode`;
  yield* sql`ALTER TABLE orchestration_v2_projection_threads DROP COLUMN active_provider_thread_id`;
  yield* sql`ALTER TABLE orchestration_v2_projection_runtime_requests DROP COLUMN resolved_at`;
  yield* sql`ALTER TABLE orchestration_v2_projection_checkpoint_scopes DROP COLUMN advances_app_run_count`;
  yield* sql`ALTER TABLE orchestration_v2_projection_checkpoint_scopes DROP COLUMN parent_scope_id`;
  yield* sql`ALTER TABLE orchestration_v2_projection_context_handoffs DROP COLUMN to_provider_thread_id`;
  yield* sql`ALTER TABLE orchestration_v2_projection_context_transfers DROP COLUMN source_provider`;
  yield* sql`ALTER TABLE orchestration_v2_projection_context_transfers DROP COLUMN target_provider`;
  yield* sql`ALTER TABLE orchestration_v2_projection_context_transfers DROP COLUMN source_provider_instance_id`;
  yield* sql`ALTER TABLE orchestration_v2_projection_context_transfers DROP COLUMN target_provider_instance_id`;
  yield* sql`ALTER TABLE orchestration_v2_projection_nodes DROP COLUMN checkpoint_scope_id`;
});

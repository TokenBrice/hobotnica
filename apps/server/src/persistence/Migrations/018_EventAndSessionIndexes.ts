import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Thread reads use idx_orchestration_events_agent_stream_sequence, and pruning finds each
  // stream's newest event through the unique stream_version index.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_stream_sequence`;
  // Ancestor walks use node_id. Provider turn reads use the (thread_id, type) index prefix.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_nodes_parent_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_nodes_provider_turn_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_provider_turn_idx`;
  yield* sql`DROP INDEX IF EXISTS idx_orch_command_receipts_sequence`;

  // Lookups always name a command, and streamed provider events have none.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_command_id`;
  yield* sql`
    CREATE INDEX idx_orch_events_command_id
      ON orchestration_events(command_id)
      WHERE command_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_running_native_idx
      ON orchestration_v2_projection_subagents(thread_id)
      WHERE origin = 'provider_native' AND status = 'running'
  `;
  // listLinkedIssueThreads repeats this predicate and reads the index in its own order.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_issues_idx
      ON orchestration_v2_projection_threads(updated_at DESC, thread_id ASC)
      WHERE deleted_at IS NULL
        AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.issues[0]') END) IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_restart_continuation_idx
      ON orchestration_v2_projection_runs(
        thread_id, json_extract(payload_json, '$.restartContinuationOfRunId'), ordinal
      )
      WHERE json_valid(payload_json)
        AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_running_idx
      ON orchestration_v2_projection_provider_turns(thread_id, provider_thread_id, ordinal)
      WHERE status = 'running'
  `;
});

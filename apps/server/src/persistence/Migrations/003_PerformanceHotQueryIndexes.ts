import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS idx_orchestration_events_streaming_snapshots`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_events_streaming_sweep_idx
      ON orchestration_events(sequence, stream_id, event_type,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.id') END)
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND event_type IN ('message.updated', 'turn-item.updated')
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.streaming') END = 1
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_events_snapshot_revisions_idx
      ON orchestration_events(stream_id, event_type,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.id') END, sequence)
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND event_type IN ('message.updated', 'turn-item.updated')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_events_prompt_references_idx
      ON orchestration_events(stream_id, sequence,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.promptSequence') END)
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND event_type IN ('subagent.updated', 'turn-item.updated')
        AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.promptSequence') END = 'integer'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pr_poll_idx
      ON orchestration_v2_projection_threads(deleted_at, updated_at, thread_id)
      WHERE deleted_at IS NULL
        AND CASE WHEN json_valid(payload_json) THEN json_array_length(payload_json, '$.pullRequests') END > 0
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_settled_history_idx
      ON orchestration_v2_projection_threads(
        (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END) DESC,
        thread_id ASC, project_id)
      WHERE deleted_at IS NULL
        AND archived_at IS NULL
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END IS NOT 'subagent'
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END IS NOT 1
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END IS NOT 1
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom') END IS NULL
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END = 'settled'
        AND typeof(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END) = 'text'
  `;
});

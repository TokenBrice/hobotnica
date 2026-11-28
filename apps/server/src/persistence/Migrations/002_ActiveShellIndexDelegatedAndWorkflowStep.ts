import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Adds workflowStep and delegatedFrom type to the active shell partial index so
 * `ProjectionStore.listActiveShellIndex` reads all trim metadata from the index
 * without touching `payload_json`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
      ON orchestration_v2_projection_threads(
        updated_at,
        thread_id,
        project_id,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
        CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END,
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
        CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.delegatedFrom') END
      )
      WHERE deleted_at IS NULL AND archived_at IS NULL
  `;
});

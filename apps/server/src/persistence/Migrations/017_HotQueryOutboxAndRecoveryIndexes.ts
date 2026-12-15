import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_effect_outbox_claim_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_claim_idx
      ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id)
  `;
  // With planner statistics cleared at startup, status must lead to beat the claim index.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_prune_settled_idx
      ON orchestration_v2_effect_outbox(status, completed_at)
      WHERE status IN ('succeeded', 'cancelled')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_wake_idx
      ON orchestration_v2_projection_threads(
        CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END
      )
      WHERE deleted_at IS NULL
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_subagent_result_idx
      ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id)
      WHERE type = 'subagent_result'
  `;
});

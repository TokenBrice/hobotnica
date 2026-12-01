import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN delegated_metadata TEXT
    GENERATED ALWAYS AS (
      CASE WHEN json_valid(payload_json) THEN
        CASE type
          WHEN 'user_message' THEN json_object(
            'eligible', 1,
            'messageId', json_extract(payload_json, '$.messageId'),
            'inputIntent', json_extract(payload_json, '$.inputIntent'),
            'createdBy', json_extract(payload_json, '$.createdBy'),
            'scheduled', json_type(payload_json, '$.scheduledTaskId') IS 'text',
            'bytes', octet_length(payload_json)
          )
          WHEN 'assistant_message' THEN json_object(
            'eligible', json_extract(payload_json, '$.streaming') = 0
              AND json_extract(payload_json, '$.phase') IS NOT 'partial_answer',
            'messageId', json_extract(payload_json, '$.messageId'),
            'bytes', octet_length(payload_json)
          )
          WHEN 'proposed_plan' THEN json_object(
            'eligible', json_extract(payload_json, '$.streaming') = 0,
            'bytes', octet_length(payload_json)
          )
          WHEN 'file_change' THEN '{"eligible":1,"bytes":512}'
        END
      END
    ) VIRTUAL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_delegated_history_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, run_id, type, status, ordinal, turn_item_id, delegated_metadata
    )
    WHERE type IN ('user_message', 'assistant_message', 'proposed_plan', 'file_change')
  `;
});

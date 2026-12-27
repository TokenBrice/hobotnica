import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_run_attempts_live_idx
    ON orchestration_v2_projection_run_attempts(thread_id, root_node_id)
    WHERE status IN ('pending','starting','running','waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_live_idx
    ON orchestration_v2_projection_provider_turns(thread_id, node_id)
    WHERE status IN ('starting','running','waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_node_idx
    ON orchestration_v2_projection_provider_turns(node_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_nodes_root_idx
    ON orchestration_v2_projection_nodes(node_id, root_node_id)
  `;

  // Turn starts need the full ordered history. Sort in the index instead of buffering payloads.
  yield* sql`DROP INDEX orchestration_v2_projection_run_attempts_thread_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_run_attempts_thread_idx
    ON orchestration_v2_projection_run_attempts(thread_id, run_id, attempt_ordinal, root_node_id)
  `;
  yield* sql`DROP INDEX orchestration_v2_projection_provider_turns_thread_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_thread_idx
    ON orchestration_v2_projection_provider_turns(thread_id, provider_thread_id, ordinal)
  `;

  // Keep the ordinal prefixes instead of maintaining duplicate trees on each insert.
  // Payload expressions would read every tool output during upgrade and on streamed updates.
  yield* sql`DROP INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, ordinal, turn_item_id, run_id, type, status, node_id, parent_item_id, inline_work_output
    )
  `;
  yield* sql`DROP INDEX orchestration_v2_projection_turn_items_run_ordinal_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_run_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      run_id, ordinal, turn_item_id
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_fold_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id, turn_item_id)
    WHERE status = 'completed' AND inline_work_output = 1
  `;
});

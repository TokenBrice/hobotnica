import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Turn checkpoints and rewind were removed. Settle every operation and capture this build can no
 * longer finish, so nothing waits on them, and re-offer the queues they held back.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
  const terminalRun = sql`('completed', 'failed', 'interrupted', 'cancelled')`;
  const pendingCapture = sql`(CASE WHEN json_valid(run.payload_json) THEN json_extract(run.payload_json, '$.checkpoint.state') END) = 'pending'`;

  // The removed startup repair re-offered these runs once their capture settled; the recheck
  // starts the next queued run. Runs with a live finalizer get one when it settles.
  yield* sql`
    WITH held AS (
      SELECT run.thread_id, run.run_id
      FROM orchestration_v2_projection_runs AS run
      LEFT JOIN orchestration_v2_turn_checkpoints AS capture
        ON capture.thread_id = run.thread_id AND capture.run_id = run.run_id
      WHERE ${pendingCapture}
        OR (capture.state IN ('before_capturing', 'before_ready', 'before_lost', 'after_capturing')
          AND run.status IN ${terminalRun})
      UNION
      SELECT run.thread_id, run.run_id
      FROM orchestration_v2_checkpoint_operations AS operation
      JOIN orchestration_v2_projection_runs AS run ON run.thread_id = operation.thread_id
      WHERE operation.phase NOT IN ('completed', 'failed')
        AND run.status IN ${terminalRun}
        AND run.ordinal = (
          SELECT MAX(latest.ordinal) FROM orchestration_v2_projection_runs AS latest
          WHERE latest.thread_id = run.thread_id AND latest.status IN ${terminalRun}
        )
    )
    INSERT INTO orchestration_v2_effect_outbox (
      effect_id, command_id, thread_id, effect_type, payload_json,
      status, attempt_count, available_at, created_at, updated_at
    )
    SELECT
      'effect:run.finalize.recheck:' || held.run_id || ':upgrade-015',
      'command:effect:run.finalize.recheck:' || held.run_id || ':upgrade-015',
      held.thread_id,
      'run.finalize.recheck',
      json_object('type', 'run.finalize.recheck', 'runId', held.run_id),
      'pending', 0, ${now}, ${now}, ${now}
    FROM held
    WHERE NOT EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox AS finalizer
      WHERE finalizer.effect_id = 'effect:run.finalize:' || held.run_id
        AND finalizer.status IN ('pending', 'running')
    )
    ON CONFLICT(effect_id) DO NOTHING
  `;

  yield* sql`
    UPDATE orchestration_v2_checkpoint_operations SET phase = 'failed'
    WHERE phase NOT IN ('completed', 'failed')
  `;
  yield* sql`
    UPDATE orchestration_v2_turn_checkpoints SET state = 'unavailable'
    WHERE state IN ('before_capturing', 'before_ready', 'before_lost', 'after_capturing')
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_runs AS run
    SET payload_json = json_set(run.payload_json, '$.checkpoint.state', 'unavailable')
    WHERE ${pendingCapture}
  `;
  // Thread payloads still carry the last operation; settle it for any older build reading them.
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.checkpointOperation.phase', 'failed')
    WHERE json_valid(payload_json)
      AND json_type(payload_json, '$.checkpointOperation') = 'object'
      AND json_extract(payload_json, '$.checkpointOperation.phase') NOT IN ('completed', 'failed')
  `;
  yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
      completed_at = ${now}, updated_at = ${now},
      last_error = 'Turn checkpoints were removed.'
    WHERE effect_type IN ('checkpoint.apply', 'checkpoint.cleanup')
      AND status IN ('pending', 'running')
  `;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_runs_pending_checkpoint`;
});

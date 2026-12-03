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

  // A rewind interrupted once it reached the provider may have truncated the native conversation
  // while every turn still shows as kept. Drop the native handle so the next turn opens a fresh
  // session and receives the kept transcript instead of resuming the shortened history.
  const providerTouched = sql`
    operation.kind = 'rewind' AND (
      operation.phase IN ('provider_in_flight', 'provider_applied', 'restoring')
      OR (operation.phase = 'repair_required' AND COALESCE(
        CASE WHEN json_valid(operation.journal_json)
          THEN json_extract(operation.journal_json, '$.repairFrom') END, ''
      ) NOT IN ('requested', 'prepared'))
    )
  `;
  yield* sql`
    UPDATE orchestration_v2_projection_provider_threads AS provider
    SET payload_json = json_set(payload_json, '$.nativeThreadRef', json('null')), updated_at = ${now}
    WHERE json_valid(provider.payload_json)
      AND json_type(provider.payload_json, '$.nativeThreadRef') = 'object'
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_checkpoint_operations AS operation
        LEFT JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = operation.thread_id
        WHERE operation.phase NOT IN ('completed', 'failed')
          AND ${providerTouched}
          AND (provider.provider_thread_id = thread.active_provider_thread_id
            OR provider.provider_thread_id = CASE WHEN json_valid(operation.journal_json)
              THEN json_extract(operation.journal_json, '$.providerThread.id') END)
      )
  `;
  yield* sql`
    UPDATE orchestration_v2_checkpoint_operations AS operation
    SET phase = 'failed',
      journal_json = CASE WHEN json_valid(journal_json)
        THEN json_set(journal_json, '$.retiredError', CASE WHEN ${providerTouched}
          THEN 'Turn checkpoints were removed while this rewind was changing provider history. The provider session was reset; the next turn starts fresh with the thread transcript.'
          ELSE 'Turn checkpoints were removed before this operation finished.' END)
        ELSE journal_json END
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

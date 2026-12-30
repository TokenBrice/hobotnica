import {
  CommandId,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type RunAttemptId,
  type RunId,
  type ThreadId,
} from "@hobotnica/contracts";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Schedule from "effect/Schedule";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import type * as SqlClient from "effect/sql/SqlClient";

export const EXECUTION_TIMEOUT_INTERRUPT_REASON = "Delegated task execution timed out.";
export const PARENT_STOP_TIMEOUT_INTERRUPT_REASON = "Stopped with its parent.";

export interface TaskTimeoutAttempt {
  readonly task_id: NodeId;
  readonly parent_thread_id: ThreadId;
  readonly child_thread_id: ThreadId;
  readonly child_run_id: RunId;
  readonly attempt_id: RunAttemptId;
}

interface TaskTimeoutDeadline extends TaskTimeoutAttempt {
  readonly timeout_at: number;
}

export const timeoutStopCommandId = (task: TaskTimeoutAttempt) =>
  CommandId.make(`command:system:execution-timeout:${task.task_id}:${task.attempt_id}`);

export const make = (sql: SqlClient.SqlClient) => {
  const runnable = sql`('idle', 'pending', 'running', 'waiting')`;
  const active = sql`('idle', 'pending', 'running', 'waiting', 'paused')`;
  const pause = (now: number) => sql`
    CASE WHEN timeout_at IS NULL THEN remaining_ms ELSE max(0, timeout_at - ${now}) END
  `;

  const refreshBlockers = Effect.fnUntraced(function* (source: ThreadId, at: DateTime.Utc) {
    const tasks = yield* sql<{ task_id: NodeId; child_thread_id: ThreadId }>`
      WITH RECURSIVE ancestors(thread_id) AS (
        VALUES (${source})
        UNION
        SELECT edge.thread_id
        FROM ancestors CROSS JOIN orchestration_v2_projection_subagents edge
          INDEXED BY orchestration_v2_projection_subagents_child_thread_idx
          ON edge.child_thread_id = ancestors.thread_id
        WHERE edge.origin = 'app_owned' AND edge.status IN ${active}
      )
      SELECT timeout.task_id, timeout.child_thread_id
      FROM ancestors
      CROSS JOIN orchestration_v2_projection_subagents edge
        INDEXED BY orchestration_v2_projection_subagents_child_thread_idx
        ON edge.child_thread_id = ancestors.thread_id
      CROSS JOIN orchestration_v2_projection_task_timeouts timeout ON timeout.task_id = edge.subagent_id
      WHERE edge.origin = 'app_owned' AND edge.status IN ${active} AND timeout.claimed_attempt_id IS NULL
    `;
    let changed = false;
    const now = DateTime.toEpochMillis(at);
    const iso = DateTime.formatIso(at);
    for (const { task_id: taskId, child_thread_id: childThreadId } of tasks) {
      yield* sql`DELETE FROM orchestration_v2_projection_task_timeout_blockers WHERE timed_task_id = ${taskId}`;
      yield* sql`
        WITH RECURSIVE descendants(thread_id) AS (
          VALUES (${childThreadId})
          UNION
          SELECT edge.child_thread_id
          FROM descendants JOIN orchestration_v2_projection_subagents edge
            ON edge.thread_id = descendants.thread_id
          JOIN orchestration_v2_projection_threads child ON child.thread_id = edge.child_thread_id
          WHERE edge.origin = 'app_owned' AND edge.status IN ${active} AND child.deleted_at IS NULL
        ), sources(thread_id) AS (
          SELECT d.thread_id FROM descendants d JOIN orchestration_v2_projection_threads t USING (thread_id)
          WHERE t.deleted_at IS NULL
        )
        INSERT INTO orchestration_v2_projection_task_timeout_blockers
          (timed_task_id, source_thread_id, blocker_kind, blocker_id)
        SELECT ${taskId}, request.thread_id,
          CASE WHEN request.kind IN ('user_input', 'auth_refresh') THEN request.kind ELSE 'approval' END,
          request.runtime_request_id
        FROM sources JOIN orchestration_v2_projection_runtime_requests request USING (thread_id)
        WHERE request.status = 'pending' AND request.kind <> 'dynamic_tool_call'
          AND (request.kind <> 'user_input' OR json_extract(request.payload_json, '$.responseCapability.type') IS NOT 'message')
        UNION ALL
        SELECT ${taskId}, item.thread_id, 'secret_request', item.turn_item_id
        FROM sources JOIN orchestration_v2_projection_turn_items item USING (thread_id)
        WHERE item.type = 'secret_request' AND item.status = 'waiting'
          AND json_extract(item.payload_json, '$.secretStatus') = 'pending'
        UNION ALL
        SELECT ${taskId}, task.child_thread_id, 'paused_task', task.subagent_id
        FROM sources JOIN orchestration_v2_projection_subagents task ON task.child_thread_id = sources.thread_id
        WHERE task.origin = 'app_owned' AND task.status = 'paused'
          AND (task.subagent_id = ${taskId} OR task.thread_id IN (SELECT thread_id FROM sources))
      `;
      const rows = yield* sql`
        UPDATE orchestration_v2_projection_task_timeouts AS task
        SET remaining_ms = ${pause(now)}, timeout_at = CASE
          WHEN EXISTS (
            SELECT 1 FROM orchestration_v2_projection_task_timeout_blockers
            WHERE timed_task_id = task.task_id
          ) THEN NULL
          ELSE ${now} + remaining_ms END,
          updated_at = ${iso}
        WHERE task_id = ${taskId} AND attempt_id IS NOT NULL
          AND mode_refused_attempt_id IS NOT attempt_id
          AND (timeout_at IS NULL) = NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_task_timeout_blockers
            WHERE timed_task_id = task.task_id
          )
        RETURNING task_id
      `;
      changed ||= rows.length > 0;
    }
    return changed;
  });

  const endAttempt = (
    threadId: ThreadId,
    identity: { readonly attemptId: RunAttemptId } | { readonly runId: RunId },
    at: DateTime.Utc,
    rootNodeId?: NodeId,
  ) =>
    sql`
      UPDATE orchestration_v2_projection_task_timeouts
      SET remaining_ms = ${pause(DateTime.toEpochMillis(at))}, timeout_at = NULL,
        attempt_id = NULL, updated_at = ${DateTime.formatIso(at)}
      WHERE child_thread_id = ${threadId} AND attempt_id IS NOT NULL
        AND ${"attemptId" in identity ? sql`attempt_id = ${identity.attemptId}` : sql`child_run_id = ${identity.runId}`}
        AND claimed_attempt_id IS NULL
        ${
          rootNodeId === undefined
            ? sql``
            : sql`AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts attempt
          WHERE attempt.attempt_id = orchestration_v2_projection_task_timeouts.attempt_id
            AND attempt.root_node_id = ${rootNodeId}
        )`
        }
      RETURNING task_id
    `.pipe(Effect.map((rows) => rows.length > 0));

  return {
    apply: Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent, at: DateTime.Utc) {
      switch (event.type) {
        case "delegated_task.paused":
        case "subagent.updated": {
          const task = event.payload;
          if (task.origin !== "app_owned" || task.childThreadId === null) return false;
          const pausedTask = event.type === "delegated_task.paused" || task.workState === "paused";
          const activeTask =
            !pausedTask && ["idle", "pending", "running", "waiting"].includes(task.status);
          const now = DateTime.formatIso(at);
          if (task.executionTimeoutMs !== undefined && activeTask) {
            yield* sql`
              INSERT OR IGNORE INTO orchestration_v2_projection_task_timeouts
                (task_id, parent_thread_id, child_thread_id, budget_ms, remaining_ms, updated_at)
              VALUES (${task.id}, ${task.threadId}, ${task.childThreadId},
                ${task.executionTimeoutMs}, ${task.executionTimeoutMs}, ${now})
            `;
            // Explicit resume after an execution-timeout pause grants one fresh budget window.
            if (task.pause?.reason === "execution_timeout" && task.cancelledRunId === undefined) {
              yield* sql`
                UPDATE orchestration_v2_projection_task_timeouts
                SET remaining_ms = budget_ms, timeout_at = NULL, attempt_id = NULL,
                  claimed_attempt_id = NULL, claimed_at = NULL, updated_at = ${now}
                WHERE task_id = ${task.id} AND remaining_ms = 0
                  AND attempt_id IS NULL AND claimed_attempt_id IS NULL
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_task_timeout_blockers
                    WHERE timed_task_id = ${task.id}
                      AND blocker_kind = 'paused_task'
                      AND blocker_id = ${task.id}
                  )
              `;
            }
          }
          let deadlineChanged = false;
          const cancelling =
            task.cancelledRunId !== undefined && task.cancellationReason === undefined;
          if (task.executionTimeoutMs !== undefined && (!activeTask || cancelling)) {
            if (!pausedTask && !activeTask) {
              yield* sql`DELETE FROM orchestration_v2_projection_task_timeout_blockers WHERE timed_task_id = ${task.id}`;
            }
            const rows = yield* sql`
              UPDATE orchestration_v2_projection_task_timeouts
              SET remaining_ms = ${pause(DateTime.toEpochMillis(at))}, timeout_at = NULL,
                attempt_id = NULL, claimed_attempt_id = NULL, claimed_at = NULL, updated_at = ${now}
              WHERE task_id = ${task.id} AND (attempt_id IS NOT NULL OR claimed_attempt_id IS NOT NULL)
              RETURNING task_id
            `;
            deadlineChanged = rows.length > 0;
          }
          const refreshed = yield* refreshBlockers(task.childThreadId, at);
          // A terminal or paused edge is no longer active for its parent, so refresh ancestors as well.
          const ancestorsChanged = !activeTask && (yield* refreshBlockers(task.threadId, at));
          return deadlineChanged || refreshed || ancestorsChanged;
        }
        case "runtime-request.updated":
          return (
            event.payload.kind !== "dynamic_tool_call" &&
            (yield* refreshBlockers(event.threadId, at))
          );
        case "turn-item.updated":
          if (event.payload.type === "run_interrupt_request" && event.payload.runId !== null)
            return yield* endAttempt(event.threadId, { runId: event.payload.runId }, at);
          return (
            event.payload.type === "secret_request" && (yield* refreshBlockers(event.threadId, at))
          );
        case "thread.deleted":
          return yield* refreshBlockers(event.threadId, at);
        case "run.updated":
          return (
            event.payload.activeAttemptId !== null &&
            event.payload.completedAt !== null &&
            event.payload.status !== "running" &&
            (yield* endAttempt(event.threadId, { attemptId: event.payload.activeAttemptId }, at))
          );
        case "run-attempt.updated":
          return (
            event.payload.status !== "running" &&
            (yield* endAttempt(event.threadId, { attemptId: event.payload.id }, at))
          );
        case "provider-turn.updated": {
          const { status, runAttemptId, nodeId, providerThreadId } = event.payload;
          if (runAttemptId === null || status === "pending") return false;
          if (status !== "running")
            return yield* endAttempt(event.threadId, { attemptId: runAttemptId }, at, nodeId);
          const now = DateTime.toEpochMillis(at);
          const rows = yield* sql`
            UPDATE orchestration_v2_projection_task_timeouts AS task
            SET child_run_id = (
                SELECT run_id FROM orchestration_v2_projection_run_attempts WHERE attempt_id = ${runAttemptId}
              ), attempt_id = ${runAttemptId},
              remaining_ms = ${pause(now)},
              timeout_at = CASE WHEN NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_task_timeout_blockers
                WHERE timed_task_id = task.task_id
              ) THEN ${now} + ${pause(now)} END,
              updated_at = ${DateTime.formatIso(at)}
            WHERE child_thread_id = ${event.threadId} AND claimed_attempt_id IS NULL
              AND attempt_id IS NOT ${runAttemptId} AND mode_refused_attempt_id IS NOT ${runAttemptId}
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_run_attempts attempt
                JOIN orchestration_v2_projection_runs run ON run.run_id = attempt.run_id
                JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
                JOIN orchestration_v2_projection_subagents edge ON edge.subagent_id = task.task_id
                WHERE attempt.attempt_id = ${runAttemptId} AND attempt.status = 'running'
                  AND attempt.root_node_id = ${nodeId} AND attempt.provider_thread_id = ${providerThreadId}
                  AND run.thread_id = ${event.threadId} AND run.status = 'running'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_turns turn
                    WHERE turn.run_attempt_id = ${runAttemptId} AND turn.node_id = ${nodeId}
                      AND turn.status <> 'pending'
                  )
                  AND json_extract(run.payload_json, '$.activeAttemptId') = ${runAttemptId}
                  AND edge.status IN ${runnable}
                  AND json_extract(edge.payload_json, '$.cancelledRunId') IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_turn_items item
                    WHERE item.thread_id = run.thread_id AND item.run_id = run.run_id
                      AND item.type = 'run_interrupt_request'
                  )
                  AND (
                    json_extract(run.payload_json, '$.delegatedTaskId') = task.task_id
                    OR (run.ordinal = 1 AND json_extract(thread.payload_json, '$.forkedFrom.nodeId') = task.task_id)
                    OR (task.child_run_id IS NOT NULL AND task.child_run_id IN (
                      json_extract(run.payload_json, '$.restartContinuationOfRunId'),
                      json_extract(run.payload_json, '$.usageLimitContinuationOfRunId'),
                      json_extract(run.payload_json, '$.manualContinuationOfRunId')
                    ))
                  )
              )
            RETURNING task_id
          `;
          return rows.length > 0;
        }
        default:
          return false;
      }
    }),
    isClaimed: (taskId: NodeId, attempt?: TaskTimeoutAttempt) =>
      sql`
      SELECT 1 FROM orchestration_v2_projection_task_timeouts
      WHERE task_id = ${taskId} AND claimed_attempt_id IS NOT NULL
        ${
          attempt === undefined
            ? sql``
            : sql`
          AND child_run_id = ${attempt.child_run_id} AND claimed_attempt_id = ${attempt.attempt_id}
        `
        }
    `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows.length > 0),
      ),
    getClaim: (taskId: NodeId) =>
      sql<TaskTimeoutAttempt>`
        SELECT task_id, parent_thread_id, child_thread_id, child_run_id, claimed_attempt_id AS attempt_id
        FROM orchestration_v2_projection_task_timeouts
        WHERE task_id = ${taskId} AND claimed_attempt_id IS NOT NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0]),
      ),
    deadlines: sql<TaskTimeoutDeadline>`
      SELECT task_id, parent_thread_id, child_thread_id, child_run_id, attempt_id, timeout_at
      FROM orchestration_v2_projection_task_timeouts WHERE timeout_at IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly),
    claimed: sql<TaskTimeoutAttempt>`
      SELECT task_id, parent_thread_id, child_thread_id, child_run_id, claimed_attempt_id AS attempt_id
      FROM orchestration_v2_projection_task_timeouts WHERE claimed_attempt_id IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly),
    claim: (task: TaskTimeoutAttempt, at: DateTime.Utc) =>
      sql
        .withTransaction(sql`
        UPDATE orchestration_v2_projection_task_timeouts AS task
        SET claimed_attempt_id = ${task.attempt_id}, claimed_at = ${DateTime.formatIso(at)},
          remaining_ms = 0, timeout_at = NULL, updated_at = ${DateTime.formatIso(at)}
        WHERE task_id = ${task.task_id} AND child_run_id = ${task.child_run_id}
          AND attempt_id = ${task.attempt_id} AND timeout_at IS NOT NULL AND timeout_at <= ${DateTime.toEpochMillis(at)}
          AND claimed_attempt_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_task_timeout_blockers
            WHERE timed_task_id = task.task_id
          )
        RETURNING task_id
      `)
        .pipe(Effect.map((rows) => rows.length > 0)),
    /** Moves a claim to the attempt that replaced its own, keeping the budget spent. */
    transferClaim: (task: TaskTimeoutAttempt, liveAttemptId: RunAttemptId, at: DateTime.Utc) =>
      sql`
        UPDATE orchestration_v2_projection_task_timeouts
        SET claimed_attempt_id = ${liveAttemptId}, attempt_id = ${liveAttemptId},
          remaining_ms = 0, timeout_at = NULL, updated_at = ${DateTime.formatIso(at)}
        WHERE task_id = ${task.task_id} AND claimed_attempt_id = ${task.attempt_id}
      `.pipe(Effect.asVoid),
    disarm: (task: TaskTimeoutAttempt, at: DateTime.Utc) =>
      sql`
        UPDATE orchestration_v2_projection_task_timeouts
        SET mode_refused_attempt_id = claimed_attempt_id, claimed_attempt_id = NULL,
          claimed_at = NULL, updated_at = ${DateTime.formatIso(at)}
        WHERE task_id = ${task.task_id} AND claimed_attempt_id = ${task.attempt_id}
      `.pipe(Effect.asVoid),
  };
};

export const runTimers = Effect.fn("DelegatedTaskTimeouts.runTimers")(function* (
  timeouts: ReturnType<typeof make>,
  changed: Effect.Effect<void>,
  finishClaim: (task: TaskTimeoutAttempt) => Effect.Effect<void>,
) {
  const timers = yield* FiberMap.make<NodeId>();
  // Claiming clears the row's deadline, so a reconcile removes that timer. Finishing runs outside
  // it: the removal would otherwise wait for the finish and hold up every other task's deadline.
  const finishing = yield* FiberSet.make<void>();
  let scheduled = new Map<NodeId, TaskTimeoutDeadline>();
  const readDeadlines = timeouts.deadlines.pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Retrying delegated task deadline read", { cause }),
    ),
    Effect.retry(
      Schedule.exponential("100 millis").pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, Duration.seconds(30))),
        ),
      ),
    ),
  );
  const fire = Effect.fn("DelegatedTaskTimeouts.fire")(function* (task: TaskTimeoutDeadline) {
    let deadline = task.timeout_at;
    let delay = 100;
    while (true) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (deadline > now) yield* Effect.sleep(deadline - now);
      const claimed = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (!(yield* timeouts.claim(task, yield* DateTime.now))) return false;
          yield* FiberSet.run(finishing, Effect.uninterruptible(finishClaim(task)), {
            startImmediately: true,
          });
          return true;
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Retrying delegated task timeout claim", {
            cause,
            taskId: task.task_id,
          }).pipe(Effect.as(false)),
        ),
      );
      if (claimed) return;
      // A backward clock step can leave the very same deadline armed without a change signal.
      const current = (yield* readDeadlines).find(
        (row) =>
          row.task_id === task.task_id &&
          row.attempt_id === task.attempt_id &&
          row.child_run_id === task.child_run_id,
      );
      if (current === undefined) return;
      deadline = current.timeout_at;
      if (deadline <= DateTime.toEpochMillis(yield* DateTime.now)) {
        yield* Effect.sleep(delay);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  });
  const reconcile = Effect.gen(function* () {
    const deadlines = yield* readDeadlines;
    const next = new Map(deadlines.map((task) => [task.task_id, task]));
    for (const taskId of scheduled.keys()) {
      if (!next.has(taskId)) yield* FiberMap.remove(timers, taskId);
    }
    for (const task of deadlines) {
      const old = scheduled.get(task.task_id);
      if (
        old?.attempt_id === task.attempt_id &&
        old.timeout_at === task.timeout_at &&
        (yield* FiberMap.has(timers, task.task_id))
      )
        continue;
      yield* FiberMap.run(timers, task.task_id, fire(task));
    }
    scheduled = next;
  });
  yield* reconcile;
  return yield* changed.pipe(Effect.andThen(reconcile), Effect.forever);
});

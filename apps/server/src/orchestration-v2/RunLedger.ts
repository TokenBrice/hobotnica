import {
  type OrchestrationV2DomainEvent,
  type RunId,
  type RunLedgerRollup,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

type Sql = SqlClient.SqlClient;

const json = (sql: Sql, column: string, path: string) => {
  const payload = sql.literal(column);
  return sql`json_extract(CASE WHEN json_valid(${payload}) THEN ${payload} END, ${path})`;
};

// A native turn belongs to the attempt that opened it. A later steering attempt can
// reference that turn, but attributing its usage to both runs would count it twice.
export const RUN_TOOL_ITEM_TYPES = [
  "dynamic_tool",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
] as const;

// Frozen schema: migration 005 backfills with this query, so it may only read columns that exist there.
export const upsertRunLedger = (sql: Sql, runId?: RunId) => sql`
  WITH candidates AS (
    SELECT run.*, ${json(sql, "run.payload_json", "$.startedAt")} AS started_at
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
    WHERE thread.deleted_at IS NULL
      AND ${json(sql, "run.payload_json", "$.startedAt")} IS NOT NULL
      ${runId === undefined ? sql`` : sql`AND run.run_id = ${runId}`}
  ), accounting AS (
    SELECT run.run_id, COUNT(*) AS turn_count,
      CASE
        WHEN COUNT(*) = COUNT(CASE WHEN ${json(sql, "turn.payload_json", "$.turnTokenUsage.usageStatus")} = 'complete' THEN 1 END)
          THEN 'complete'
        WHEN COUNT(CASE WHEN ${json(sql, "turn.payload_json", "$.turnTokenUsage.usageStatus")} IN ('complete', 'partial') THEN 1 END) > 0
          THEN 'partial'
        ELSE 'unknown'
      END AS usage_status,
      SUM(${json(sql, "turn.payload_json", "$.turnTokenUsage.inputTokens")}) AS input_tokens,
      SUM(${json(sql, "turn.payload_json", "$.turnTokenUsage.cachedInputTokens")}) AS cached_input_tokens,
      SUM(${json(sql, "turn.payload_json", "$.turnTokenUsage.outputTokens")}) AS output_tokens
    FROM candidates run
    JOIN orchestration_v2_projection_run_attempts attempt ON attempt.run_id = run.run_id AND attempt.thread_id = run.thread_id
    JOIN orchestration_v2_projection_provider_turns turn ON turn.run_attempt_id = attempt.attempt_id
    WHERE ${json(sql, "turn.payload_json", "$.promptDropped")} IS NOT 1
    GROUP BY run.run_id
  )
  INSERT INTO orchestration_v2_run_ledger (
    run_id, thread_id, parent_thread_id, wave_id, provider_instance_id, model, status,
    started_at, completed_at, duration_ms, turn_count, usage_status, input_tokens,
    cached_input_tokens, output_tokens, is_ack_run
  )
  SELECT run.run_id, run.thread_id, ${json(sql, "thread.payload_json", "$.lineage.parentThreadId")},
    (
      SELECT member.wave_id FROM orchestration_v2_projection_wave_members member
      WHERE member.thread_id = run.thread_id
        AND (
          member.task_id = ${json(sql, "run.payload_json", "$.delegatedTaskId")}
          OR member.settled_at IS NULL OR run.started_at <= member.settled_at
        )
      ORDER BY member.wave_id LIMIT 1
    ),
    run.provider_instance_id,
    ${json(sql, "run.payload_json", "$.modelSelection.model")},
    run.status, run.started_at, run.completed_at,
    max(0, CAST(round((julianday(run.completed_at) - julianday(run.started_at)) * 86400000) AS INTEGER)),
    accounting.turn_count, COALESCE(accounting.usage_status, 'unknown'),
    accounting.input_tokens, accounting.cached_input_tokens, accounting.output_tokens,
    CASE WHEN run.status = 'completed'
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages wake
        WHERE wake.message_id = ${json(sql, "run.payload_json", "$.userMessageId")}
          AND ${json(sql, "wake.payload_json", "$.delegatedCompletion.parentRunId")} IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items item
        WHERE item.run_id = run.run_id
          AND item.type IN ${sql.in(RUN_TOOL_ITEM_TYPES)}
      )
      AND (
        SELECT CASE WHEN COUNT(*) = 1 THEN MAX(
          lower(trim(${json(sql, "reply.payload_json", "$.text")}, char(9, 10, 13, 32, 33, 46)))
          IN ('ack', 'acknowledged', 'noted', 'thanks', 'thank you', 'got it', 'ok', 'okay')
          AND COALESCE(json_array_length(${json(sql, "reply.payload_json", "$.attachments")}), 0) = 0
        ) ELSE 0 END
        FROM orchestration_v2_projection_messages reply
        WHERE reply.run_id = run.run_id AND reply.role = 'assistant'
      ) THEN 1 ELSE 0 END
  FROM candidates run
  JOIN orchestration_v2_projection_threads thread ON thread.thread_id = run.thread_id
  LEFT JOIN accounting ON accounting.run_id = run.run_id
  WHERE true
  ON CONFLICT(run_id) DO UPDATE SET
    parent_thread_id = excluded.parent_thread_id, wave_id = excluded.wave_id,
    provider_instance_id = excluded.provider_instance_id, model = excluded.model,
    status = CASE WHEN orchestration_v2_run_ledger.status = 'paused' AND excluded.status = 'failed'
      THEN 'paused' ELSE excluded.status END,
    started_at = excluded.started_at, completed_at = excluded.completed_at,
    duration_ms = excluded.duration_ms, turn_count = excluded.turn_count, usage_status = excluded.usage_status,
    input_tokens = excluded.input_tokens, cached_input_tokens = excluded.cached_input_tokens,
    output_tokens = excluded.output_tokens, is_ack_run = excluded.is_ack_run
`;

/** Messages and tool items feed only `is_ack_run`, which stays 0 until the run completes. */
const completedRuns = (sql: Sql, runIds: ReadonlySet<RunId>) => sql<{
  readonly run_id: RunId;
  readonly thread_id: ThreadId;
}>`
  SELECT run_id, thread_id FROM orchestration_v2_projection_runs
  WHERE run_id IN ${sql.in([...runIds])} AND status = 'completed'
`;

/** The run whose acknowledgement this event can still change, if it has completed. */
const contentRunId = (event: OrchestrationV2DomainEvent): RunId | null => {
  switch (event.type) {
    case "message.updated":
      return event.payload.streaming ? null : event.payload.runId;
    case "turn-item.updated":
      // Any tool counts, finished or not, as in the ledger's own acknowledgement test.
      return RUN_TOOL_ITEM_TYPES.some((type) => type === event.payload.type)
        ? event.payload.runId
        : null;
    default:
      return null;
  }
};

export const projectRunLedger = Effect.fn("RunLedger.project")(function* (
  sql: Sql,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const runs = new Set<RunId>();
  const contentRuns = new Set<RunId>();
  for (const event of events) {
    const contentRun = contentRunId(event);
    if (contentRun !== null) contentRuns.add(contentRun);
    switch (event.type) {
      case "thread.deleted":
        yield* sql`DELETE FROM orchestration_v2_run_ledger WHERE thread_id = ${event.threadId}`;
        break;
      case "run.created":
      case "run.updated":
        if (event.payload.startedAt === null) {
          yield* sql`DELETE FROM orchestration_v2_run_ledger WHERE run_id = ${event.payload.id}`;
        } else {
          runs.add(event.payload.id);
        }
        break;
      case "provider-turn.updated":
        if (event.payload.runAttemptId !== null) {
          const [owner] = yield* sql<{ readonly run_id: RunId }>`
            SELECT run_id FROM orchestration_v2_projection_run_attempts WHERE attempt_id = ${event.payload.runAttemptId}
          `;
          if (owner !== undefined) runs.add(owner.run_id);
        }
        break;
      case "run-attempt.updated":
        runs.add(event.payload.runId);
        break;
    }
  }
  for (const runId of runs) contentRuns.delete(runId);
  if (contentRuns.size > 0) {
    for (const { run_id } of yield* completedRuns(sql, contentRuns)) runs.add(run_id);
  }
  for (const runId of runs) yield* upsertRunLedger(sql, runId);
});

export const runLedgerChangedThreads = Effect.fnUntraced(function* (
  sql: Sql,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const changed = new Set<ThreadId>();
  const mayHaveParent = new Set<ThreadId>();
  const contentRuns = new Set<RunId>();
  for (const event of events) {
    const contentRun = contentRunId(event);
    if (contentRun !== null) contentRuns.add(contentRun);
    switch (event.type) {
      case "run.created":
      case "run.updated":
      case "run-attempt.updated":
      case "provider-turn.updated":
      case "thread.deleted":
        mayHaveParent.add(event.threadId);
        break;
      case "delegated_task.paused":
      case "subagent.updated":
        if (event.payload.origin !== "app_owned") break;
        changed.add(event.threadId);
        if (event.payload.childThreadId !== null) changed.add(event.payload.childThreadId);
        break;
      default:
        if (event.type.startsWith("wave.")) changed.add(event.threadId);
    }
  }
  if (contentRuns.size > 0) {
    for (const { thread_id } of yield* completedRuns(sql, contentRuns))
      mayHaveParent.add(thread_id);
  }
  if (mayHaveParent.size > 0) {
    const parents = yield* sql<{ readonly parent_thread_id: string | null }>`
      SELECT DISTINCT ${json(sql, "thread.payload_json", "$.lineage.parentThreadId")} AS parent_thread_id
      FROM orchestration_v2_projection_threads thread
      WHERE thread.thread_id IN ${sql.in([...mayHaveParent])}
    `;
    for (const threadId of mayHaveParent) changed.add(threadId);
    for (const { parent_thread_id } of parents) {
      if (parent_thread_id !== null) changed.add(ThreadId.make(parent_thread_id));
    }
  }
  return changed;
});

const rollup = (sql: Sql) => sql`
  COUNT(ledger.run_id) AS runs,
  COALESCE(SUM(ledger.duration_ms), 0) AS wallMs,
  SUM(ledger.turn_count) AS turnCount,
  SUM(ledger.input_tokens) AS inputTokens,
  SUM(ledger.cached_input_tokens) AS cachedInputTokens,
  SUM(ledger.output_tokens) AS outputTokens,
  CASE
    WHEN COUNT(ledger.run_id) = 0 THEN 'unknown'
    WHEN MIN(ledger.usage_status) = 'complete' AND MAX(ledger.usage_status) = 'complete' THEN 'complete'
    WHEN MIN(ledger.usage_status) = 'unknown' THEN 'unknown'
    ELSE 'partial'
  END AS usageStatus,
  COUNT(CASE WHEN EXISTS (
    SELECT 1 FROM orchestration_v2_projection_subagents task
    WHERE task.child_thread_id = ledger.thread_id
      AND task.thread_id = ledger.parent_thread_id
      AND task.origin = 'app_owned' AND task.status = 'paused'
      AND ${json(sql, "task.payload_json", "$.pause.sourceRunId")} = ledger.run_id
  ) THEN 1 END) AS pausedCount,
  COALESCE(SUM(ledger.is_ack_run), 0) AS ackRuns
`;

export const readRunLedger = Effect.fn("RunLedger.read")(function* (
  sql: Sql,
  threadId: ThreadId,
  waveLimit?: number,
) {
  const [runLedger] = yield* sql<RunLedgerRollup>`
    SELECT ${rollup(sql)} FROM orchestration_v2_run_ledger ledger WHERE ledger.thread_id = ${threadId}
  `;
  const waves = yield* sql<RunLedgerRollup & { readonly wave_id: string }>`
    SELECT wave.wave_id, ${rollup(sql)}
    FROM (
      SELECT wave_id FROM orchestration_v2_projection_waves
      WHERE thread_id = ${threadId}
      ORDER BY created_at DESC, wave_id DESC
      LIMIT ${waveLimit ?? -1}
    ) wave
    LEFT JOIN orchestration_v2_run_ledger ledger ON ledger.wave_id = wave.wave_id
    GROUP BY wave.wave_id
  `;
  return {
    runLedger: runLedger!,
    waveRunLedgers: Object.fromEntries(waves.map(({ wave_id, ...summary }) => [wave_id, summary])),
  };
});

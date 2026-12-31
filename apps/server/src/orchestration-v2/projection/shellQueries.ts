import { ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { ProjectionStoreReadError } from "./errors.ts";
import {
  type PayloadRow,
  type ShellActiveThreadWatchRow,
  type ShellItemCountRow,
  type ShellPendingOperatorActionRow,
  type ShellPendingTurnItemRow,
  type ShellRunItemCountRow,
  type ShellRunRow,
  type ShellSnapshotOptions,
  type ShellThreadCountRow,
  type ShellThreadRow,
  encodeIdList,
  isThreadId,
  shellForkSourceIds,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";

export const shellSnapshotReadError = (cause: unknown) =>
  new ProjectionStoreReadError({ threadId: ThreadId.make("thread:shell"), cause });

type Deps = ProjectionServices & ProjectionReads;

/** SQL of the thread shell rows and of the records each shell is built from. */
export const makeShellQueries = (ctx: Deps) => {
  const { displayJsonField, isIdleCompactionMessage, isSilentShellRun, presentedShellRunId, sql } =
    ctx;

  // Mirrors isBackgroundWakeRunForShell. Stored sources keep the legacy encoding, where a
  // command is background_command and a subagent is background_task with work "subagent".
  const isBackgroundWakeShellRun = (alias: string) => {
    const run = sql.literal(alias);
    return sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages wake
        WHERE wake.message_id = ${displayJsonField(`${alias}.payload_json`, "$.userMessageId")}
          AND ${displayJsonField("wake.payload_json", "$.notification.source.kind")}
            IN ('background_task', 'background_command', 'command', 'monitor')
          AND ${displayJsonField("wake.payload_json", "$.notification.source.work")} IS NULL
          AND ${displayJsonField("wake.payload_json", "$.notification.outcome")} = 'updated'
          AND ${displayJsonField("wake.payload_json", "$.delegatedCompletion")} IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages steer
        WHERE steer.run_id = ${run}.run_id
          AND ${displayJsonField("steer.payload_json", "$.createdBy")} = 'user'
      )`;
  };

  const selectShellThreadRows = (
    threadId?: ThreadId,
    {
      location,
      projectId,
      unsettledOnly = false,
      worktreePath,
      threadIds,
      includeDeleted = false,
    }: ShellSnapshotOptions & {
      // A retained fork still shows the history of a deleted source run.
      readonly includeDeleted?: boolean;
    } = {},
  ) =>
    sql<ShellThreadRow>`
            SELECT
              t.thread_id,
              t.payload_json,
              t.fork_run_ids_json,
              CASE
                WHEN ${displayJsonField("t.payload_json", "$.forkedFrom.type")} = 'run'
                  AND ${displayJsonField("t.payload_json", "$.lineage.sideChat")} IS NOT 1
                  THEN ${displayJsonField("t.payload_json", "$.forkedFrom.threadId")}
                ELSE NULL
              END AS forked_from_run_source_thread_id,
              ${displayJsonField("t.payload_json", "$.worktreePath")} AS worktree_path,
              presented.run_id AS latest_run_id,
              presented.status AS latest_run_status,
              presented.requested_at AS latest_run_requested_at,
              ${displayJsonField("presented.payload_json", "$.startedAt")} AS latest_run_started_at,
              presented.completed_at AS latest_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = presented.run_id
                  AND stop_request.type = 'run_interrupt_request'
              ) AS latest_run_stop_requested,
              ${isBackgroundWakeShellRun("presented")} AS latest_run_background_wake,
              active.run_id AS active_run_id,
              active.status AS active_run_status,
              (
                (presented.run_id IS NOT NULL AND NOT json_valid(presented.payload_json))
                OR (active.run_id IS NOT NULL AND NOT json_valid(active.payload_json))
                OR (blocked.run_id IS NOT NULL AND NOT json_valid(blocked.payload_json))
              ) AS invalid_current_run_payload,
              activity.status AS activity_run_status,
              -- Mirrors orchestrationV2RunWorkStartedAt.
              COALESCE(
                ${displayJsonField("activity.payload_json", "$.workStartedAt")},
                ${displayJsonField("activity.payload_json", "$.startedAt")},
                activity.requested_at
              ) AS activity_run_started_at,
              (
                SELECT ${displayJsonField("session.payload_json", "$.lastError")}
                -- Keep bindings outermost: one provider instance can hold every session.
                FROM orchestration_v2_projection_provider_session_bindings binding
                CROSS JOIN orchestration_v2_projection_provider_sessions session
                  ON session.provider_session_id = binding.provider_session_id
                WHERE binding.thread_id = t.thread_id
                  AND session.provider_instance_id = t.provider_instance_id
                ORDER BY session.updated_at DESC, session.provider_session_id DESC
                LIMIT 1
              ) AS last_error,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE presented.status = 'failed'
                  AND item.thread_id = t.thread_id
                  AND item.run_id = presented.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS ${displayJsonField("presented.payload_json", "$.rootNodeId")}
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS terminal_failure_payload_json,
              blocked.run_id AS blocking_run_id,
              blocked.requested_at AS blocking_run_requested_at,
              ${displayJsonField("blocked.payload_json", "$.startedAt")} AS blocking_run_started_at,
              blocked.completed_at AS blocking_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = blocked.run_id
                  AND stop_request.type = 'run_interrupt_request'
              ) AS blocking_run_stop_requested,
              ${isBackgroundWakeShellRun("blocked")} AS blocking_run_background_wake,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
                  AND item.run_id = blocked.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS ${displayJsonField("blocked.payload_json", "$.rootNodeId")}
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS blocking_failure_payload_json,
              (
                SELECT request.payload_json
                FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id
                  AND request.status = 'pending'
                ORDER BY (request.kind = 'user_input') ASC,
                  request.created_at ASC, request.runtime_request_id ASC
                LIMIT 1
              ) AS pending_request_payload_json,
              (
                SELECT secret.payload_json
                -- Keep runs outermost. The status list must exactly match the partial index.
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                CROSS JOIN orchestration_v2_projection_turn_items secret
                  INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND secret.thread_id = t.thread_id AND secret.run_id = r.run_id
                  AND secret.status IN ('pending', 'running', 'waiting')
                  AND secret.type = 'secret_request' AND secret.status = 'waiting'
                ORDER BY secret.updated_at DESC, secret.turn_item_id DESC
                LIMIT 1
              ) AS pending_secret_request_payload_json,
              (
                SELECT link.payload_json
                FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                ORDER BY link.updated_at DESC, link.turn_item_id DESC
                LIMIT 1
              ) AS pending_link_request_payload_json,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.role = 'user'
                  AND ${displayJsonField("message.payload_json", "$.createdBy")} = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_authored_message_at,
              EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_plans plan
                WHERE plan.thread_id = t.thread_id
                  AND plan.kind = 'proposed_plan'
                  AND plan.status = 'active'
              ) AS has_actionable_proposed_plan
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs active ON active.run_id = (
              SELECT r.run_id
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running')
                AND NOT ${isSilentShellRun("r")}
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs activity ON activity.run_id = (
              SELECT r.run_id
              -- Read active runs by status. Walking the ordinal index to skip this sort
              -- reads every run of a thread with none active.
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                AND NOT ${isSilentShellRun("r")}
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs presented
              ON presented.run_id = ${presentedShellRunId(sql.literal("t.thread_id"))}
            LEFT JOIN orchestration_v2_projection_runs blocked ON blocked.run_id = (
              SELECT candidate.run_id
              FROM orchestration_v2_projection_runs candidate
                INDEXED BY orchestration_v2_projection_runs_last_executed_idx
              WHERE candidate.thread_id = t.thread_id
                AND candidate.status <> 'queued'
                AND candidate.status <> 'rolled_back'
                -- SQLite satisfies this exact predicate from the forced index.
                AND NOT (candidate.status = 'cancelled' AND json_extract(candidate.payload_json, '$.startedAt') IS NULL)
              -- latestExecutedRun: the run that ended last (runRanAfter).
              ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
                candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            ) AND blocked.status = 'failed'
            WHERE ${includeDeleted ? sql`1 = 1` : sql`t.deleted_at IS NULL`}${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}${
              projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`
            }${
              location === "active"
                ? sql` AND t.archived_at IS NULL`
                : location === "archive"
                  ? sql` AND t.archived_at IS NOT NULL`
                  : sql``
            }${
              unsettledOnly
                ? sql` AND ${displayJsonField("t.payload_json", "$.settledAt")} IS NULL AND ${displayJsonField("t.payload_json", "$.settledOverride")} IS NOT 'settled'`
                : sql``
            }${
              worktreePath === undefined
                ? sql``
                : // Matches orchestration_v2_projection_threads_worktree_path_key_idx, so this never
                  // scans. SQLite lower() folds only ASCII: Windows paths differing only in the case
                  // of another letter are not found. readShellSnapshotRows keeps the exact comparison.
                  sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN lower(rtrim(replace(trim(json_extract(t.payload_json, '$.worktreePath')), '\\', '/'), '/'))
                  END = lower(rtrim(replace(trim(${worktreePath}), '\\', '/'), '/'))`
            }${threadIds === undefined ? sql`` : sql` AND t.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;

  const selectShellRunRows = (threadIds?: ReadonlyArray<ThreadId>) =>
    threadIds === undefined
      ? sql<ShellRunRow>`
            SELECT thread_id, run_id, ordinal,
              CASE WHEN status = 'rolled_back' THEN rolled_back_at END AS rolled_back_at
            FROM orchestration_v2_projection_runs
          `
      : sql<ShellRunRow>`
            SELECT thread_id, run_id, ordinal,
              CASE WHEN status = 'rolled_back' THEN rolled_back_at END AS rolled_back_at
            FROM orchestration_v2_projection_runs
            WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          `;

  // Forks do not inherit undelivered queued input, including from cancelled runs
  // rolled back later. Checking the run first limits sparse-index seeks to those few runs.
  // The forced queued_input index requires its exact json_valid and inputIntent predicates.
  const selectShellRunItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
    sql<ShellRunItemCountRow>`
        SELECT per_run.thread_id, per_run.run_key AS run_id,
          per_run.item_count - CASE
            WHEN EXISTS (
              SELECT 1
              FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_run_status_idx
              WHERE run.run_id = per_run.run_key
                AND (
                  run.status IN ('queued', 'cancelled')
                  OR (
                    run.status = 'rolled_back'
                    AND EXISTS (
                      SELECT 1
                      FROM orchestration_v2_projection_run_attempts AS attempt
                      WHERE attempt.run_id = run.run_id
                        AND attempt.status = 'cancelled'
                    )
                  )
                )
            ) THEN (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_turn_items AS held
                INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
              WHERE held.run_id = per_run.run_key
                AND held.type = 'user_message'
                AND json_valid(held.payload_json)
                AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
                -- A started run delivered its queued input; only held rows load the run's payload.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS started
                  WHERE started.run_id = held.run_id
                    AND started.status <> 'queued'
                    AND ${displayJsonField("started.payload_json", "$.startedAt")} IS NOT NULL
                )
            )
            ELSE 0
          END AS item_count
        FROM orchestration_v2_projection_turn_item_counts AS per_run
        WHERE per_run.run_key <> '' AND per_run.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
      `;

  const selectShellItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
    sql<ShellItemCountRow>`
        -- Only the thread's hidden runs are visited, so settled history costs nothing here.
        SELECT totals.thread_id,
          totals.item_count - COALESCE((
            SELECT SUM(CASE WHEN r.status = 'rolled_back' THEN counts.item_count ELSE (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_turn_items held
              INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
              WHERE held.run_id = counts.run_key
                AND held.type = 'user_message'
                AND json_valid(held.payload_json)
                AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
                -- A started run delivered its queued input; only held rows load the run's payload.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS started
                  WHERE started.run_id = held.run_id
                    AND started.status <> 'queued'
                    AND ${displayJsonField("started.payload_json", "$.startedAt")} IS NOT NULL
                )
            ) END)
            FROM orchestration_v2_projection_runs r
              INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
            JOIN orchestration_v2_projection_turn_item_counts counts
              ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id
            WHERE r.thread_id = totals.thread_id
              AND r.status IN ('rolled_back', 'queued', 'cancelled')
          ), 0) AS item_count
        FROM orchestration_v2_projection_thread_item_counts totals
        WHERE totals.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
      `;

  const selectShellProviderThreadRows = (threadIds?: ReadonlyArray<ThreadId>) =>
    threadIds === undefined
      ? sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IS NOT NULL
          `
      : sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          `;

  const selectShellPendingTurnItemRows = (
    threadIds?: ReadonlyArray<ThreadId>,
    activeRunIds: ReadonlyArray<string> = [],
  ) => sql<ShellPendingTurnItemRow>`
      SELECT i.thread_id, i.payload_json, p.provider_instance_id AS owning_provider_instance_id
      FROM orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
      LEFT JOIN orchestration_v2_projection_provider_threads p
        ON p.provider_thread_id = i.provider_thread_id
      LEFT JOIN orchestration_v2_projection_runs r
        ON r.run_id = i.run_id
      WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND (i.run_id IS NULL OR r.status <> 'rolled_back')
        ${threadIds === undefined ? sql`` : sql`AND i.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
      ${
        activeRunIds.length === 0
          ? sql``
          : sql`
        -- Preserve the pending-item partial index; read other work only from running runs.
        UNION ALL
        SELECT i.thread_id, i.payload_json, NULL AS owning_provider_instance_id
        FROM (SELECT DISTINCT value FROM json_each(${encodeIdList(activeRunIds)})) active
        CROSS JOIN orchestration_v2_projection_runs active_run ON active_run.run_id = active.value
        CROSS JOIN orchestration_v2_projection_turn_items i
          INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
          ON i.thread_id = active_run.thread_id AND i.run_id = active_run.run_id
        WHERE i.status IN ('pending', 'running', 'waiting')
          AND i.type IN ('file_change', 'file_search', 'web_search', 'compaction')
          AND i.status IN ('running', 'waiting')
      `
      }
    `;

  const selectShellActiveSubagentCounts = (threadIds: ReadonlyArray<ThreadId>) =>
    sql<ShellThreadCountRow>`
        SELECT s.thread_id, COUNT(*) AS count
        FROM orchestration_v2_projection_subagents s
        LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = s.run_id
        WHERE s.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          AND s.status IN ('pending', 'running', 'waiting', 'paused')
          AND (s.run_id IS NULL OR r.status IS NULL OR r.status <> 'rolled_back')
        GROUP BY s.thread_id
      `;

  const selectShellActiveThreadWatches = (threadIds: ReadonlyArray<ThreadId>) =>
    sql<ShellActiveThreadWatchRow>`
      SELECT watcher_thread_id, watch_id, target_thread_id, wake_group
      FROM orchestration_v2_thread_watches
      WHERE state = 'active'
        AND watcher_thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
      ORDER BY created_at ASC, watch_id ASC
    `;

  const selectShellPendingOperatorActions = (
    threadIds: ReadonlyArray<ThreadId>,
    includeSummaries = true,
  ) =>
    sql<ShellPendingOperatorActionRow>`
        SELECT
          req.thread_id AS thread_id,
          CASE WHEN req.kind = 'user_input' THEN 'question' ELSE 'approval' END AS kind,
          req.runtime_request_id AS action_id,
          req.kind AS request_kind,
          req.created_at AS created_at,
          ${
            includeSummaries
              ? sql`(
            SELECT ti.payload_json
            FROM orchestration_v2_projection_turn_items ti
              INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
            WHERE ti.thread_id = req.thread_id
              AND ti.type = CASE WHEN req.kind = 'user_input' THEN 'user_input_request' ELSE 'approval_request' END
              AND json_valid(ti.payload_json)
              AND ${displayJsonField("ti.payload_json", "$.requestId")} = req.runtime_request_id
            ORDER BY ti.updated_at DESC, ti.turn_item_id DESC
            LIMIT 1
          )`
              : sql`NULL`
          } AS item_payload_json
        FROM orchestration_v2_projection_runtime_requests req
        JOIN orchestration_v2_projection_threads t ON t.thread_id = req.thread_id
        WHERE req.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          AND req.status = 'pending'
          AND (
            req.kind <> 'user_input'
            OR ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} IS NOT 'subagent'
          )
        UNION ALL
        SELECT
          secret.thread_id AS thread_id,
          'secret' AS kind,
          secret.turn_item_id AS action_id,
          'secret' AS request_kind,
          COALESCE(
            CASE WHEN json_valid(secret.payload_json) THEN json_extract(secret.payload_json, '$.startedAt') END,
            secret.updated_at
          ) AS created_at,
          ${includeSummaries ? sql`secret.payload_json` : sql`NULL`} AS item_payload_json
        FROM orchestration_v2_projection_runs r
          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
        CROSS JOIN orchestration_v2_projection_turn_items secret
          INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
        WHERE r.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          AND r.status IN ('preparing', 'starting', 'running', 'waiting')
          AND secret.thread_id = r.thread_id
          AND secret.run_id = r.run_id
          AND secret.status IN ('pending', 'running', 'waiting')
          AND secret.type = 'secret_request'
          AND secret.status = 'waiting'
          AND json_valid(secret.payload_json)
          AND ${displayJsonField("secret.payload_json", "$.secretStatus")} = 'pending'
        UNION ALL
        SELECT task.thread_id, 'paused_task', task.subagent_id, 'paused_task', task.updated_at, NULL
        FROM orchestration_v2_projection_subagents task
        WHERE task.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          AND task.origin = 'app_owned'
          AND task.status = 'paused'
      `;

  // Shared by single-thread and snapshot shell reads; outer callers own the span.
  const loadShellRowsWithForkSources = Effect.fnUntraced(function* (
    targetThreadRows: ReadonlyArray<ShellThreadRow>,
    includeSequence: boolean,
  ) {
    const targetThreadIds = new Set(targetThreadRows.map((row) => ThreadId.make(row.thread_id)));
    const rowsByThreadId = new Map(
      targetThreadRows.map((row) => [ThreadId.make(row.thread_id), row] as const),
    );
    const missingSourceIds = (rows: ReadonlyArray<ShellThreadRow>) => [
      ...new Set(
        rows.flatMap(({ forked_from_run_source_thread_id: sourceId }) =>
          isThreadId(sourceId) && !rowsByThreadId.has(sourceId) ? [sourceId] : [],
        ),
      ),
    ];
    // One read per fork generation, however many threads were forked.
    let sourceIds = missingSourceIds(targetThreadRows);
    while (sourceIds.length > 0) {
      const sources = yield* selectShellThreadRows(undefined, {
        threadIds: sourceIds,
        includeDeleted: true,
      });
      for (const source of sources) rowsByThreadId.set(ThreadId.make(source.thread_id), source);
      sourceIds = missingSourceIds(sources);
    }
    const threadRows = [...rowsByThreadId.values()];
    const threadIds = [...rowsByThreadId.keys()];
    const forkSourceIds = shellForkSourceIds(threadRows);
    const readForThreadIds = <A, E>(
      read: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<ReadonlyArray<A>, E>,
      ids: ReadonlyArray<ThreadId> = threadIds,
    ) => (ids.length === 0 ? Effect.succeed([] as ReadonlyArray<A>) : read(ids));
    const [
      runRows,
      itemCountRows,
      shellItemCountRows,
      sequenceRows,
      providerThreadRows,
      pendingTurnItemRows,
      activeSubagentCountRows,
      activeThreadWatchRows,
      pendingOperatorActionRows,
    ] = yield* Effect.all([
      readForThreadIds(selectShellRunRows, forkSourceIds),
      readForThreadIds(selectShellRunItemCounts, forkSourceIds),
      readForThreadIds(selectShellItemCounts),
      includeSequence
        ? sql<{ readonly snapshot_sequence: number | null }>`
            SELECT MAX(sequence) AS snapshot_sequence
            FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
          `
        : Effect.succeed([] as ReadonlyArray<{ readonly snapshot_sequence: number | null }>),
      readForThreadIds(selectShellProviderThreadRows),
      readForThreadIds((ids) =>
        selectShellPendingTurnItemRows(
          ids,
          threadRows.flatMap((row) =>
            row.active_run_id !== null && row.active_run_status === "running"
              ? [row.active_run_id]
              : [],
          ),
        ),
      ),
      readForThreadIds(selectShellActiveSubagentCounts),
      readForThreadIds(selectShellActiveThreadWatches),
      readForThreadIds(selectShellPendingOperatorActions),
    ]);
    return {
      targetThreadIds,
      threadRows,
      runRows,
      itemCountRows,
      shellItemCountRows,
      sequenceRows,
      providerThreadRows,
      pendingTurnItemRows,
      activeSubagentCountRows,
      activeThreadWatchRows,
      pendingOperatorActionRows,
    };
  });

  return {
    selectShellThreadRows,
    selectShellProviderThreadRows,
    selectShellPendingTurnItemRows,
    selectShellPendingOperatorActions,
    loadShellRowsWithForkSources,
  };
};

export type ShellQueries = ReturnType<typeof makeShellQueries>;
export type ShellRows = Effect.Success<ReturnType<ShellQueries["loadShellRowsWithForkSources"]>>;

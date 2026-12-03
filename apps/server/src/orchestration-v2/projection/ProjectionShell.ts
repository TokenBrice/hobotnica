import { threadErrorSummary } from "@hobotnica/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import type {
  OrchestrationV2PendingOperatorAction,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import { RunId, ThreadId, ProjectId, ProviderInstanceId } from "@hobotnica/contracts";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
} from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { normalizeProjectPathForComparison } from "@hobotnica/shared/path";
import { ProjectionStoreReadError, ProjectionStoreSetupError } from "./errors.ts";
import {
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type AgentAwarenessThread,
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type PayloadRow,
  type ProjectionSettlementCandidate,
  type ProjectionStoreV2Shape,
  type ProjectionThreadPullRequests,
  type SettlementThreadRow,
  type ShellItemCountRow,
  type ShellPendingOperatorActionRow,
  type ShellPendingTurnItemRow,
  type ShellRun,
  type ShellRunItemCountRow,
  type ShellRunRow,
  type ShellSnapshotOptions,
  type ShellThreadCountRow,
  type ShellThreadRow,
  type ShellThreadState,
  activeProviderGoalForShell,
  decodeEnvironmentId,
  decodeForkRunIds,
  decodeNullableTimestamp,
  decodeProjectId,
  decodeProviderThreadPayload,
  decodePullRequestThread,
  decodeRuntimeRequestPayload,
  decodeString,
  decodeThreadId,
  decodeThreadPayload,
  decodeTurnItemPayload,
  decodeValidShellRun,
  defaultOperatorActionSummary,
  encodeIdList,
  isThreadId,
  linkCardStillAsks,
  operatorActionSummaryForTurnItem,
  pendingRuntimeRequestSummary,
  providerInstanceHistoryForShell,
  secretRequestAsPendingInput,
  shellForkSourceIds,
  shellFromState,
  shellIndexLineage,
  shellStatusFromStoredRunStatus,
  sortAndCapPendingOperatorActions,
  visibleItemCountForShell,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import type { ProjectionTimeline } from "./ProjectionTimeline.ts";

type ProjectionShellDeps = ProjectionServices & ProjectionReads & ProjectionTimeline;

/** Thread shell rows, shell snapshots and active thread listings. */
export const makeProjectionShell = (ctx: ProjectionShellDeps) => {
  const {
    decodeHistoryTimestamp,
    displayJsonField,
    isIdleCompactionMessage,
    isSilentShellRun,
    isolateDisplayRow,
    presentedShellRunId,
    sql,
  } = ctx;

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
      familyOf,
      worktreePath,
      threadIds,
      listedOnly = false,
      includeDeleted = false,
    }: ShellSnapshotOptions & {
      readonly listedOnly?: boolean;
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
              (
                SELECT r.status
                -- Read active runs by status. Walking the ordinal index to skip this sort
                -- reads every run of a thread with none active.
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND NOT ${isSilentShellRun("r")}
                ORDER BY r.ordinal DESC, r.run_id DESC
                LIMIT 1
              ) AS activity_run_status,
              (
                -- Mirrors orchestrationV2RunWorkStartedAt.
                SELECT COALESCE(
                  ${displayJsonField("r.payload_json", "$.workStartedAt")},
                  ${displayJsonField("r.payload_json", "$.startedAt")},
                  r.requested_at
                )
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND NOT ${isSilentShellRun("r")}
                ORDER BY r.ordinal DESC, r.run_id DESC
                LIMIT 1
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
                -- Keep runs outermost so completed history is never scanned for a pending secret.
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                CROSS JOIN orchestration_v2_projection_turn_items secret
                  INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND secret.thread_id = t.thread_id AND secret.run_id = r.run_id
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
                AND NOT (
                  candidate.status = 'cancelled'
                  AND ${displayJsonField("candidate.payload_json", "$.startedAt")} IS NULL
                )
              -- latestExecutedRun: the run that ended last (runRanAfter).
              ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
                candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            ) AND blocked.status = 'failed'
            WHERE ${includeDeleted ? sql`1 = 1` : sql`t.deleted_at IS NULL`}${
              listedOnly
                ? sql` AND ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} IS NOT 'subagent'
                    AND ${displayJsonField("t.payload_json", "$.lineage.sideChat")} IS NOT 1
                    AND ${displayJsonField("t.payload_json", "$.lineage.workflowStep")} IS NOT 1`
                : sql``
            }${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}${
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
              familyOf === undefined
                ? sql``
                : sql` AND ${displayJsonField("t.payload_json", "$.lineage.rootThreadId")} = (
                    SELECT ${displayJsonField("member.payload_json", "$.lineage.rootThreadId")}
                    FROM orchestration_v2_projection_threads member
                    WHERE member.thread_id = ${familyOf}
                  )`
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
          ), 0) AS item_count,
          COALESCE((
            SELECT runless.item_count
            FROM orchestration_v2_projection_turn_item_counts runless
            WHERE runless.thread_id = totals.thread_id AND runless.run_key = ''
          ), 0) AS runless_item_count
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
        FROM orchestration_v2_projection_turn_items i
        WHERE i.run_id IN (SELECT value FROM json_each(${encodeIdList(activeRunIds)}))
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
          INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
        WHERE r.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          AND r.status IN ('preparing', 'starting', 'running', 'waiting')
          AND secret.thread_id = r.thread_id
          AND secret.run_id = r.run_id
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

  const pendingOperatorActionsByThreadIdFromRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<ShellPendingOperatorActionRow>,
  ) {
    const grouped = new Map<ThreadId, Array<OrchestrationV2PendingOperatorAction>>();
    for (const row of rows) {
      const threadId = ThreadId.make(row.thread_id);
      const item =
        row.item_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.item_payload_json).pipe(
              Effect.orElseSucceed(() => null),
            );
      const fallback = defaultOperatorActionSummary(row.kind, row.request_kind);
      const list = grouped.get(threadId) ?? [];
      list.push({
        kind: row.kind,
        id: row.action_id,
        summary: operatorActionSummaryForTurnItem(item, fallback),
        createdAt: row.created_at,
      });
      grouped.set(threadId, list);
    }
    const result = new Map<
      ThreadId,
      {
        readonly count: number;
        readonly actions: ReadonlyArray<OrchestrationV2PendingOperatorAction>;
      }
    >();
    for (const [threadId, list] of grouped) {
      result.set(threadId, sortAndCapPendingOperatorActions(list));
    }
    return result;
  });

  const shellThreadCountMap = (rows: ReadonlyArray<ShellThreadCountRow>) =>
    new Map(rows.map((row) => [ThreadId.make(row.thread_id), row.count] as const));

  const runMapsByThreadId = Effect.fn("ProjectionStore.runMapsByThreadId")(function* (input: {
    readonly runRows: ReadonlyArray<ShellRunRow>;
    readonly itemCountRows: ReadonlyArray<ShellRunItemCountRow>;
    readonly unreadableThreads?: Set<ThreadId>;
  }) {
    const runsByThreadId = new Map<ThreadId, Map<RunId, ShellRun>>();
    for (const row of input.runRows) {
      const threadId = ThreadId.make(row.thread_id);
      const decoded = decodeNullableTimestamp(row.rolled_back_at).pipe(
        Effect.map((rolledBackAt) => ({ ordinal: row.ordinal, rolledBackAt })),
      );
      const run =
        input.unreadableThreads === undefined
          ? yield* decoded
          : yield* isolateDisplayRow(decoded, { threadId, record: "shell run" });
      if (run === null) {
        input.unreadableThreads?.add(threadId);
        continue;
      }
      const runId = RunId.make(row.run_id);
      const existing = runsByThreadId.get(threadId) ?? new Map<RunId, ShellRun>();
      existing.set(runId, run);
      runsByThreadId.set(threadId, existing);
    }
    const itemCountsByThreadId = new Map<ThreadId, Map<RunId, number>>();
    for (const row of input.itemCountRows) {
      const threadId = ThreadId.make(row.thread_id);
      const runId = RunId.make(row.run_id);
      const existing = itemCountsByThreadId.get(threadId) ?? new Map<RunId, number>();
      existing.set(runId, row.item_count);
      itemCountsByThreadId.set(threadId, existing);
    }
    return { runsByThreadId, itemCountsByThreadId };
  });

  const shellItemCountMap = (rows: ReadonlyArray<ShellItemCountRow>) =>
    new Map(
      rows.map(
        (row) =>
          [
            ThreadId.make(row.thread_id),
            { itemCount: row.item_count, runlessItemCount: row.runless_item_count },
          ] as const,
      ),
    );

  const pendingBackgroundDataByThreadId = Effect.fn(
    "ProjectionStore.pendingBackgroundDataByThreadId",
  )(function* (input: {
    readonly providerThreadRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
    readonly pendingTurnItemRows: ReadonlyArray<ShellPendingTurnItemRow>;
    readonly unreadableThreads?: Set<ThreadId>;
  }) {
    const decode = <A>(
      effect: Effect.Effect<A, Schema.SchemaError>,
      threadId: string,
      record: string,
    ) =>
      input.unreadableThreads === undefined
        ? effect
        : isolateDisplayRow(effect, { threadId, record }).pipe(
            Effect.map((value) => {
              if (value === null && threadId.length > 0)
                input.unreadableThreads?.add(ThreadId.make(threadId));
              return value;
            }),
          );
    const providerThreadsByThreadId = new Map<
      ThreadId,
      Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
    >();
    for (const row of input.providerThreadRows) {
      const providerThread = yield* decode(
        decodeProviderThreadPayload(row.payload_json),
        row.thread_id,
        "shell provider thread",
      );
      if (providerThread === null) continue;
      const threadId =
        row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
      if (threadId === null) {
        continue;
      }
      const existing = providerThreadsByThreadId.get(threadId) ?? [];
      existing.push(providerThread);
      providerThreadsByThreadId.set(threadId, existing);
    }

    const pendingTurnItemsByThreadId = new Map<ThreadId, Array<OrchestrationV2TurnItem>>();
    for (const row of input.pendingTurnItemRows) {
      const threadId = ThreadId.make(row.thread_id);
      const item = yield* decode(
        decodeTurnItemPayload(row.payload_json),
        threadId,
        "shell turn item",
      );
      if (item === null) continue;
      const turnItem = {
        ...item,
        ...(row.owning_provider_instance_id === null
          ? {}
          : {
              owningProviderInstanceId: ProviderInstanceId.make(row.owning_provider_instance_id),
            }),
      };
      const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
      existing.push(turnItem);
      pendingTurnItemsByThreadId.set(threadId, existing);
    }

    return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
  });

  const getSettlementCandidates: ProjectionStoreV2Shape["getSettlementCandidates"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<SettlementThreadRow>`
            SELECT t.thread_id, t.payload_json,
              r.run_id AS latest_run_id,
              r.status AS latest_run_status,
              r.requested_at AS latest_run_requested_at,
              json_extract(r.payload_json, '$.startedAt') AS latest_run_started_at,
              r.completed_at AS latest_run_completed_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                  AND (
                    json_extract(message.payload_json, '$.createdBy') = 'user'
                    OR (
                      json_extract(message.payload_json, '$.createdBy') = 'agent'
                      AND json_extract(message.payload_json, '$.creationSource') = 'mcp'
                    )
                  )
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_resuming_message_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
                AND NOT ${isSilentShellRun("latest")}
              ORDER BY latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}
              AND json_extract(t.payload_json, '$.archivedAt') IS NULL
              AND json_extract(t.payload_json, '$.settledOverride') IS NULL
              AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
              AND (
                json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                OR NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_threads parent
                  WHERE parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
                    AND parent.deleted_at IS NULL
                    AND json_extract(parent.payload_json, '$.archivedAt') IS NULL
                    AND json_extract(parent.payload_json, '$.settledOverride') IS NOT 'settled'
                )
                -- A long-lived parent may never settle, so a child also settles once
                -- its own run has ended and its parent holds every result it produced. A
                -- provider-native child has no run of its own; its task record carries its state.
                OR (
                  (
                    r.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                    OR (
                      r.run_id IS NULL
                      AND EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_subagents task
                        WHERE task.child_thread_id = t.thread_id
                      )
                    )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents task
                    WHERE task.child_thread_id = t.thread_id
                      AND (
                        task.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
                        OR task.completion_delivery_state IN ('pending', 'claimed')
                      )
                  )
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs active
                WHERE active.thread_id = t.thread_id
                  AND active.status IN ('preparing', 'starting', 'running', 'waiting')
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id AND request.status = 'pending'
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                  -- linkCardStillAsks: once the user writes after the card, it stops asking.
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages message
                    WHERE message.thread_id = t.thread_id AND message.role = 'user'
                      AND json_extract(message.payload_json, '$.createdBy') = 'user'
                      AND NOT ${isIdleCompactionMessage("message")}
                      AND message.updated_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                  )
              )
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          if (rows.length === 0) return [];
          const threadIds = rows.map((row) => ThreadId.make(row.thread_id));
          const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
            yield* pendingBackgroundDataByThreadId({
              providerThreadRows: yield* selectShellProviderThreadRows(threadIds),
              pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds),
            });
          return yield* Effect.forEach(rows, (row) =>
            Effect.gen(function* () {
              const thread = yield* decodeThreadPayload(row.payload_json);
              const status = shellStatusFromStoredRunStatus(row.latest_run_status);
              const latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
              return {
                ...thread,
                autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
                status,
                latestRunId,
                latestRunRequestedAt:
                  row.latest_run_requested_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_requested_at),
                latestRunStartedAt:
                  row.latest_run_started_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_started_at),
                latestRunCompletedAt:
                  row.latest_run_completed_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_completed_at),
                latestUserMessageAt:
                  row.latest_user_message_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_user_message_at),
                latestResumingMessageAt:
                  row.latest_resuming_message_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_resuming_message_at),
                activityRunStatus: null,
                activityRunStartedAt: null,
                pendingRuntimeRequest: null,
                pendingBackgroundTasks: derivePendingBackgroundWork({
                  latestRun:
                    latestRunId === null || status === "idle"
                      ? null
                      : { id: latestRunId, ordinal: 0, status },
                  providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
                  turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
                  activeProviderThreadId: thread.activeProviderThreadId,
                  hasActiveRun: false,
                  pullRequests: thread.pullRequests,
                }),
              } satisfies ProjectionSettlementCandidate;
            }),
          );
        }),
      )
      .pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

  const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] =
    Effect.fn("ProjectionStore.getThreadsWithPullRequests")(
      function* (threadId, options) {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`}
            ${options?.includeArchived === true ? sql`` : sql`AND ${displayJsonField("payload_json", "$.archivedAt")} IS NULL`}
            AND CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.pullRequests') END > 0
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return yield* Effect.forEach(rows, (row) =>
          decodeThreadPayload(row.payload_json).pipe(
            Effect.map((thread): ProjectionThreadPullRequests => ({
              id: thread.id,
              projectId: thread.projectId,
              lineage: thread.lineage,
              settledOverride: thread.settledOverride,
              settledAt: thread.settledAt,
              pullRequests: thread.pullRequests ?? [],
            })),
          ),
        );
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const getThreadWorktreePaths: ProjectionStoreV2Shape["getThreadWorktreePaths"] = (options) =>
    sql<{ readonly thread_id: string; readonly worktree_path: string }>`
        SELECT thread_id, json_extract(payload_json, '$.worktreePath') AS worktree_path
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
          AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
      `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          threadId: ThreadId.make(row.thread_id),
          worktreePath: row.worktree_path,
        })),
      ),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const shellThreadStateFromRow =
    /* Runs once per shell row; the enclosing snapshot or thread read owns the span. */
    Effect.fnUntraced(function* (input: {
      readonly row: ShellThreadRow;
      readonly runsByThreadId: ReadonlyMap<ThreadId, Map<RunId, ShellRun>>;
      readonly itemCountsByThreadId: ReadonlyMap<ThreadId, Map<RunId, number>>;
      readonly shellItemCountsByThreadId: ReadonlyMap<
        ThreadId,
        { readonly itemCount: number; readonly runlessItemCount: number }
      >;
      readonly providerThreadsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >;
      readonly pendingTurnItemsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2TurnItem>
      >;
      readonly activeSubagentCountsByThreadId: ReadonlyMap<ThreadId, number>;
      readonly pendingOperatorActionsByThreadId: ReadonlyMap<
        ThreadId,
        {
          readonly count: number;
          readonly actions: ReadonlyArray<OrchestrationV2PendingOperatorAction>;
        }
      >;
    }) {
      const {
        row,
        runsByThreadId,
        itemCountsByThreadId,
        shellItemCountsByThreadId,
        providerThreadsByThreadId,
        pendingTurnItemsByThreadId,
        activeSubagentCountsByThreadId,
        pendingOperatorActionsByThreadId,
      } = input;
      const thread = yield* decodeThreadPayload(row.payload_json);
      const latestUserAuthoredMessageAt = yield* decodeNullableTimestamp(
        row.latest_user_authored_message_at,
      );
      const waitingCards = [
        row.pending_secret_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_secret_request_payload_json),
        row.pending_link_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_link_request_payload_json),
      ]
        .filter((item) => item !== null)
        .filter(
          (item) =>
            item.type !== "link_request" || linkCardStillAsks(item, latestUserAuthoredMessageAt),
        );
      let pendingRuntimeRequest =
        row.pending_request_payload_json !== null
          ? pendingRuntimeRequestSummary(
              yield* decodeRuntimeRequestPayload(row.pending_request_payload_json),
            )
          : null;
      if (
        (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") &&
        waitingCards.length > 0
      ) {
        const waitingCard = secretRequestAsPendingInput(
          waitingCards.toSorted(
            (left, right) =>
              DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
          )[0] ?? null,
        );
        if (
          waitingCard !== null &&
          (pendingRuntimeRequest === null ||
            DateTime.toEpochMillis(waitingCard.createdAt) >=
              DateTime.toEpochMillis(pendingRuntimeRequest.createdAt))
        ) {
          pendingRuntimeRequest = waitingCard;
        }
      }
      let terminalFailureItem =
        row.terminal_failure_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.terminal_failure_payload_json);
      let latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
      let latestRunStatus = shellStatusFromStoredRunStatus(row.latest_run_status);
      let latestRunRequestedAt = yield* decodeNullableTimestamp(row.latest_run_requested_at);
      let latestRunStartedAt = yield* decodeNullableTimestamp(row.latest_run_started_at);
      let latestRunCompletedAt = yield* decodeNullableTimestamp(row.latest_run_completed_at);
      let latestRunStopRequested = row.latest_run_stop_requested === 1;
      let latestRunBackgroundWake = row.latest_run_background_wake === 1;
      if (row.blocking_run_id !== null && row.blocking_failure_payload_json !== null) {
        const blockingFailure = yield* decodeTurnItemPayload(
          row.blocking_failure_payload_json,
        ).pipe(Effect.orElseSucceed(() => null));
        const blocksQueue =
          threadErrorSummary(
            blockingFailure?.type === "error" ? blockingFailure.failure : null,
            row.last_error,
          ).lastErrorClass === "usage_limit";
        if (blocksQueue && blockingFailure !== null) {
          terminalFailureItem = blockingFailure;
          latestRunId = RunId.make(row.blocking_run_id);
          latestRunStopRequested = row.blocking_run_stop_requested === 1;
          latestRunBackgroundWake = row.blocking_run_background_wake === 1;
          latestRunStatus = "failed";
          latestRunRequestedAt = yield* decodeNullableTimestamp(row.blocking_run_requested_at);
          latestRunStartedAt = yield* decodeNullableTimestamp(row.blocking_run_started_at);
          latestRunCompletedAt = yield* decodeNullableTimestamp(row.blocking_run_completed_at);
        }
      }
      const pendingBackgroundTasks = [
        ...derivePendingBackgroundWork({
          latestRun:
            latestRunId === null || latestRunStatus === "idle"
              ? null
              : {
                  id: latestRunId,
                  ordinal: 0,
                  status: latestRunStatus,
                },
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
          activeProviderThreadId: thread.activeProviderThreadId,
          hasActiveRun: row.active_run_id !== null,
          pullRequests: thread.pullRequests,
        }),
      ];
      return {
        thread,
        latestRunId,
        latestRunStatus,
        latestRunRequestedAt,
        latestRunStartedAt,
        latestRunCompletedAt,
        latestRunStopRequested,
        latestRunBackgroundWake,
        activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
        blockedOnThreadWait: deriveBlockedOnThreadWait({
          activeRun:
            row.active_run_id === null || row.active_run_status !== "running"
              ? null
              : { id: RunId.make(row.active_run_id), status: "running" },
          turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
        }),
        activityRunStartedAt: yield* decodeNullableTimestamp(row.activity_run_started_at),
        activityRunStatus:
          row.activity_run_status === "preparing" ||
          row.activity_run_status === "starting" ||
          row.activity_run_status === "running" ||
          row.activity_run_status === "waiting"
            ? row.activity_run_status
            : null,
        ...threadErrorSummary(
          terminalFailureItem?.type === "error" ? terminalFailureItem.failure : null,
          row.last_error,
        ),
        pendingRuntimeRequest,
        activeSubagentCount: activeSubagentCountsByThreadId.get(thread.id) ?? 0,
        pendingOperatorActionCount: pendingOperatorActionsByThreadId.get(thread.id)?.count ?? 0,
        pendingOperatorActions: pendingOperatorActionsByThreadId.get(thread.id)?.actions ?? [],
        latestUserMessageAt: yield* decodeNullableTimestamp(row.latest_user_message_at),
        latestUserAuthoredMessageAt,
        hasActionableProposedPlan: row.has_actionable_proposed_plan === 1,
        pendingBackgroundTasks,
        providerInstanceHistory: providerInstanceHistoryForShell({
          threadId: thread.id,
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
        }),
        goal: activeProviderGoalForShell(
          providerThreadsByThreadId.get(thread.id) ?? [],
          thread.activeProviderThreadId,
        ),
        itemCount: shellItemCountsByThreadId.get(thread.id)?.itemCount ?? 0,
        runlessItemCount: shellItemCountsByThreadId.get(thread.id)?.runlessItemCount ?? 0,
        updatedAt: thread.updatedAt,
        runsById: runsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
        inheritedRunIds:
          row.fork_run_ids_json === null
            ? null
            : new Set(yield* decodeForkRunIds(row.fork_run_ids_json)),
        itemCountByRunId: itemCountsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
      } satisfies ShellThreadState;
    });

  const shellSnapshotReadError = (cause: unknown) =>
    new ProjectionStoreReadError({ threadId: ThreadId.make("thread:shell"), cause });

  const readShellSnapshotRows = Effect.fn("ProjectionStore.readShellSnapshotRows")(function* (
    options: ShellSnapshotOptions | undefined,
  ) {
    const worktreeKey =
      options?.worktreePath === undefined
        ? undefined
        : normalizeProjectPathForComparison(options.worktreePath);
    // The path index cannot match a row whose stored worktree is unreadable.
    if (worktreeKey !== undefined && options?.isolateUnreadable !== true) {
      const [unclassified] = yield* sql<PayloadRow>`
          SELECT t.payload_json FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            ${options?.location === "active" ? sql`AND t.archived_at IS NULL` : sql``}
            ${options?.location === "archive" ? sql`AND t.archived_at IS NOT NULL` : sql``}
            ${options?.projectId === undefined ? sql`` : sql`AND t.project_id = ${options.projectId}`}
            ${options?.threadIds === undefined ? sql`` : sql`AND t.thread_id IN (SELECT value FROM json_each(${encodeIdList(options.threadIds)}))`}
            AND CASE WHEN json_valid(t.payload_json) THEN
              json_type(t.payload_json, '$.worktreePath') IN ('text', 'null')
                AND trim(${displayJsonField("t.payload_json", "$.worktreePath")}) IS NOT ''
            END IS NOT TRUE
          LIMIT 1
        `;
      if (unclassified !== undefined) yield* decodeThreadPayload(unclassified.payload_json);
    }
    const targetThreadRows = (yield* selectShellThreadRows(undefined, options)).filter(
      (row) =>
        worktreeKey === undefined ||
        (typeof row.worktree_path === "string" &&
          normalizeProjectPathForComparison(row.worktree_path) === worktreeKey),
    );
    const targetThreadIds = new Set(targetThreadRows.map((row) => ThreadId.make(row.thread_id)));
    const rowsByThreadId = new Map(
      targetThreadRows.map((row) => [ThreadId.make(row.thread_id), row] as const),
    );
    const pendingSourceIds = targetThreadRows.flatMap((row) =>
      isThreadId(row.forked_from_run_source_thread_id)
        ? [row.forked_from_run_source_thread_id]
        : [],
    );
    while (pendingSourceIds.length > 0) {
      const sourceId = pendingSourceIds.pop();
      if (sourceId === undefined || rowsByThreadId.has(sourceId)) continue;
      const source = (yield* selectShellThreadRows(sourceId, { includeDeleted: true }))[0];
      if (source === undefined) continue;
      rowsByThreadId.set(sourceId, source);
      if (isThreadId(source.forked_from_run_source_thread_id)) {
        pendingSourceIds.push(source.forked_from_run_source_thread_id);
      }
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
      pendingOperatorActionRows,
    ] = yield* Effect.all([
      readForThreadIds(selectShellRunRows, forkSourceIds),
      readForThreadIds(selectShellRunItemCounts, forkSourceIds),
      readForThreadIds(selectShellItemCounts),
      sql<{ readonly snapshot_sequence: number | null }>`
        SELECT MAX(sequence) AS snapshot_sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
      `,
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
      pendingOperatorActionRows,
    };
  });

  const decodeShellSnapshot = Effect.fn("ProjectionStore.decodeShellSnapshot")(function* (
    {
      targetThreadIds,
      threadRows,
      runRows,
      itemCountRows,
      shellItemCountRows,
      sequenceRows,
      providerThreadRows,
      pendingTurnItemRows,
      activeSubagentCountRows,
      pendingOperatorActionRows,
    }: Effect.Success<ReturnType<typeof readShellSnapshotRows>>,
    strict: boolean,
  ) {
    const unreadableThreads = strict ? undefined : new Set<ThreadId>();
    const { runsByThreadId, itemCountsByThreadId } = yield* runMapsByThreadId({
      runRows,
      itemCountRows,
      ...(unreadableThreads === undefined ? {} : { unreadableThreads }),
    });
    const shellItemCountsByThreadId = shellItemCountMap(shellItemCountRows);
    const activeSubagentCountsByThreadId = shellThreadCountMap(activeSubagentCountRows);
    const pendingOperatorActionsByThreadId =
      yield* pendingOperatorActionsByThreadIdFromRows(pendingOperatorActionRows);
    const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
      yield* pendingBackgroundDataByThreadId({
        providerThreadRows,
        pendingTurnItemRows,
        ...(unreadableThreads === undefined ? {} : { unreadableThreads }),
      });
    const states = (yield* Effect.forEach(threadRows, (row) => {
      if (unreadableThreads?.has(ThreadId.make(row.thread_id))) return Effect.succeed(null);
      const decoded = decodeValidShellRun(row.invalid_current_run_payload).pipe(
        Effect.andThen(
          shellThreadStateFromRow({
            row,
            runsByThreadId,
            itemCountsByThreadId,
            shellItemCountsByThreadId,
            providerThreadsByThreadId,
            pendingTurnItemsByThreadId,
            activeSubagentCountsByThreadId,
            pendingOperatorActionsByThreadId,
          }),
        ),
      );
      return strict
        ? decoded
        : isolateDisplayRow(decoded, {
            threadId: row.thread_id,
            record: "thread shell",
          });
    })).filter((state) => state !== null);
    const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));

    const shells = states
      .filter((state) => targetThreadIds.has(state.thread.id))
      .map((state) =>
        shellFromState({
          state,
          visibleItemCount: visibleItemCountForShell({
            threadId: state.thread.id,
            statesByThreadId,
          }),
        }),
      );

    return {
      schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
      snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0,
      threads: shells.filter((thread) => thread.archivedAt === null),
      archivedThreads: shells.filter((thread) => thread.archivedAt !== null),
    };
  }, Effect.mapError(shellSnapshotReadError));

  const readShellSnapshot: ProjectionStoreV2Shape["readShellSnapshot"] = (options) =>
    readShellSnapshotRows(options).pipe(
      Effect.mapError(shellSnapshotReadError),
      Effect.map((rows) => decodeShellSnapshot(rows, options?.isolateUnreadable !== true)),
    );

  const getPullRequestSnapshot: ProjectionStoreV2Shape["getPullRequestSnapshot"] = Effect.fn(
    "ProjectionStore.getPullRequestSnapshot",
  )(function* ({ threadId, unsettledOnly = false }) {
    const { rows, sequenceRows } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT t.payload_json FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL${
            threadId === undefined
              ? sql` AND t.archived_at IS NULL`
              : sql` AND t.thread_id = ${threadId}`
          }${
            unsettledOnly
              ? sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL
                AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`
              : sql``
          }
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
          SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        `;
        return { rows, sequenceRows };
      }),
    );
    // Decode after releasing the reader, keeping rows and sequence from the same transaction.
    const threads = yield* Effect.forEach(rows, (row) =>
      decodePullRequestThread(row.payload_json).pipe(
        Effect.map((thread) => ({ ...thread, pullRequests: threadPullRequestsOf(thread) })),
      ),
    );
    return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
  }, Effect.mapError(shellSnapshotReadError));

  const getAgentAwarenessSnapshot = Effect.fn("ProjectionStore.getAgentAwarenessSnapshot")(
    function* (threadId?: ThreadId) {
      const { threadRows, providerThreadRows, pendingTurnItemRows, sequenceRows } =
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const threadRows = yield* selectShellThreadRows(
              threadId,
              threadId === undefined ? { location: "active", listedOnly: true } : {},
            );
            const ids = threadRows.map((row) => ThreadId.make(row.thread_id));
            const providerThreadRows =
              ids.length === 0 ? [] : yield* selectShellProviderThreadRows(ids);
            const pendingTurnItemRows =
              ids.length === 0
                ? []
                : yield* selectShellPendingTurnItemRows(
                    ids,
                    threadRows.flatMap((row) =>
                      row.active_run_id !== null && row.active_run_status === "running"
                        ? [row.active_run_id]
                        : [],
                    ),
                  );
            const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
              SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
              WHERE application_event_version = 2 AND aggregate_kind = 'thread'
            `;
            return { threadRows, providerThreadRows, pendingTurnItemRows, sequenceRows };
          }),
        );
      const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
        yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });
      const threads = yield* Effect.forEach(threadRows, (row) =>
        shellThreadStateFromRow({
          row,
          // Awareness never consumes timeline counts or inherited fork history.
          runsByThreadId: new Map(),
          itemCountsByThreadId: new Map(),
          shellItemCountsByThreadId: new Map(),
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
          activeSubagentCountsByThreadId: new Map(),
          pendingOperatorActionsByThreadId: new Map(),
        }).pipe(
          Effect.map((state): AgentAwarenessThread => ({
            id: state.thread.id,
            projectId: state.thread.projectId,
            creationSource: state.thread.creationSource,
            archivedAt: state.thread.archivedAt,
            activeRunId: state.activeRunId,
            latestRunId: state.latestRunId,
            hasActionableProposedPlan: state.hasActionableProposedPlan,
            title: state.thread.title,
            lineage: state.thread.lineage,
            modelSelection: state.thread.modelSelection,
            settledOverride: state.thread.settledOverride,
            updatedAt: state.updatedAt,
            status: state.latestRunStatus,
            activityRunStatus: state.activityRunStatus,
            latestRunCompletedAt: state.latestRunCompletedAt,
            latestRunStopRequested: state.latestRunStopRequested,
            latestRunBackgroundWake: state.latestRunBackgroundWake,
            pendingRuntimeRequest: state.pendingRuntimeRequest,
            pendingBackgroundTasks: state.pendingBackgroundTasks,
          })),
        ),
      );
      return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
    },
    Effect.mapError(shellSnapshotReadError),
  );

  const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
    sql.withTransaction(readShellSnapshotRows(options)).pipe(
      Effect.mapError(shellSnapshotReadError),
      Effect.flatMap((rows) => decodeShellSnapshot(rows, options?.isolateUnreadable !== true)),
    );

  const listActiveSubagentThreadIds = Effect.fn("ProjectionStore.listActiveSubagentThreadIds")(
    function* () {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND ${displayJsonField("payload_json", "$.lineage.relationshipToParent")} = 'subagent'
      `;
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
    Effect.mapError(shellSnapshotReadError),
  );

  const countThreads = Effect.fn("ProjectionStore.countThreads")(function* () {
    const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
      `;
    return rows[0]?.count ?? 0;
  }, Effect.mapError(shellSnapshotReadError));

  // Migration 002 indexes these exact expressions, so the read takes them from the index instead
  // of parsing every active thread's payload. Changing one here needs a matching index change.
  const indexedField = (path: string, read: "json_extract" | "json_type" = "json_extract") =>
    sql.literal(`CASE WHEN json_valid(t.payload_json) THEN ${read}(t.payload_json, '${path}') END`);
  // The planner otherwise scans the whole (thread_id, type, status) index for this list.
  const PENDING_ITEMS_INDEX = sql.literal(
    "INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx",
  );
  const listActiveShellIndex = Effect.fn("ProjectionStore.listActiveShellIndex")(function* () {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: unknown;
      readonly root_thread_id: unknown;
      readonly side_chat: number | null;
      readonly workflow_step: number | null;
      readonly delegated_from_type: string | null;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
      readonly may_be_live: number;
      readonly has_remote_tasks: number;
    }>`
        SELECT
          t.thread_id,
          t.project_id,
          ${indexedField("$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${indexedField("$.lineage.parentThreadId")} AS parent_thread_id,
          ${indexedField("$.lineage.rootThreadId")} AS root_thread_id,
          ${indexedField("$.lineage.sideChat")} AS side_chat,
          ${indexedField("$.lineage.workflowStep")} AS workflow_step,
          ${indexedField("$.delegatedFrom", "json_type")} AS delegated_from_type,
          ${indexedField("$.settledOverride")} AS settled_override,
          ${indexedField("$.settledAt")} AS settled_at,
          -- A superset of isLiveSubagentShell: the sources of its run status, pending request,
          -- and pending background work. Each source is one list for the whole read, found
          -- through its partial index, so finished threads cost no lookups.
          (
            t.thread_id IN (
              SELECT r.thread_id FROM orchestration_v2_projection_runs r
              WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
            OR t.thread_id IN (
              SELECT request.thread_id FROM orchestration_v2_projection_runtime_requests request
              WHERE request.status = 'pending'
            )
            OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents task
              WHERE task.thread_id = t.thread_id AND task.origin = 'app_owned' AND task.status = 'paused'
            )
            -- Same predicates as the shell's pending item and link reads, for their partial indexes.
            OR t.thread_id IN (
              SELECT item.thread_id
              FROM orchestration_v2_projection_turn_items item ${PENDING_ITEMS_INDEX}
              WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
            )
            OR t.thread_id IN (
              SELECT link_request.thread_id FROM orchestration_v2_projection_turn_items link_request
              WHERE link_request.type = 'link_request' AND link_request.status = 'waiting'
            )
            OR t.thread_id IN (
              SELECT provider_thread.thread_id
              FROM orchestration_v2_projection_provider_threads provider_thread
              WHERE CASE WHEN json_valid(provider_thread.payload_json)
                THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                ELSE 0 END
            )
            -- Only a thread with a pull request link reads its payload. CASE, not AND: SQLite
            -- 3.50 evaluates both AND operands here.
            OR CASE WHEN ${indexedField("$.pullRequests[0]", "json_type")} IS NOT NULL
              THEN EXISTS (
                SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') link
                WHERE CASE WHEN link.type = 'object' THEN json_type(link.value, '$.watch') END IS NOT NULL
              )
              ELSE 0 END
          ) AS may_be_live,
          -- One list for the whole read, found through the child_thread_id index. A lookup per
          -- thread would parse the payload of every subagent row.
          t.thread_id IN (
            SELECT subagent.thread_id FROM orchestration_v2_projection_subagents subagent
            WHERE subagent.origin = 'app_owned'
              AND subagent.child_thread_id IS NULL
              AND CASE WHEN json_valid(subagent.payload_json)
                THEN json_type(subagent.payload_json, '$.remoteChild') = 'object' ELSE 0 END
          ) AS has_remote_tasks
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
        ORDER BY t.updated_at ASC, t.thread_id ASC
      `;
    return (yield* Effect.forEach(rows, (row) =>
      isolateDisplayRow(
        Effect.gen(function* () {
          const settledAt = yield* decodeNullableTimestamp(row.settled_at);
          return {
            id: yield* decodeThreadId(row.thread_id),
            projectId: yield* decodeProjectId(row.project_id),
            lineage: yield* shellIndexLineage(row),
            hasDelegatedFrom:
              row.delegated_from_type !== null && row.delegated_from_type !== "null",
            settledOverride:
              row.settled_override === "settled" || row.settled_override === "active"
                ? row.settled_override
                : null,
            settledAt,
            mayBeLive: row.may_be_live === 1,
            hasRemoteTasks: row.has_remote_tasks === 1,
          } satisfies ActiveShellIndexEntry;
        }),
        { threadId: row.thread_id, record: "shell index" },
      ),
    )).filter((row) => row !== null);
  }, Effect.mapError(shellSnapshotReadError));

  const listPendingOperatorActions = Effect.fn("ProjectionStore.listPendingOperatorActions")(
    function* (threadIds: ReadonlyArray<ThreadId>) {
      if (threadIds.length === 0) return [];
      const rows = yield* selectShellPendingOperatorActions(threadIds, false);
      return rows.map((row) => ({
        threadId: ThreadId.make(row.thread_id),
        kind: row.kind,
        id: row.action_id,
        createdAt: row.created_at,
      }));
    },
    Effect.mapError(shellSnapshotReadError),
  );

  const listActiveThreads = Effect.fn("ProjectionStore.listActiveThreads")(function* (
    projectId?: ProjectId,
  ) {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly title: string;
      readonly updated_at: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: unknown;
      readonly root_thread_id: unknown;
      readonly side_chat: number | null;
      readonly workflow_step: number | null;
      readonly delegated_from_environment_id: string | null;
      readonly delegated_from_thread_id: string | null;
      readonly delegated_from_title: string | null;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
    }>`
        SELECT
          t.thread_id,
          t.project_id,
          t.title,
          t.updated_at,
          ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${displayJsonField("t.payload_json", "$.lineage.parentThreadId")} AS parent_thread_id,
          ${displayJsonField("t.payload_json", "$.lineage.rootThreadId")} AS root_thread_id,
          ${displayJsonField("t.payload_json", "$.lineage.sideChat")} AS side_chat,
          ${displayJsonField("t.payload_json", "$.lineage.workflowStep")} AS workflow_step,
          ${displayJsonField("t.payload_json", "$.delegatedFrom.environmentId")} AS delegated_from_environment_id,
          ${displayJsonField("t.payload_json", "$.delegatedFrom.threadId")} AS delegated_from_thread_id,
          ${displayJsonField("t.payload_json", "$.delegatedFrom.title")} AS delegated_from_title,
          ${displayJsonField("t.payload_json", "$.settledOverride")} AS settled_override,
          ${displayJsonField("t.payload_json", "$.settledAt")} AS settled_at
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL${projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`}
      `;
    return (yield* Effect.forEach(rows, (row) =>
      isolateDisplayRow(
        Effect.gen(function* () {
          return {
            id: yield* decodeThreadId(row.thread_id),
            projectId: yield* decodeProjectId(row.project_id),
            title: row.title,
            lineage: yield* shellIndexLineage(row),
            ...(row.delegated_from_environment_id === null || row.delegated_from_thread_id === null
              ? {}
              : {
                  delegatedFrom: {
                    environmentId: yield* decodeEnvironmentId(row.delegated_from_environment_id),
                    threadId: yield* decodeThreadId(row.delegated_from_thread_id),
                    title: yield* decodeString(row.delegated_from_title ?? ""),
                  },
                }),
            settledOverride:
              row.settled_override === "settled" || row.settled_override === "active"
                ? row.settled_override
                : null,
            settledAt: yield* decodeNullableTimestamp(row.settled_at),
            updatedAt: yield* decodeHistoryTimestamp(row.updated_at),
          } satisfies ActiveThreadListEntry;
        }),
        { threadId: row.thread_id, record: "active thread" },
      ),
    )).filter((row) => row !== null);
  }, Effect.mapError(shellSnapshotReadError));

  const getThreadLinkMetadata = Effect.fn("ProjectionStore.getThreadLinkMetadata")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return {};
    const rows = yield* sql<{
      readonly thread_id: ThreadId;
      readonly title: string;
      readonly project_id: ProjectId;
    }>`
        SELECT thread_id, title, project_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
    return Object.fromEntries(
      rows.map((row) => [row.thread_id, { title: row.title, projectId: row.project_id }]),
    );
  }, Effect.mapError(shellSnapshotReadError));

  const getThreadTitles = Effect.fn("ProjectionStore.getThreadTitles")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return {};
    const rows = yield* sql<{ readonly thread_id: ThreadId; readonly title: string }>`
        SELECT thread_id, title
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
    return Object.fromEntries(rows.map((row) => [row.thread_id, row.title]));
  }, Effect.mapError(shellSnapshotReadError));

  const listOlderSettledThreads: ProjectionStoreV2Shape["listOlderSettledThreads"] = Effect.fn(
    "ProjectionStore.listOlderSettledThreads",
  )(function* ({ before, projectIds, limit }) {
    // ISO strings in one format, so string order is time order.
    const older = sql`
        SELECT t.thread_id, t.project_id,
          ${displayJsonField("t.payload_json", "$.settledAt")} AS settled_at
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND t.archived_at IS NULL
          AND ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} IS NOT 'subagent'
          AND ${displayJsonField("t.payload_json", "$.lineage.sideChat")} IS NOT 1
          AND ${displayJsonField("t.payload_json", "$.lineage.workflowStep")} IS NOT 1
          AND ${displayJsonField("t.payload_json", "$.delegatedFrom")} IS NULL
          AND ${displayJsonField("t.payload_json", "$.settledOverride")} = 'settled'
          AND typeof(${displayJsonField("t.payload_json", "$.settledAt")}) = 'text'
          AND julianday(${displayJsonField("t.payload_json", "$.settledAt")}) IS NOT NULL${
            projectIds === undefined ? sql`` : sql` AND t.project_id IN ${sql.in(projectIds)}`
          }
      `;
    const belowCursor =
      before.threadId === undefined
        ? sql`older.settled_at < ${before.settledAt}`
        : sql`older.settled_at <= ${before.settledAt}
              AND (older.settled_at < ${before.settledAt} OR older.thread_id > ${before.threadId})`;
    const pageRows =
      limit === 0
        ? []
        : yield* sql<{ readonly thread_id: string; readonly settled_at: string }>`
              WITH older AS (${older})
              SELECT older.thread_id, older.settled_at FROM older
              WHERE ${belowCursor}
              ORDER BY older.settled_at DESC, older.thread_id ASC
              LIMIT ${limit}
            `;
    const countRows =
      limit !== 0
        ? []
        : yield* sql<{ readonly project_id: string; readonly count: number }>`
              WITH older AS (${older})
              SELECT older.project_id, COUNT(*) AS count FROM older
              WHERE ${belowCursor}
              GROUP BY older.project_id
            `;
    const lastScannedRow = pageRows.length === limit ? pageRows.at(-1) : undefined;
    const nextCursor =
      lastScannedRow === undefined
        ? null
        : yield* isolateDisplayRow(
            Effect.gen(function* () {
              yield* decodeHistoryTimestamp(lastScannedRow.settled_at);
              return {
                settledAt: lastScannedRow.settled_at,
                threadId: yield* decodeThreadId(lastScannedRow.thread_id),
              };
            }),
            { threadId: lastScannedRow.thread_id, record: "older settled cursor" },
          );
    return {
      nextCursor,
      threadIds: pageRows.map((row) => ThreadId.make(row.thread_id)),
      counts: countRows.map((row) => ({
        projectId: ProjectId.make(row.project_id),
        count: row.count,
      })),
    };
  }, Effect.mapError(shellSnapshotReadError));

  const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rowsByThreadId = new Map<ThreadId, ShellThreadRow>();
          const pending: Array<ThreadId> = [threadId];
          while (pending.length > 0) {
            const nextId = pending.pop();
            if (nextId === undefined || rowsByThreadId.has(nextId)) {
              continue;
            }
            const rows = yield* selectShellThreadRows(nextId, {
              includeDeleted: nextId !== threadId,
            });
            const row = rows[0];
            if (row === undefined) {
              continue;
            }
            rowsByThreadId.set(nextId, row);
            if (isThreadId(row.forked_from_run_source_thread_id)) {
              pending.push(row.forked_from_run_source_thread_id);
            }
          }
          if (!rowsByThreadId.has(threadId)) {
            return null;
          }

          const threadIds = [...rowsByThreadId.keys()];
          const forkSourceIds = shellForkSourceIds([...rowsByThreadId.values()]);
          const [
            runRows,
            itemCountRows,
            shellItemCountRows,
            providerThreadRows,
            pendingTurnItemRows,
            activeSubagentCountRows,
            pendingOperatorActionRows,
          ] = yield* Effect.all([
            forkSourceIds.length === 0
              ? Effect.succeed([] as ReadonlyArray<ShellRunRow>)
              : selectShellRunRows(forkSourceIds),
            forkSourceIds.length === 0
              ? Effect.succeed([] as ReadonlyArray<ShellRunItemCountRow>)
              : selectShellRunItemCounts(forkSourceIds),
            selectShellItemCounts(threadIds),
            selectShellProviderThreadRows(threadIds),
            selectShellPendingTurnItemRows(
              threadIds,
              [...rowsByThreadId.values()].flatMap((row) =>
                row.active_run_id !== null && row.active_run_status === "running"
                  ? [row.active_run_id]
                  : [],
              ),
            ),
            selectShellActiveSubagentCounts(threadIds),
            selectShellPendingOperatorActions(threadIds),
          ]);
          const { runsByThreadId, itemCountsByThreadId } = yield* runMapsByThreadId({
            runRows,
            itemCountRows,
          });
          const shellItemCountsByThreadId = shellItemCountMap(shellItemCountRows);
          const activeSubagentCountsByThreadId = shellThreadCountMap(activeSubagentCountRows);
          const pendingOperatorActionsByThreadId =
            yield* pendingOperatorActionsByThreadIdFromRows(pendingOperatorActionRows);
          const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
            yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });

          const states = yield* Effect.forEach([...rowsByThreadId.values()], (row) =>
            shellThreadStateFromRow({
              row,
              runsByThreadId,
              itemCountsByThreadId,
              shellItemCountsByThreadId,
              providerThreadsByThreadId,
              pendingTurnItemsByThreadId,
              activeSubagentCountsByThreadId,
              pendingOperatorActionsByThreadId,
            }),
          );
          const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));
          const state = statesByThreadId.get(threadId);
          if (state === undefined) {
            return null;
          }
          return shellFromState({
            state,
            visibleItemCount: visibleItemCountForShell({ threadId, statesByThreadId }),
          });
        }),
      )
      .pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

  return {
    getSettlementCandidates,
    getThreadsWithPullRequests,
    getThreadWorktreePaths,
    readShellSnapshot,
    getPullRequestSnapshot,
    getAgentAwarenessSnapshot,
    getShellSnapshot,
    listActiveSubagentThreadIds,
    countThreads,
    listActiveShellIndex,
    listPendingOperatorActions,
    listActiveThreads,
    getThreadLinkMetadata,
    getThreadTitles,
    listOlderSettledThreads,
    getThreadShell,
  };
};

export type ProjectionShell = ReturnType<typeof makeProjectionShell>;

import { readDelegatedForkSegments, sanitizeDelegatedItem } from "../ContextHandoffService.ts";
import { cancelledBeforeStart } from "../RestartBackgroundNote.ts";
import { unsentManualContinuationSource } from "@hobotnica/shared/orchestrationV2ManualContinuation";
import { runRanAfter, threadErrorSummary } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  anchorsModelSwitch,
  isModelSwitchCandidate,
  isShownUserMessageItem,
} from "../modelSwitch.ts";
import {
  extractEffortFromModelSelection,
  planProgressFromSteps,
  tokenUsageFromProviderTurn,
  truncateBoundedText,
} from "../subagentDiagnostics.ts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import {
  IDLE_COMPACTION_TEXT,
  SUBAGENT_FAILURE_CLASS_MAX_CHARS,
  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
  RunId,
  MessageId,
  ThreadId,
  TurnItemId,
  NodeId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { readRunLedger } from "../RunLedger.ts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import { MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import { threadHtmlRenderAttachmentIds } from "../../attachmentStore.ts";
import { DELEGATED_TASK_MESSAGE_CONDITION } from "../delegatedTaskMessage.ts";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "../deferredCommandMessage.ts";
import {
  isThreadHistoryUserTurn,
  THREAD_HISTORY_MAX_RAW_TURNS,
  DEFERRED_WORK_ITEM_TYPES,
  encodeThreadHistoryCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "../threadHistoryPaging.ts";
import { routineSpan } from "@hobotnica/shared/observability";
import {
  ProjectionStoreReadError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  PROMPT_NARROWING_BLOCKING_FILTERS,
  type PayloadRow,
  type ProjectionLimitRecoveryCandidate,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionRecoveryKind,
  type ProjectionRuntimeRecoveryState,
  type ProjectionStoreV2Shape,
  type ProjectionWindow,
  ProviderBatchProjectionState,
  type ScopedPayloadRow,
  type ThreadSubagentPageRow,
  type TimelineIndexItem,
  type TimelineIndexRow,
  activeLocalTurnItems,
  booleanInt,
  buildVisibleTurnItems,
  decodeCheckpointContext,
  decodeCheckpointScopePayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
  decodeForkRunIds,
  decodeMessagePayload,
  decodeNodePayload,
  decodePlanJson,
  decodeProviderSessionPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeRows,
  decodeRunAttemptPayload,
  decodeRunPayload,
  decodeRuntimeRequestPayload,
  decodeSubagentPayload,
  decodeThreadPayload,
  decodeTurnItemPayload,
  encodeForkRunIds,
  encodeIdList,
  encodeNodePayload,
  encodeTimelineSources,
  inheritedRunFork,
  inheritedVisibleTurnItemsFromLocalItems,
  inheritsForkConversation,
  isMessageId,
  localVisibleTurnItems,
  matchesNothing,
  nullableStringField,
  parseEncodedPayload,
  renumberVisibleTurnItems,
  sortMessagesByTurnItemOrder,
  withLocalVisibleTurnItems,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";

type ProjectionReadsDeps = ProjectionServices;

/** Projection record, recovery and control reads. */
export const makeProjectionReads = (ctx: ProjectionReadsDeps) => {
  const { sql } = ctx;

  const displayJsonField = (column: string, path: string) =>
    sql.literal(`CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`);

  const unreadableRowWarnings = new Set<string>();
  function isolateDisplayRow<A>(
    read: Effect.Effect<A, Schema.SchemaError>,
    row: {
      readonly threadId: string;
      readonly itemId?: string;
      readonly record: string;
    },
  ): Effect.Effect<A | null> {
    return read.pipe(
      Effect.catch((error) => {
        const key = JSON.stringify([row.record, row.threadId, row.itemId]);
        if (unreadableRowWarnings.has(key)) return Effect.succeed(null);
        if (unreadableRowWarnings.size >= 1_024) {
          const oldest = unreadableRowWarnings.values().next();
          if (!oldest.done) unreadableRowWarnings.delete(oldest.value);
        }
        unreadableRowWarnings.add(key);
        return Effect.logWarning("Skipping unreadable projection row", {
          ...row,
          error: error.issue._tag,
        }).pipe(Effect.as(null));
      }),
    );
  }

  // SQLite uses the partial conversation index of migration 082 only for this exact predicate.
  const CONVERSATION_INDEX_EXCLUDED_TYPES = sql.literal(
    `(${DEFERRED_WORK_ITEM_TYPES.map((type) => `'${type}'`).join(", ")})`,
  );

  // Other node indexes also start with thread_id. Without this hint SQLite reads a thread's live
  // nodes through one of them and fetches every node of the thread to check its status. The
  // query must filter on the same status list as the index of migration 060.
  const LIVE_NODES_INDEX = sql.literal("INDEXED BY orchestration_v2_projection_nodes_live_idx");

  // An ended task whose completion was acknowledged, delivered or disposed, outside an active run.
  const settledSubagent = (row: Statement.Fragment) => sql`(
      ${row}.status IN ('completed', 'failed', 'cancelled', 'interrupted', 'rolled_back')
      AND COALESCE(${row}.completion_delivery_state, '') IN ('acknowledged', 'delivered', 'disposed')
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS run
          INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE run.run_id = ${row}.run_id
          AND run.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
      )
    )`;

  // The settled index holds every column the check reads, so the settled tasks are dropped
  // there and their rows, each with a full prompt, stay unread.
  const unsettledSubagentRowids = (threadId: ThreadId) => sql`
      SELECT candidate.rowid
      FROM orchestration_v2_projection_subagents AS candidate
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE candidate.thread_id = ${threadId}
        AND NOT ${settledSubagent(sql`candidate`)}
    `;

  // A todo list is never closed when its run ends, so a long thread holds an active one per
  // old run. Counting those as live work drags each run's nodes and subagents into every window.
  const todoListOfSettledRun = (row: Statement.Fragment) => sql`(
      ${row}.kind = 'todo_list' AND ${row}.run_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS todo_run
          INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE todo_run.run_id = ${row}.run_id
          AND todo_run.status IN ('queued','preparing','starting','running','waiting')
      ))`;

  // Start from the few owned provider threads; a thread can have a large settled node history.
  const nodesOwningProviderThreads = (threadId: ThreadId) => sql`
      SELECT owner.node_id
      FROM orchestration_v2_projection_provider_threads AS owned
        INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
      CROSS JOIN orchestration_v2_projection_nodes AS owner
        ON owner.node_id = owned.owner_node_id
      WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
    `;

  // Share selection so counting discarded ancestry preserves payload-read positions.
  const retainedWindowRows = Effect.fn("ProjectionStore.retainedWindowRows")(function* (
    threadId: ThreadId,
    window: ProjectionWindow,
  ) {
    const eligible = sql`
                WITH eligible AS NOT MATERIALIZED (
                  SELECT item.rowid AS item_rowid, item.payload_json, item.ordinal, item.turn_item_id,
                    item.run_id, item.node_id, item.type, item.status, item.inline_work_output,
                    run.status AS run_status,
                    attempt.attempt_id, attempt.status AS attempt_status
                  FROM orchestration_v2_projection_turn_items AS item
                  LEFT JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = item.run_id
                  LEFT JOIN orchestration_v2_projection_nodes AS node
                    ON ${window.deferWork ? 1 : 0} = 1 AND node.node_id = item.node_id
                  LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
                    ON ${window.deferWork ? 1 : 0} = 1 AND attempt.attempt_id = (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
                      ORDER BY attempt_ordinal DESC LIMIT 1
                    )
                  WHERE item.thread_id = ${threadId}
                    AND item.ordinal <= COALESCE(
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${threadId}
                          AND turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    -- The fork cutoff below filters rewound runs; undelivered queued input stays hidden.
                    AND (
                      ${window.requiredRunId ?? null} IS NOT NULL
                      OR run.status IS NULL
                      OR run.status <> 'rolled_back'
                    )
                    AND NOT (
                      item.type = 'user_message'
                      AND (
                        COALESCE(run.status IN ('queued', 'cancelled'), 0)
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
                      AND ${displayJsonField("item.payload_json", "$.inputIntent")} = 'queued_turn'
                      AND (run.status = 'queued' OR ${displayJsonField("run.payload_json", "$.startedAt")} IS NULL)
                    )
                    AND (
                      ${window.requiredRunId ?? null} IS NULL
                      OR (
                        item.run_id IS NULL
                        AND EXISTS (
                          SELECT 1
                          FROM orchestration_v2_projection_threads AS source_thread
                          WHERE source_thread.thread_id = item.thread_id
                            AND ${displayJsonField("source_thread.payload_json", "$.historyOrigin")} = 'v1_import'
                        )
                      )
                      OR run.run_id IN (SELECT value FROM json_each(${window.forkRunIdsJson ?? "[]"}))
                    )
                    AND NOT (
                      item.type = 'run_interrupt_result'
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_run_attempts AS attempt
                        WHERE attempt.run_id = item.run_id
                          AND attempt.root_node_id = item.node_id
                          AND attempt.status = 'superseded'
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS request
                        WHERE request.thread_id = item.thread_id
                          AND request.run_id = item.run_id
                          AND request.type = 'run_interrupt_request'
                      )
                    )
                )`;
    // Resolve anchors separately: repeated CTE expansion exceeds SQLite's subquery limit.
    const anchors = yield* sql<{ readonly ordinal: number; readonly latest: number | null }>`
                ${eligible}, run_starts AS (
                  -- A wake (PR watch, task completion) starts its run with a
                  -- notification instead of a user message. Read the first
                  -- input of each run, newest run first, and add the
                  -- notifications to the user-message turn starts. A run
                  -- without an eligible first input (queued, rolled back) is
                  -- skipped, so it cannot hide older turns. CROSS JOIN keeps
                  -- the runs as the outer loop, and each probe reads only the
                  -- first rows of a run.
                  SELECT start.ordinal, start.type
                  FROM orchestration_v2_projection_runs AS recent_run
                  CROSS JOIN eligible AS start ON start.item_rowid = (
                    SELECT first_input.rowid
                    FROM orchestration_v2_projection_turn_items AS first_input
                    WHERE first_input.run_id = recent_run.run_id
                      AND first_input.type IN ('user_message', 'notification')
                    ORDER BY first_input.ordinal
                    LIMIT 1
                  )
                  WHERE recent_run.thread_id = ${threadId}
                    AND recent_run.ordinal <= COALESCE(
                      (
                        SELECT anchor_run.ordinal
                        FROM orchestration_v2_projection_turn_items AS anchor_item
                        JOIN orchestration_v2_projection_runs AS anchor_run
                          ON anchor_run.run_id = anchor_item.run_id
                        WHERE anchor_item.thread_id = ${threadId}
                          AND anchor_item.turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    AND ${window.userTurnLimit ?? null} IS NOT NULL
                  ORDER BY recent_run.ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), turn_anchors AS (
                  SELECT ordinal, payload_json
                  FROM (
                    SELECT ordinal, payload_json
                    FROM eligible
                    WHERE type = 'user_message'
                      AND ${displayJsonField("payload_json", "$.inputIntent")} IN ('turn_start', 'queued_turn')
                      AND ${window.userTurnLimit ?? null} IS NOT NULL
                    ORDER BY ordinal DESC
                    LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                  )
                  UNION ALL
                  SELECT ordinal, NULL FROM run_starts WHERE type = 'notification'
                  ORDER BY ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), user_anchors AS (
                  SELECT ordinal
                  FROM turn_anchors
                  WHERE ${displayJsonField("payload_json", "$.createdBy")} = 'user'
                  ORDER BY ordinal DESC
                  LIMIT ${(window.userTurnLimit ?? 0) + 2}
                ), boundary AS (
                  SELECT CASE
                    WHEN COUNT(*) >= ${(window.userTurnLimit ?? 0) + 2} THEN MIN(ordinal)
                    WHEN (SELECT COUNT(*) FROM turn_anchors) >= ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                      THEN (SELECT MIN(ordinal) FROM turn_anchors)
                    ELSE 0
                  END AS ordinal
                  FROM user_anchors
                )
                SELECT ordinal, (SELECT MAX(ordinal) FROM user_anchors) AS latest FROM boundary
              `;
    const boundary = anchors[0]!;
    // Folding needs whole segments, so the window would walk every item since the boundary.
    // It stays above the newest `tailRows` rows that are sure to keep their own row. Start at
    // the latest segment start of each run that reaches that point, clamped to it so runless
    // rows below stay in the scan.
    const tailRows = Math.max(window.rowLimit, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
    // The newest rows sure to keep their own row: conversation rows, and every row of the
    // running run, which folds nothing. More of them than a whole turn may hold means the
    // window pages from inside the newest turn with the row limit, so the tail shrinks to
    // that limit. A turn of thousands of rows is then not walked to return the newest few.
    const tailWorkStart = sql<{
      readonly ordinal: number | null;
      readonly long_turn: number;
    }>`
                ${eligible}, live_run AS (
                  -- The oldest live run is the one at work; queued runs follow it.
                  SELECT live.run_id FROM orchestration_v2_projection_runs AS live
                  WHERE live.thread_id = ${threadId}
                    AND live.status IN ('queued','preparing','starting','running','waiting')
                    AND ${window.requiredRunId ?? null} IS NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_run_attempts
                      WHERE run_id = live.run_id AND status = 'superseded'
                    )
                  ORDER BY +live.ordinal ASC LIMIT 1
                ), visible_tail AS (
                  SELECT ordinal FROM (
                    SELECT ordinal FROM eligible
                    WHERE ordinal >= ${boundary.ordinal}
                      AND type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
                    ORDER BY ordinal DESC
                    LIMIT ${tailRows}
                  )
                  UNION
                  SELECT ordinal FROM (
                    SELECT live_item.ordinal
                    FROM orchestration_v2_projection_turn_items AS live_item
                    -- The unary plus keeps this on the run index, whose ordinal order ends
                    -- the walk at the limit.
                    WHERE live_item.run_id = (SELECT run_id FROM live_run)
                      AND +live_item.thread_id = ${threadId}
                      AND live_item.ordinal >= ${boundary.ordinal}
                      AND live_item.ordinal <= COALESCE(
                        (
                          SELECT ordinal FROM orchestration_v2_projection_turn_items
                          WHERE thread_id = ${threadId}
                            AND turn_item_id = ${window.anchorItemId ?? null}
                          LIMIT 1
                        ),
                        9223372036854775807
                      )
                    ORDER BY live_item.ordinal DESC
                    LIMIT ${tailRows}
                  )
                  ORDER BY ordinal DESC
                  LIMIT ${tailRows}
                ), turn AS (
                  SELECT (
                    SELECT COUNT(*) FROM visible_tail WHERE ordinal >= ${boundary.latest}
                  ) > ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems} AS long_turn
                ), tail AS (
                  SELECT visible_tail.ordinal FROM visible_tail
                  ORDER BY visible_tail.ordinal DESC
                  LIMIT 1 OFFSET (
                    SELECT MAX(CASE WHEN long_turn THEN ${window.rowLimit} ELSE ${tailRows} END, 1) - 1
                    FROM turn
                  )
                ), tail_runs AS (
                  SELECT DISTINCT item.run_id
                  FROM tail CROSS JOIN eligible AS item
                  WHERE item.ordinal >= tail.ordinal AND item.run_id IS NOT NULL
                )
                SELECT MIN(MIN(CASE
                  -- Only a completed run or a superseded attempt folds work, and folding is
                  -- what needs the whole segment. Any other run keeps every row.
                  WHEN (
                    SELECT status FROM orchestration_v2_projection_runs
                    WHERE run_id = tail_runs.run_id
                  ) IS NOT 'completed' AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_run_attempts
                    WHERE run_id = tail_runs.run_id AND status = 'superseded'
                  ) THEN tail.ordinal
                  ELSE COALESCE(
                    (
                      SELECT start.ordinal FROM eligible AS start
                      WHERE start.run_id = tail_runs.run_id AND start.type = 'user_message'
                        AND start.ordinal <= tail.ordinal
                      ORDER BY start.ordinal DESC LIMIT 1
                    ),
                    (
                      SELECT MIN(first.ordinal) FROM orchestration_v2_projection_turn_items AS first
                      WHERE first.thread_id = ${threadId} AND first.run_id = tail_runs.run_id
                    ),
                    tail.ordinal
                  )
                END, tail.ordinal)) AS ordinal, (SELECT long_turn FROM turn) AS long_turn
                FROM tail LEFT JOIN tail_runs
              `;
    // A negative or fractional limit makes SQLite's LIMIT disagree with `tailRows`; keep the old start.
    const tail =
      window.deferWork === true &&
      boundary.latest !== null &&
      Number.isSafeInteger(window.rowLimit) &&
      window.rowLimit >= 0
        ? (yield* tailWorkStart)[0]
        : undefined;
    const longTurn = tail?.long_turn === 1;
    const workStart = Math.max(boundary.ordinal, tail?.ordinal ?? 0);
    return sql`
                ${eligible}, blocked_runs AS MATERIALIZED (
                  SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId} AND run_id IS NOT NULL
                    AND ${window.deferWork ? 1 : 0} = 1
                    -- Only a run that can fold asks whether it is blocked. A live run cannot,
                    -- and this check would read every row it ever wrote.
                    AND run_id IN (
                      SELECT run_id FROM eligible
                      WHERE ordinal >= ${workStart} AND run_id IS NOT NULL
                        AND (run_status = 'completed' OR attempt_status = 'superseded')
                    )
                    AND (type IN ('run_interrupt_request', 'run_interrupt_result')
                      OR (type = 'error' AND status = 'failed' AND parent_item_id IS NULL))
                ), work_segments AS (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type, attempt_id,
                    MAX(CASE WHEN type = 'user_message' THEN ordinal ELSE 0 END)
                      OVER (PARTITION BY run_id ORDER BY ordinal) AS segment,
                    CASE WHEN status = 'completed' AND (run_status = 'completed' OR attempt_status = 'superseded')
                      AND type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                      AND inline_work_output = 0
                      AND run_id NOT IN (SELECT run_id FROM blocked_runs)
                      THEN 1 ELSE 0 END AS can_defer
                  FROM eligible AS item
                  WHERE ${window.deferWork ? 1 : 0} = 1
                    AND ${boundary.latest === null ? 0 : 1} = 1
                    AND ordinal >= ${workStart}
                ), deferred_work AS (
                  SELECT run_id, segment, attempt_id, MIN(ordinal) AS first_ordinal,
                    MAX(ordinal) AS last_ordinal, COUNT(*) AS item_count
                  FROM work_segments WHERE can_defer = 1
                  GROUP BY run_id, segment, attempt_id HAVING COUNT(*) > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                ), window_items AS NOT MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM eligible WHERE ${window.deferWork ? 1 : 0} = 0
                    OR ${boundary.latest === null ? 1 : 0} = 1
                  UNION ALL
                  SELECT item.item_rowid, item.ordinal, item.turn_item_id, item.run_id, item.type
                  FROM work_segments item LEFT JOIN deferred_work deferred
                    ON deferred.run_id = item.run_id AND deferred.segment = item.segment
                    AND deferred.attempt_id IS item.attempt_id
                  WHERE item.can_defer = 0 OR deferred.run_id IS NULL OR item.ordinal = deferred.first_ordinal
                ), latest_user_turn AS (
                  -- Mirrors selectOlderTimelinePage: whole turns while the
                  -- newest user turn fits the turn row budget, otherwise the
                  -- window pages from inside that turn with the row limit.
                  SELECT COUNT(*) AS row_count
                  FROM (
                    SELECT 1
                    FROM window_items
                    WHERE ordinal >= ${boundary.latest}
                    LIMIT ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1}
                  )
                ), selected AS (
                  -- Choose and sort rows by ID, then fetch payloads in that
                  -- order. A turn window can hold megabytes of tool output, and
                  -- carrying it through the union and sort cost about a second.
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM window_items
                  WHERE ordinal >= ${boundary.ordinal}
                  ORDER BY ordinal DESC, turn_item_id DESC
                  -- Every LIMIT here and in latest_user_turn must stay <= tailRows, or rows below workStart go missing.
                  LIMIT CASE
                    WHEN ${window.rowLimit} = 0 THEN 0
                    WHEN ${longTurn ? 1 : 0} = 1 THEN ${window.rowLimit}
                    WHEN (SELECT row_count FROM latest_user_turn)
                      BETWEEN 1 AND ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems}
                      THEN ${THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT}
                    ELSE ${window.rowLimit}
                  END
                ), retained AS MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id FROM selected
                  UNION
                  SELECT request.rowid AS item_rowid, request.ordinal, request.turn_item_id
                  FROM orchestration_v2_projection_turn_items AS request
                  WHERE request.run_id IN (
                      SELECT run_id FROM selected
                      WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
                    )
                    AND request.type = 'run_interrupt_request'
                  UNION
                  SELECT latest.item_rowid, latest.ordinal, latest.turn_item_id
                  FROM (
                    SELECT rowid AS item_rowid, ordinal, turn_item_id
                    FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId}
                      AND ${window.anchorItemId ?? null} IS NULL
                      AND ${window.requiredRunId ?? null} IS NULL
                    ORDER BY ordinal DESC, turn_item_id DESC
                    LIMIT 1
                  ) AS latest
                  ORDER BY ordinal ASC, turn_item_id ASC
                )
              `;
  });

  const turnItemMatch = (threadId: ThreadId, filter: ProjectionRecordFilter | undefined) => sql`
      ${threadColumn(filter?.turnItemNodeIds)} = ${threadId}
        ${filter?.turnItemRequestIds === undefined ? sql`` : sql`AND ${displayJsonField("payload_json", "$.requestId")} IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRequestIds)}))`}
        ${filter?.turnItemTypes === undefined ? sql`` : sql`AND type IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
        ${filter?.turnItemStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
        ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
        ${filter?.turnItemNodeIds === undefined ? sql`` : sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemNodeIds)}))`}
        ${filter?.turnItemRunIds === undefined ? sql`` : sql`AND (run_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRunIds.filter((id): id is RunId => id !== null))})) OR (${filter.turnItemRunIds.includes(null) ? 1 : 0} = 1 AND run_id IS NULL))`}
    `;

  // An id filter reads by primary key. `+` keeps SQLite off the thread index, which walks
  // every row of the thread to find the few ids.
  const threadColumn = (ids: ReadonlyArray<unknown> | undefined, column = "thread_id") =>
    sql.literal(ids === undefined ? column : `+${column}`);

  /** The ids of the runs whose records a new message reads. Null when nothing was compacted. */
  const runIdsSinceLastCompaction = Effect.fn("ProjectionStore.runIdsSinceLastCompaction")(
    function* (
      threadId: ThreadId,
      keep: NonNullable<ProjectionRecordFilter["sinceLastCompaction"]>,
    ) {
      // A held queue can run out of ordinal order, so a run that ended after the compaction's
      // run was requested is recent too. Every run row is read anyway, so this scan reads no
      // extra pages.
      const recent = yield* sql<{ readonly run_id: RunId }>`
          WITH compaction AS (
            SELECT run.ordinal, run.requested_at
            FROM orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
            INNER JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
            WHERE item.thread_id = ${threadId}
              AND item.type = 'compaction' AND item.status = 'completed'
              AND item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
              AND run.status <> 'rolled_back'
            ORDER BY item.ordinal DESC
            LIMIT 1
          )
          SELECT run.run_id
          FROM compaction
          INNER JOIN orchestration_v2_projection_runs AS run ON run.thread_id = ${threadId}
          WHERE run.ordinal >= compaction.ordinal
            OR run.completed_at IS NULL
            OR run.completed_at >= compaction.requested_at
            OR run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          UNION
          SELECT message.run_id
          FROM compaction
          INNER JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = ${keep.keepMessageId}
          WHERE message.thread_id = ${threadId} AND message.run_id IS NOT NULL
        `;
      // The compaction's own run is always recent, so no rows means no compaction.
      return recent.length === 0 ? null : [...recent.map((row) => row.run_id), ...keep.keepRunIds];
    },
  );

  /**
   * What a command reads of a compacted thread's prompts and errors: the failed errors of every
   * run, and the prompts of the recent runs, of fresh-context runs, and of the newest runs back
   * to the one `modelSwitchSince` measures from. That one can be older than the compaction.
   */
  const commandTurnItems = Effect.fn("ProjectionStore.commandTurnItems")(function* (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
    recentRunIds: ReadonlyArray<RunId>,
  ) {
    const errors = yield* sql<PayloadRow>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
        WHERE thread_id = ${threadId} AND type = 'error' AND status = 'failed'
      `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
    const readPrompts = (runIds: ReadonlyArray<string>) =>
      sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE thread_id = ${threadId} AND type = 'user_message'
            AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
        `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
    const read = new Set<string>(recentRunIds);
    for (const run of runs) if (run.freshContext === true) read.add(run.id);
    const prompts = yield* readPrompts([...read]);
    const shownMessageIds = new Set<string>();
    const showPrompts = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
      for (const item of items) {
        if (item.type === "user_message" && isShownUserMessageItem(item)) {
          shownMessageIds.add(item.messageId);
        }
      }
    };
    showPrompts(prompts);
    const newestFirst = runs
      .filter(isModelSwitchCandidate)
      .toSorted((left, right) => (runRanAfter(left, right) ? -1 : 1));
    // The batches double, so a thread with no such run takes few queries.
    for (let start = 0, size = 1; start < newestFirst.length; start += size, size *= 2) {
      const batch = newestFirst.slice(start, start + size);
      const unread = batch.filter((run) => !read.has(run.id));
      if (unread.length > 0) {
        for (const run of unread) read.add(run.id);
        const more = yield* readPrompts(unread.map((run) => run.id));
        showPrompts(more);
        prompts.push(...more);
      }
      if (batch.some((run) => anchorsModelSwitch(run, shownMessageIds))) break;
    }
    return [...errors, ...prompts].toSorted(
      (left, right) =>
        left.ordinal - right.ordinal || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  });

  const readCanonicalProjection = Effect.fn("ProjectionStore.readCanonicalProjection")(
    function* (
      threadId: ThreadId,
      window?: ProjectionWindow,
      fields?: ReadonlyArray<ProjectionRecordField>,
      filter?: ProjectionRecordFilter,
      isolateUnreadable = false,
    ) {
      const threadRows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
      const threadRow = threadRows[0];
      if (!threadRow) {
        return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      }
      const thread = yield* decodeThreadPayload(threadRow.payload_json);
      const recentRuns =
        window === undefined && filter?.sinceLastCompaction !== undefined
          ? yield* runIdsSinceLastCompaction(threadId, filter.sinceLastCompaction)
          : null;
      const recentRunIds = recentRuns === null ? null : encodeIdList(recentRuns);
      const readsWholeHistory =
        (fields === undefined || fields.includes("runs")) &&
        PROMPT_NARROWING_BLOCKING_FILTERS.every((key) => filter?.[key] === undefined);
      const promptRuns = readsWholeHistory ? recentRuns : null;
      const inRecentRuns = (column: string) =>
        recentRunIds === null
          ? sql``
          : sql`AND ${sql.literal(column)} IN (SELECT value FROM json_each(${recentRunIds}))`;
      // Without the hint SQLite reads every row of the thread to find the recent runs' rows.
      const recentRunIndex = (index: string) =>
        recentRunIds === null
          ? sql``
          : sql`INDEXED BY ${sql.literal(`orchestration_v2_projection_${index}`)}`;

      type WindowPayloadRow = PayloadRow & {
        readonly turn_item_id: string;
        readonly work_last_id?: string | null;
        readonly work_last_ordinal?: number | null;
        readonly work_item_count?: number | null;
      };
      const boundedTurnItemRows: ReadonlyArray<WindowPayloadRow> =
        (fields !== undefined && !fields.includes("turnItems")) ||
        (window?.suppressLocal === true && thread.contextForkSource != null) ||
        // A compacted thread reads its items once its runs are known.
        promptRuns !== null ||
        (window === undefined &&
          matchesNothing(
            filter?.turnItemRequestIds,
            filter?.turnItemTypes,
            filter?.turnItemStatuses,
            filter?.turnItemRunIds,
            filter?.turnItemNodeIds,
          ))
          ? []
          : window === undefined
            ? yield* sql<WindowPayloadRow>`
                SELECT turn_item_id, payload_json
                FROM orchestration_v2_projection_turn_items
                ${
                  filter?.turnItemTypes === undefined && filter?.turnItemStatuses === undefined
                    ? sql`WHERE ${turnItemMatch(threadId, filter)}`
                    : // Matches on the type/status index and fetches only those payloads. Sorted, SQLite would walk the thread by ordinal instead.
                      sql`WHERE rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_turn_items
                    WHERE ${turnItemMatch(threadId, filter)}
                  )`
                }
                ORDER BY ordinal ASC, turn_item_id ASC
              `
            : yield* sql<WindowPayloadRow>`
                ${yield* retainedWindowRows(threadId, window)}
                -- CROSS JOIN keeps the sorted IDs as the outer loop, so SQLite
                -- skips sorting again once the payloads are attached. Carry the
                -- rowid through selection to avoid a second string-key index lookup.
                SELECT item.turn_item_id, item.payload_json, tail.turn_item_id AS work_last_id,
                  deferred.last_ordinal AS work_last_ordinal, deferred.item_count AS work_item_count
                FROM retained
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.rowid = retained.item_rowid
                LEFT JOIN deferred_work deferred ON deferred.run_id = item.run_id
                  AND deferred.first_ordinal = item.ordinal
                LEFT JOIN orchestration_v2_projection_turn_items tail
                  ON tail.turn_item_id = (
                    SELECT turn_item_id FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = item.thread_id AND ordinal = deferred.last_ordinal
                    ORDER BY turn_item_id DESC LIMIT 1
                  )
                ORDER BY retained.ordinal ASC, retained.turn_item_id ASC
              `;
      // Decode items once for cohort ids and projection; repeated parsing duplicates retained tool output.
      const storedTurnItems = (yield* Effect.forEach(boundedTurnItemRows, (row) =>
        Effect.gen(function* () {
          const decoded = decodeTurnItemPayload(row.payload_json);
          const item = !isolateUnreadable
            ? yield* decoded
            : yield* isolateDisplayRow(decoded, {
                threadId,
                itemId: row.turn_item_id,
                record: "turn item",
              });
          if (item === null) return null;
          return row.work_last_id == null ||
            row.work_item_count == null ||
            row.work_last_ordinal == null
            ? item
            : {
                ...item,
                deferredWork: {
                  cursor: encodeThreadHistoryCursor({
                    snapshotSequence: 0,
                    sourceThreadId: threadId,
                    sourceItemId: TurnItemId.make(row.work_last_id),
                    position: row.work_last_ordinal,
                    inclusive: true,
                  }),
                  itemCount: row.work_item_count,
                  lastOrdinal: row.work_last_ordinal,
                },
              };
        }),
      )).filter((item) => item !== null);
      const cohortJson = (field: string) =>
        JSON.stringify(
          storedTurnItems.flatMap((payload) => {
            const value = nullableStringField(payload, field);
            return value === null ? [] : [value];
          }),
        );
      const cohortRunIds = cohortJson("runId");
      const cohortNodeIds =
        window === undefined ||
        (fields !== undefined &&
          fields.every(
            (field) => field === "runs" || field === "attempts" || field === "turnItems",
          ))
          ? cohortJson("nodeId")
          : encodeIdList(
              (yield* sql<{ readonly node_id: string }>`
            WITH RECURSIVE retained(node_id) AS (
              SELECT value FROM json_each(${cohortJson("nodeId")})
              UNION
              SELECT node_id FROM orchestration_v2_projection_nodes AS live
                ${LIVE_NODES_INDEX}
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
                AND NOT ${todoListOfSettledRun(sql`live`)}
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND (
                status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null})
              UNION
              SELECT ${displayJsonField("payload_json", "$.rootNodeId")} FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND (
                status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null})
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting', 'paused')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION
              SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
              INNER JOIN retained ON parent.node_id = retained.node_id
              WHERE parent.thread_id = ${threadId} AND parent.parent_node_id IS NOT NULL
            )
            -- Sort IDs before fetching bodies, so large payloads never enter
            -- SQLite's temporary sort. The node read restores this order by key.
            SELECT retained.node_id
            FROM retained
            LEFT JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.node_id AND node.thread_id = ${threadId}
            WHERE retained.node_id IS NOT NULL
            ORDER BY COALESCE(node.started_at, ''), retained.node_id ASC
          `).map((row) => row.node_id),
            );
      const cohortProviderThreadIds = cohortJson("providerThreadId");
      const cohortProviderTurnIds = cohortJson("providerTurnId");
      const cohortMessageIds = cohortJson("messageId");
      const cohortPlanIds = cohortJson("planId");
      const cohortHandoffIds = cohortJson("contextHandoffId");
      // A newer completion must keep an older active list from resurfacing after paging.
      const [latestTodoList] =
        window === undefined ||
        (fields !== undefined &&
          !fields.some(
            (field) => field === "plans" || field === "runs" || field === "providerThreads",
          ))
          ? []
          : yield* sql<{
              readonly plan_id: string;
              readonly run_id: string;
              readonly provider_thread_id: string | null;
              readonly last_plan_id: string;
            }>`
                WITH latest_owner AS MATERIALIZED (
                  SELECT plan.plan_id, owner.run_id, owner.provider_thread_id
                  FROM orchestration_v2_projection_plans AS plan
                  INNER JOIN orchestration_v2_projection_runs AS owner
                    ON owner.thread_id = plan.thread_id AND owner.run_id = plan.run_id
                  WHERE plan.thread_id = ${threadId}
                    AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                  ORDER BY owner.ordinal DESC, plan.plan_id DESC
                  LIMIT 1
                )
                SELECT COALESCE(CASE WHEN EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_plans
                  WHERE thread_id = ${threadId} AND run_id = owner.run_id
                    AND kind = 'todo_list' AND status <> 'superseded'
                    AND plan_id <> owner.plan_id
                ) THEN (
                  -- Plan UUIDs cannot order replacements within a run.
                  SELECT plan.plan_id
                  FROM orchestration_v2_projection_turn_items AS item
                  CROSS JOIN orchestration_v2_projection_plans AS plan
                    ON plan.plan_id = ${displayJsonField("item.payload_json", "$.planId")}
                  WHERE item.run_id = owner.run_id AND item.thread_id = ${threadId}
                    AND item.type = 'todo_list'
                    AND plan.run_id = owner.run_id AND plan.thread_id = ${threadId}
                    AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                  ORDER BY item.ordinal DESC
                  LIMIT 1
                ) END, owner.plan_id) AS plan_id, owner.run_id, owner.provider_thread_id,
                (
                  SELECT MAX(plan_id) FROM orchestration_v2_projection_plans
                  WHERE thread_id = ${threadId} AND run_id = owner.run_id
                ) AS last_plan_id
                FROM latest_owner AS owner
              `;

      const [
        runRows,
        attemptRows,
        nodeRows,
        subagentRows,
        providerSessionRows,
        providerThreadRows,
        providerTurnRows,
        runtimeRequestRows,
        messageRows,
        planRows,
        checkpointScopeRows,
        contextHandoffRows,
        contextTransferRows,
      ] = yield* Effect.all([
        (fields !== undefined && !fields.includes("runs")) ||
        (window === undefined &&
          (matchesNothing(filter?.runIds) ||
            (matchesNothing(filter?.runStatuses) &&
              filter?.includeLatestRun !== true &&
              filter?.includeLatestExecutedRun !== true &&
              filter?.latestRunLimit === undefined)))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            WHERE ${threadColumn(
              filter?.latestRunLimit === undefined && filter?.includeLatestExecutedRun !== true
                ? filter?.runIds
                : [],
            )} = ${threadId}
              ${filter?.runIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.runIds)}))`}
              ${
                filter?.latestRunLimit !== undefined
                  ? sql`AND run_id IN (
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                        ORDER BY ordinal DESC
                        LIMIT ${filter.latestRunLimit}
                      )
                      ${
                        filter.runStatuses === undefined
                          ? sql``
                          : sql`UNION
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))`
                      }
                    )
                    ORDER BY ordinal ASC`
                  : filter?.runStatuses === undefined
                    ? sql`ORDER BY ordinal ASC`
                    : filter.includeLatestRun !== true && filter.includeLatestExecutedRun !== true
                      ? // `+ordinal` stops SQLite from walking every run in the (thread_id, ordinal)
                        // index to skip a sort; a status index reads only matching runs.
                        sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                    ORDER BY +ordinal ASC`
                      : filter.includeLatestExecutedRun === true
                        ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                      UNION
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                          INDEXED BY orchestration_v2_projection_runs_last_executed_idx
                        WHERE thread_id = ${threadId}
                          AND status <> 'queued'
                          AND status <> 'rolled_back'
                          -- SQLite satisfies this exact predicate from the forced partial index.
                          AND NOT (
                            status = 'cancelled'
                            AND json_extract(payload_json, '$.startedAt') IS NULL
                          )
                        -- latestExecutedRun: the run that ended last (runRanAfter).
                        ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC,
                          run_id DESC
                        LIMIT 1
                      )
                    )
                    ORDER BY ordinal ASC`
                        : sql`AND (status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                    OR run_id = (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND (status <> 'cancelled' OR ${displayJsonField("payload_json", "$.startedAt")} IS NOT NULL)
                      ORDER BY ordinal DESC
                      LIMIT 1
                    ))
                    ORDER BY ordinal ASC`
              }
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND (status IN ('queued','preparing','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR run_id = ${window.requiredRunId ?? null}
                ${
                  // Keep the shell's latest run even when its items are outside the newest window.
                  window.anchorItemId === undefined && window.requiredRunId === undefined
                    ? sql`OR run_id = ${presentedShellRunId(sql`${threadId}`)}`
                    : sql``
                }
                -- Queued or cancelled turns must not hide the latest actual session.
                OR run_id = ${latestTodoList?.run_id ?? null}
                OR run_id = (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND provider_thread_id IS NOT NULL
                    AND ${displayJsonField("payload_json", "$.startedAt")} IS NOT NULL
                    AND ${latestTodoList?.plan_id ?? null} IS NOT NULL
                  ORDER BY ordinal DESC
                  LIMIT 1
                ))
            ORDER BY ordinal ASC
          `,
        (fields !== undefined && !fields.includes("attempts")) ||
        (window === undefined && matchesNothing(filter?.attemptIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_run_attempts
            WHERE ${threadColumn(filter?.attemptIds)} = ${threadId}
              ${filter?.attemptIds === undefined ? sql`` : sql`AND attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.attemptIds)}))`}
              ${inRecentRuns("run_id")}
            ORDER BY run_id ASC, attempt_ordinal ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_run_attempts
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds})))
            ORDER BY run_id ASC, attempt_ordinal ASC
          `,
        (fields !== undefined && !fields.includes("nodes")) ||
        (window === undefined && matchesNothing(filter?.nodeIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_nodes AS node
            WHERE ${
              filter?.omitSettledLeafNodes === true
                ? // Seeks the kept nodes. One filter over the thread reads every settled leaf to
                  // drop it. The first predicate must match migration 083's index expression. A
                  // node's run is always a run of its own thread, and an active run is recent.
                  sql`node.rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_nodes
                      ${recentRunIndex("nodes_thread_run_idx")}
                    WHERE thread_id = ${threadId}
                      AND (kind IN ('tool_call', 'assistant_message', 'reasoning')
                        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                        AND run_id IS NOT NULL) = 0
                      ${inRecentRuns("run_id")}
                    ${
                      filter.omitSettledSubagentRecords === true
                        ? // A subagent's node shares its id. Both indexes hold every column
                          // read here, so no settled subagent or node row is fetched.
                          sql`EXCEPT
                    SELECT settled_node.rowid
                    FROM orchestration_v2_projection_subagents AS settled
                      INDEXED BY orchestration_v2_projection_subagents_thread_idx
                    CROSS JOIN orchestration_v2_projection_nodes AS settled_node
                      ON settled_node.node_id = settled.subagent_id
                    WHERE settled.thread_id = ${threadId}
                      AND settled.rowid NOT IN (${unsettledSubagentRowids(threadId)})`
                        : sql``
                    }
                    UNION ALL
                    SELECT rowid FROM orchestration_v2_projection_nodes
                    WHERE thread_id = ${threadId}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
                      )
                      AND kind IN ('tool_call', 'assistant_message', 'reasoning')
                      AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  )`
                : sql`${threadColumn(filter?.nodeIds, "node.thread_id")} = ${threadId}
                    ${inRecentRuns("node.run_id")}`
            }
              ${filter?.nodeIds === undefined ? sql`` : sql`AND node.node_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeIds)}))`}
            ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
              `
            : sql<PayloadRow & { readonly position: number }>`
            -- Keep retained IDs outermost so SQLite looks up each node by its
            -- primary key instead of scanning every historical node in the thread.
            SELECT node.payload_json, retained.key AS position
            FROM json_each(${cohortNodeIds}) AS retained
            CROSS JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.value
            WHERE node.thread_id = ${threadId}
          `.pipe(
                Effect.map((rows) =>
                  rows.toSorted((left, right) => left.position - right.position),
                ),
              ),
        (fields !== undefined && !fields.includes("subagents")) ||
        (window === undefined &&
          matchesNothing(
            filter?.subagentIds,
            filter?.subagentRunIds,
            filter?.subagentChildThreadIds,
          ))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents AS subagent
            WHERE ${threadColumn(filter?.subagentIds ?? filter?.subagentChildThreadIds)} = ${threadId}
              ${filter?.subagentIds === undefined ? sql`` : sql`AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentIds)}))`}
              ${filter?.subagentChildThreadIds === undefined ? sql`` : sql`AND child_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentChildThreadIds)}))`}
              ${filter?.subagentRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentRunIds)}))`}
              ${
                filter?.omitSettledSubagents === true
                  ? sql`AND subagent.rowid IN (${unsettledSubagentRowids(threadId)})`
                  : filter?.omitSettledSubagents !== undefined
                    ? sql`AND (
                      subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.omitSettledSubagents.except)}))
                      OR NOT ${settledSubagent(sql`subagent`)}
                    )`
                    : sql``
              }
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','starting','running','waiting', 'paused')
                OR run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `,
        fields !== undefined && !fields.includes("providerSessions")
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `
            : sql<PayloadRow>`
            SELECT DISTINCT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            LEFT JOIN orchestration_v2_projection_provider_threads AS threads
              ON threads.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
              AND (sessions.status IN ('starting','running','waiting')
                OR threads.provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds})))
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `,
        (fields !== undefined && !fields.includes("providerThreads")) ||
        (window === undefined && matchesNothing(filter?.providerThreadIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE ${
              filter?.omitSettledSubagentRecords === true
                ? // A dispatcher's settled tasks' provider threads belong to the child threads;
                  // only a session this thread also uses is probed when it detaches. Most rows
                  // lack an owner or session, so ANALYZE rates those indexes as matching every
                  // row and SQLite scans for an OR of them; each union branch seeks instead.
                  sql`rowid IN (
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId}
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
              WHERE owner_node_id IN (${nodesOwningProviderThreads(threadId)})
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id IN (
                SELECT provider_thread_id
                FROM orchestration_v2_projection_subagents
                WHERE rowid IN (${unsettledSubagentRowids(threadId)})
                  AND provider_thread_id IS NOT NULL
              )
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads AS shared
                INDEXED BY orchestration_v2_projection_provider_threads_session_idx
              WHERE provider_session_id IN (
                  SELECT provider_session_id
                  FROM orchestration_v2_projection_provider_session_bindings
                  WHERE thread_id = ${threadId}
                )
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS owner
                  WHERE owner.provider_thread_id = shared.provider_thread_id
                    AND owner.thread_id = ${threadId}
                )
            )`
                : sql`(thread_id = ${threadId}
               OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
               OR provider_thread_id IN (
                 SELECT provider_thread_id
                 FROM orchestration_v2_projection_subagents
                 WHERE thread_id = ${threadId}
                   AND provider_thread_id IS NOT NULL
               ))`
            }
              ${filter?.providerThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)}))`}
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId} AND status = 'active')
              OR provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds}))
              OR owner_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
              OR (thread_id = ${threadId}
                AND provider_thread_id = ${latestTodoList?.provider_thread_id ?? null})
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `,
        (fields !== undefined && !fields.includes("providerTurns")) ||
        (window === undefined &&
          matchesNothing(
            filter?.providerTurnIds,
            filter?.providerTurnAttemptIds,
            filter?.providerTurnThreadIds,
          ))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_turns
            WHERE ${threadColumn(filter?.providerTurnIds ?? filter?.providerTurnAttemptIds)} = ${threadId}
              ${filter?.providerTurnIds === undefined ? sql`` : sql`AND provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnIds)}))`}
              ${
                recentRunIds === null
                  ? sql``
                  : sql`AND run_attempt_id IN (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE thread_id = ${threadId} ${inRecentRuns("run_id")})`
              }
              ${filter?.providerTurnAttemptIds === undefined ? sql`` : sql`AND run_attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnAttemptIds)}))`}
              ${filter?.providerTurnThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnThreadIds)}))`}
              ${
                filter?.latestProviderTurnUsageOnly === true
                  ? sql`AND ${displayJsonField("payload_json", "$.tokenUsage")} IS NOT NULL
            ORDER BY julianday(${displayJsonField("payload_json", "$.tokenUsage.updatedAt")}) DESC,
              provider_thread_id ASC, ordinal DESC
            LIMIT 1`
                  : sql`ORDER BY provider_thread_id ASC, ordinal ASC`
              }
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId}
              AND (status IN ('starting','running','waiting')
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds})))
            ORDER BY provider_thread_id ASC, ordinal ASC
          `,
        (fields !== undefined && !fields.includes("runtimeRequests")) ||
        (window === undefined && matchesNothing(filter?.runtimeRequestStatuses))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              ${filter?.runtimeRequestStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runtimeRequestStatuses)}))`}
            ORDER BY created_at ASC, runtime_request_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','waiting')
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds})))
            ORDER BY created_at ASC, runtime_request_id ASC
          `,
        (fields !== undefined && !fields.includes("messages")) ||
        (window === undefined &&
          matchesNothing(filter?.messageIds, filter?.messageRoles, filter?.messageRunIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_messages
                ${recentRunIndex("messages_run_idx")}
                WHERE ${recentRunIds === null ? threadColumn(filter?.messageIds) : sql.literal("thread_id")} = ${threadId}
                  ${inRecentRuns("run_id")}
                  ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
                  ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
                  ${filter?.monitorNotificationsOnly === true ? sql`AND ${displayJsonField("payload_json", "$.notification.source.kind")} = 'monitor'` : sql``}
                  ${filter?.delegatedTaskMessagesOnly === true ? sql`AND ${sql.literal(DELEGATED_TASK_MESSAGE_CONDITION)}` : sql``}
                  ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
                ORDER BY created_at ASC, message_id ASC
              `
            : sql<PayloadRow>`
                -- Look the window's messages up by key and the live runs' by run. One filter
                -- over the thread reads every message the thread ever had.
                SELECT payload_json FROM (
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${cohortMessageIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = wanted.value
                  WHERE message.thread_id = ${threadId}
                  UNION
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM orchestration_v2_projection_runs AS run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.run_id = run.run_id
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND message.thread_id = ${threadId}
                )
                ORDER BY created_at ASC, message_id ASC
              `,
        fields !== undefined && !fields.includes("plans")
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans
                WHERE thread_id = ${threadId} ORDER BY plan_id ASC
              `
            : sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans AS plan
                WHERE plan.thread_id = ${threadId}
                  AND (
                    (plan.status = 'active' AND NOT ${todoListOfSettledRun(sql`plan`)})
                    OR plan.plan_id = ${latestTodoList?.plan_id ?? null}
                    OR plan.plan_id IN (
                      SELECT value FROM json_each(${cohortPlanIds})
                    )
                  )
                -- Keep the selected artifact last within its run for equal-run consumers.
                ORDER BY CASE WHEN plan_id = ${latestTodoList?.plan_id ?? null}
                  THEN ${latestTodoList?.last_plan_id ?? null} ELSE plan_id END ASC,
                  plan_id = ${latestTodoList?.plan_id ?? null} ASC
              `,
        fields !== undefined && !fields.includes("checkpointScopes")
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
              AND (run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                -- A repository scope names the run that first used it; every later run's
                -- checkpoints still need its label.
                OR kind = 'manual')
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `,
        fields !== undefined && !fields.includes("contextHandoffs")
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId} ORDER BY rowid ASC
              `
            : sql<PayloadRow>`
                -- Megabytes on a long thread, and projectContextHandoffForWire drops both.
                SELECT json_remove(payload_json, '$.history', '$.delivery') AS payload_json
                FROM orchestration_v2_projection_context_handoffs AS handoff
                WHERE handoff.thread_id = ${threadId}
                  AND (
                    handoff.status IN ('pending', 'ready')
                    OR handoff.context_handoff_id IN (
                      SELECT value FROM json_each(${cohortHandoffIds})
                    )
                  )
                ORDER BY rowid ASC
              `,
        (fields !== undefined && !fields.includes("contextTransfers")) ||
        (window === undefined && matchesNothing(filter?.contextTransferStatuses))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_context_transfers
            WHERE ${
              filter?.contextTransferStatuses === undefined
                ? sql`(source_thread_id = ${threadId} OR target_thread_id = ${threadId})`
                : // Each side seeks its (thread, status) index. One OR over both sides checks the
                  // status on every row the thread ever sent or received.
                  sql`rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE source_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                    UNION
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE target_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                  )`
            }
            ORDER BY rowid ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
            WHERE (source_thread_id = ${threadId} OR target_thread_id = ${threadId})
              AND (status IN ('pending','running','waiting')
                OR target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR ${displayJsonField("payload_json", "$.contextHandoffId")} IN
                  (SELECT value FROM json_each(${cohortHandoffIds})))
            ORDER BY rowid ASC
          `,
      ]);

      const [
        runs,
        attempts,
        nodes,
        subagents,
        providerSessions,
        providerThreads,
        providerTurns,
        runtimeRequests,
        messages,
        plans,
        checkpointScopes,
        contextHandoffs,
        contextTransfers,
      ] = yield* Effect.all([
        decodeRows(decodeRunPayload, threadId)(runRows),
        decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
        decodeRows(decodeNodePayload, threadId)(nodeRows),
        decodeRows(decodeSubagentPayload, threadId)(subagentRows),
        decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
        decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
        decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
        decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
        decodeRows(decodeMessagePayload, threadId)(messageRows),
        decodeRows(decodePlanJson, threadId)(planRows),
        decodeRows(decodeCheckpointScopePayload, threadId)(checkpointScopeRows),
        decodeRows(decodeContextHandoffPayload, threadId)(contextHandoffRows),
        decodeRows(decodeContextTransferPayload, threadId)(contextTransferRows),
      ]);
      const turnItems =
        promptRuns === null || (fields !== undefined && !fields.includes("turnItems"))
          ? storedTurnItems
          : yield* commandTurnItems(threadId, runs, promptRuns);
      const messageOrdinals = new Map<string, number>();
      // Only user items can name a user message, so a user-only read needs no assistant items.
      const userOnly = messages.every((message) => message.role === "user");
      // The loaded items already order the messages when they hold every item the lookup reads.
      const loadsEveryItemOf = (type: OrchestrationV2TurnItem["type"]) =>
        window === undefined &&
        promptRuns === null &&
        (fields === undefined || fields.includes("turnItems")) &&
        filter?.turnItemRequestIds === undefined &&
        filter?.turnItemStatuses === undefined &&
        filter?.turnItemRunId === undefined &&
        filter?.turnItemRunIds === undefined &&
        filter?.turnItemNodeIds === undefined &&
        (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(type));
      if (
        fields !== undefined &&
        fields.includes("messages") &&
        messages.length > 1 &&
        !(loadsEveryItemOf("user_message") && (userOnly || loadsEveryItemOf("assistant_message")))
      ) {
        // Broad role reads keep the original query to avoid per-ID lookup overhead.
        const loadedMessageIds =
          filter?.messageIds === undefined &&
          filter?.messageRunIds === undefined &&
          (filter?.messageRoles === undefined ||
            (filter.messageRoles.includes("user") && filter.messageRoles.includes("assistant")))
            ? undefined
            : messages.map((message) => message.id);
        // Migration 94 indexes exactly this expression, type list and json_valid term: changing
        // any, even the IN order, silently drops the index. ProjectionStore.test.ts asserts the plan.
        const rows = yield* sql<{ message_id: string; ordinal: number }>`
            SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
            FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
            WHERE thread_id = ${threadId} AND type IN ('user_message', 'assistant_message')
              AND json_valid(payload_json)
              ${loadedMessageIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(loadedMessageIds)}))`}
            GROUP BY json_extract(payload_json, '$.messageId')
          `;
        for (const row of rows) messageOrdinals.set(row.message_id, row.ordinal);
      }
      const orderedMessages = sortMessagesByTurnItemOrder(messages, turnItems, messageOrdinals);
      const projection = {
        thread,
        runs,
        attempts,
        nodes,
        subagents,
        providerSessions,
        providerThreads,
        providerTurns,
        runtimeRequests,
        messages: orderedMessages,
        plans,
        turnItems,
        checkpointScopes,
        contextHandoffs,
        contextTransfers,
        visibleTurnItems: [],
        updatedAt: thread.updatedAt,
      } satisfies OrchestrationV2ThreadProjection;
      return projection;
    },
    (effect, threadId, _window?, _fields?, _filter?, _isolateUnreadable?) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({
                threadId,
                cause,
              }),
        ),
      ),
  );

  const readProjection: (
    threadId: ThreadId,
    seenThreadIds: ReadonlySet<ThreadId>,
    window?: ProjectionWindow,
    isolateUnreadable?: boolean,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readProjection",
  )(
    function* (
      threadId: ThreadId,
      seenThreadIds: ReadonlySet<ThreadId>,
      window?: ProjectionWindow,
      isolateUnreadable = false,
    ) {
      const localWindow =
        window?.suppressLocal === true ||
        (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
          ? { ...window, rowLimit: 0, suppressLocal: true, anchorItemId: undefined }
          : window;
      const projection = yield* readCanonicalProjection(
        threadId,
        localWindow,
        window !== undefined && seenThreadIds.size > 0
          ? ["runs", "attempts", "turnItems"]
          : undefined,
        undefined,
        isolateUnreadable,
      );
      if (projection.thread.contextForkSource != null) {
        const { rows } = yield* readDelegatedTimelineIndex(projection.thread);
        const local = localVisibleTurnItems(projection);
        const anchor = window?.historyAnchor;
        const end =
          anchor === undefined || anchor.threadId === threadId
            ? rows.length
            : rows.findIndex(
                (row) =>
                  row.sourceThreadId === anchor.threadId && row.sourceItemId === anchor.itemId,
              ) + 1 || rows.length;
        const remaining =
          window === undefined
            ? end
            : Math.max(0, window.rowLimit - (localWindow?.suppressLocal ? 0 : local.length));
        const from = Math.max(0, end - remaining);
        const inherited = yield* hydrateDelegatedRows(rows.slice(from, end));
        return {
          ...projection,
          visibleTurnItems: renumberVisibleTurnItems([...inherited, ...local], from),
        };
      }
      const forkedFrom = inheritedRunFork(projection.thread);
      if (forkedFrom === null || seenThreadIds.has(forkedFrom.threadId)) {
        return withLocalVisibleTurnItems(projection);
      }

      // Page unanchored local segments fully before inherited turns affect the boundary.
      if (
        window?.userTurnLimit !== undefined &&
        localWindow !== undefined &&
        localWindow.rowLimit > 0 &&
        projection.turnItems.length >= localWindow.rowLimit &&
        !projection.turnItems.some(isThreadHistoryUserTurn)
      ) {
        return withLocalVisibleTurnItems(projection);
      }

      const inheritedRunIds = yield* getForkSourceRunIds(threadId);
      const sourceWindow =
        window === undefined
          ? undefined
          : yield* Effect.gen(function* () {
              const historyAnchor = window.historyAnchor;
              const anchorBelongsToSource = historyAnchor?.threadId === forkedFrom.threadId;
              const forkRunIdsJson = yield* encodeForkRunIds(inheritedRunIds);
              const rows = yield* sql<{ readonly turn_item_id: string }>`
                  WITH fork_boundary AS (
                    SELECT MAX((
                      SELECT item.ordinal
                      FROM orchestration_v2_projection_turn_items AS item
                      WHERE item.run_id = member.value
                      ORDER BY item.ordinal DESC
                      LIMIT 1
                    )) AS ordinal
                    FROM json_each(${forkRunIdsJson}) AS member
                  ), effective_boundary AS (
                    SELECT COALESCE(
                      (SELECT ordinal FROM fork_boundary),
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${forkedFrom.threadId}
                          AND run_id IS NULL
                          AND ${displayJsonField("payload_json", "$.historyOrigin")} = 'v1_import'
                        ORDER BY ordinal DESC, turn_item_id DESC
                        LIMIT 1
                      ),
                      -1
                    ) AS ordinal
                  )
                  SELECT turn_item_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${forkedFrom.threadId}
                    AND ordinal <= COALESCE(
                      (SELECT ordinal FROM effective_boundary),
                      -1
                    )
                    AND (
                      ${anchorBelongsToSource ? 1 : 0} = 0
                      OR ordinal <= COALESCE(
                        (SELECT ordinal FROM orchestration_v2_projection_turn_items
                         WHERE thread_id = ${forkedFrom.threadId}
                           AND turn_item_id = ${historyAnchor?.itemId ?? null}
                         LIMIT 1),
                        (SELECT ordinal FROM effective_boundary),
                        -1
                      )
                    )
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT 1
                `;
              const anchor = rows[0]?.turn_item_id;
              const anchorIsInDescendant =
                historyAnchor !== undefined &&
                historyAnchor.threadId !== threadId &&
                historyAnchor.threadId !== forkedFrom.threadId;
              return {
                rowLimit: window.rowLimit,
                userTurnLimit: window.userTurnLimit,
                deferWork: window.deferWork,
                requiredRunId: forkedFrom.runId,
                forkRunIdsJson,
                suppressLocal: anchor === undefined || anchorIsInDescendant,
                ...(anchor === undefined || anchorIsInDescendant
                  ? {}
                  : { anchorItemId: TurnItemId.make(anchor) }),
                ...(historyAnchor === undefined || historyAnchor.threadId === threadId
                  ? {}
                  : { historyAnchor }),
              };
            });

      // Filled local pages need only the inherited count for cursor positions.
      // Run-forked parents still need the recursive read to include their ancestry.
      if (
        window?.userTurnLimit !== undefined &&
        window.historyAnchor === undefined &&
        seenThreadIds.size === 0 &&
        sourceWindow !== undefined &&
        activeLocalTurnItems(projection).filter((row) => isThreadHistoryUserTurn(row.item))
          .length >= Math.max(window.userTurnLimit, THREAD_HISTORY_PAGE_POLICY.maxUserTurns)
      ) {
        const counted = yield* sql<{
          readonly inherited_rows: number | null;
          readonly delegated: number;
        }>`
            ${yield* retainedWindowRows(forkedFrom.threadId, {
              ...sourceWindow,
              rowLimit: sourceWindow.suppressLocal ? 0 : sourceWindow.rowLimit,
            })}
            SELECT CASE
              WHEN ${displayJsonField("source.payload_json", "$.forkedFrom.type")} = 'run'
              THEN NULL
              WHEN NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                WHERE thread_id = source.thread_id AND run_id = ${forkedFrom.runId}
              ) THEN 0
              ELSE (SELECT COUNT(*) FROM retained)
            END AS inherited_rows,
            ${displayJsonField("source.payload_json", "$.contextForkSource.threadId")} IS NOT NULL AS delegated
            FROM orchestration_v2_projection_threads AS source
            WHERE source.thread_id = ${forkedFrom.threadId}
          `;
        const inheritedRowCount = counted[0]?.inherited_rows ?? null;
        if (inheritedRowCount !== null) {
          const delegatedCount =
            counted[0]?.delegated === 1
              ? (yield* readDelegatedTimelineIndex(
                  (yield* getThreadRecords(forkedFrom.threadId, [])).thread,
                )).rows.length
              : 0;
          return {
            ...projection,
            visibleTurnItems: buildVisibleTurnItems({
              projection,
              sourceProjection: null,
              inheritedRowCount: inheritedRowCount + delegatedCount,
            }),
          };
        }
      }

      const sourceProjection = yield* readProjection(
        forkedFrom.threadId,
        new Set([...seenThreadIds, threadId]),
        sourceWindow,
        isolateUnreadable,
      );
      return {
        ...projection,
        visibleTurnItems: buildVisibleTurnItems({
          projection,
          sourceProjection,
          inheritedRunIds,
        }),
      };
    },
    (effect, threadId, _seenThreadIds, _window?) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      ),
  );

  const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
    function* (options: Parameters<ProjectionStoreV2Shape["getLimitRecoveryCandidates"]>[0]) {
      const rows = yield* sql<{
        readonly payload_json: string;
        readonly run_id: string;
        readonly completed_at: string | null;
        readonly failure_payload_json: string;
        readonly last_error: string | null;
        readonly next_switch_ms: number | null;
      }>`
          SELECT t.payload_json, r.run_id, r.completed_at,
            ${displayJsonField("r.payload_json", "$.quotaRecovery.nextEligibleSwitchAt")} AS next_switch_ms,
            item.payload_json AS failure_payload_json,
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
            ) AS last_error
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              INDEXED BY orchestration_v2_projection_runs_last_executed_idx
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND latest.status <> 'rolled_back'
              -- SQLite satisfies this exact predicate from the forced partial index.
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            -- latestExecutedRun: the run that ended last (runRanAfter).
            ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
              latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS ${displayJsonField("r.payload_json", "$.rootNodeId")}
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_valid(r.payload_json)
            -- The sweep runs every scheduler tick. Without this list the latest-run
            -- lookup above sorts every run of every thread, tens of milliseconds
            -- for one long thread; only threads with a usage-limit failure qualify.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              -- Spelled as in 099_BackgroundRecoveryIndexes so the partial index serves it.
              WHERE failure.type = 'error' AND failure.status = 'failed'
                AND CASE WHEN json_valid(failure.payload_json) THEN
                  json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
                  ELSE 0 END
            )
            AND t.archived_at IS NULL
            AND ${displayJsonField("t.payload_json", "$.settledOverride")} IS NOT 'settled'
            AND json_valid(item.payload_json)
            AND ${displayJsonField("item.payload_json", "$.failure.class")} = 'usage_limit'
            AND (
              ${displayJsonField("t.payload_json", "$.lineage.relationshipToParent")} IS NOT 'subagent'
              OR ${displayJsonField("t.payload_json", "$.lineage.parentThreadId")} IS NULL
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads parent
                WHERE parent.thread_id = ${displayJsonField("t.payload_json", "$.lineage.parentThreadId")}
                  AND parent.archived_at IS NULL AND parent.deleted_at IS NULL
                  AND ${displayJsonField("parent.payload_json", "$.settledOverride")} IS NOT 'settled'
              )
            )
            AND (
              ${booleanInt(options.autoSwitch === true)}
              OR (
            ${displayJsonField("item.payload_json", "$.failure.resetAt")} IS NOT NULL
            AND julianday(${displayJsonField("item.payload_json", "$.failure.resetAt")}) > julianday(COALESCE(r.completed_at, ${displayJsonField("t.payload_json", "$.updatedAt")}))
            AND (
              (
                ${displayJsonField("t.payload_json", "$.limitRecovery.runId")} IS r.run_id
                AND ${displayJsonField("t.payload_json", "$.limitRecovery.resetAt")} IS ${displayJsonField("item.payload_json", "$.failure.resetAt")}
                AND ${displayJsonField("t.payload_json", "$.limitRecovery.autoResume")} = 1
                AND julianday(${displayJsonField("item.payload_json", "$.failure.resetAt")}) <= julianday(${DateTime.formatIso(options.now)})
              )
              OR (
                (
                  ${displayJsonField("t.payload_json", "$.limitRecovery.runId")} IS NOT r.run_id
                  OR ${displayJsonField("t.payload_json", "$.limitRecovery.resetAt")} IS NOT ${displayJsonField("item.payload_json", "$.failure.resetAt")}
                )
                AND ${booleanInt(options.autoResume)}
              )
            )
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )
          ORDER BY t.thread_id
        `;
      const candidates: Array<ProjectionLimitRecoveryCandidate> = [];
      for (const row of rows) {
        const thread = yield* decodeThreadPayload(row.payload_json);
        const item = yield* decodeTurnItemPayload(row.failure_payload_json);
        const summary = threadErrorSummary(
          item.type === "error" ? item.failure : null,
          row.last_error,
        );
        if (summary.lastErrorClass !== "usage_limit") continue;
        candidates.push({
          id: thread.id,
          status: "failed",
          lastErrorClass: summary.lastErrorClass,
          usageLimitResetAt: summary.usageLimitResetAt,
          latestRunId: RunId.make(row.run_id),
          latestRunCompletedAt:
            row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
          updatedAt: thread.updatedAt,
          ...(options.autoSwitch === true
            ? {
                modelSelection: thread.modelSelection,
                ...(thread.quotaSelectionRevision === undefined
                  ? {}
                  : { selectionRevision: thread.quotaSelectionRevision }),
                ...(row.next_switch_ms === null
                  ? {}
                  : { nextEligibleSwitchAt: row.next_switch_ms }),
              }
            : {}),
          archivedAt: thread.archivedAt,
          settledOverride: thread.settledOverride,
          pendingRuntimeRequest: null,
          limitRecovery: thread.limitRecovery ?? null,
        });
      }
      return candidates;
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getLimitRecoveryWakeAt = Effect.fn("ProjectionStore.getLimitRecoveryWakeAt")(
    function* (now: DateTime.Utc, autoSwitch = true) {
      const nowIso = DateTime.formatIso(now);
      const rows = yield* sql<{ readonly reset_ms: number | null }>`
          SELECT
            MIN(CASE WHEN julianday(reset_at) > julianday(${nowIso})
              THEN (julianday(reset_at) - 2440587.5) * 86400000 END) AS reset_ms
          FROM (
            SELECT ${displayJsonField("payload_json", "$.limitRecovery.resetAt")} AS reset_at
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND ${displayJsonField("payload_json", "$.limitRecovery.autoResume")} = 1
          )
        `;
      const wakes = [rows[0]?.reset_ms].filter((value): value is number => value != null);
      if (autoSwitch) {
        const nowMs = DateTime.toEpochMillis(now);
        const candidates = yield* getLimitRecoveryCandidates({
          now,
          autoSwitch,
          autoResume: false,
        });
        for (const candidate of candidates) {
          const next = candidate.nextEligibleSwitchAt ?? 0;
          if (next > nowMs) wakes.push(next);
        }
      }
      return wakes.length === 0 ? null : Math.round(Math.min(...wakes));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
    function* (
      kind: ProjectionRecoveryKind,
      projects?: {
        readonly include?: ReadonlyArray<string>;
        readonly exclude?: ReadonlyArray<string>;
      },
    ) {
      const candidates = (() => {
        switch (kind) {
          case "queued-runs":
            return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS active
                    WHERE active.thread_id = orchestration_v2_projection_runs.thread_id
                      AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                  )
              `;
          case "queued-pause-wakes":
            return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.userMessageId') GLOB 'message:delegated-task-pause:*'
                    ELSE 0 END
              `;
          case "unread-steers":
            return sql`
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                WHERE item.type = 'user_message' AND item.status = 'pending'
                  AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                  AND CASE WHEN json_valid(item.payload_json)
                    THEN json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer')
                    ELSE 0 END
              `;
          case "delegated-completions":
            return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE CASE WHEN json_valid(payload_json)
                  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                  ELSE 0 END
              `;
          case "subagent-results":
            return sql`
                SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
                WHERE CASE WHEN json_valid(child.payload_json) THEN
                  json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
                  AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
                  ELSE 0 END
                  AND (EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents AS task
                    WHERE task.child_thread_id = child.thread_id AND task.origin = 'app_owned'
                      AND task.status = 'paused'
                  ) OR EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS requested
                    JOIN orchestration_v2_projection_subagents AS task
                      ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
                    WHERE requested.thread_id = child.thread_id
                      AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                      AND task.child_thread_id = child.thread_id
                      AND json_extract(task.payload_json, '$.origin') = 'app_owned'
                      AND json_extract(task.payload_json, '$.result') IS NULL
                  ) OR (
                    -- The original task still waits for the latest unheld work.
                    (SELECT status FROM orchestration_v2_projection_runs
                     WHERE thread_id = child.thread_id
                       AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
                     ORDER BY ordinal DESC LIMIT 1
                    ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                    AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_context_transfers
                    WHERE source_thread_id = child.thread_id
                      AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                      AND type = 'subagent_result'
                  )))
              `;
          case "restart-continuations":
            return sql`
                SELECT thread_id FROM (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_sessions AS sessions
                  JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                    ON bindings.provider_session_id = sessions.provider_session_id
                  WHERE sessions.status NOT IN ('stopped', 'error')
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_provider_sessions AS sessions
                  WHERE status NOT IN ('stopped', 'error') AND thread_id IS NOT NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                      WHERE bindings.provider_session_id = sessions.provider_session_id
                    )
                )
                -- A live session alone continues nothing: restartContinuationRun
                -- also needs an active provider thread or open background work.
                WHERE thread_id IN (
                  SELECT thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE status = 'active'
                    OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_turn_items
                  WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND status IN ('pending', 'running', 'waiting')
                )
                UNION
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'starting'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
                    ELSE 0 END
              `;
          case "runtime":
            return sql`
                WITH pending_provider_threads AS MATERIALIZED (
                  SELECT provider_thread_id, thread_id, owner_node_id
                  FROM orchestration_v2_projection_provider_threads
                  WHERE status = 'active'
                    OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                      ELSE 0 END
                )
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status IN ('preparing', 'starting', 'running', 'waiting')
                UNION
                -- A held queue already went through recovery; rereading it on
                -- every boot costs a projection read per held thread.
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE status = 'queued'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
                    ELSE 1 END
                UNION
                SELECT thread_id FROM orchestration_v2_projection_runtime_requests
                WHERE status = 'pending'
                UNION
                -- One bound thread stops a session; the other arms select the
                -- bound threads with work, so idle threads on a shared session stay out.
                SELECT (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_session_bindings AS bindings
                  JOIN orchestration_v2_projection_threads AS threads
                    ON threads.thread_id = bindings.thread_id
                  WHERE bindings.provider_session_id = sessions.provider_session_id
                    AND threads.deleted_at IS NULL
                  ORDER BY bindings.thread_id LIMIT 1
                )
                FROM orchestration_v2_projection_provider_sessions AS sessions
                WHERE sessions.status NOT IN ('stopped', 'error')
                  OR (sessions.status = 'error' AND CASE WHEN json_valid(sessions.payload_json)
                    THEN json_array_length(sessions.payload_json, '$.extensionStatuses') > 0
                    ELSE 0 END)
                UNION
                -- A detach drops the binding but keeps the session's status.
                SELECT sessions.thread_id
                FROM orchestration_v2_projection_provider_sessions AS sessions
                WHERE sessions.status NOT IN ('stopped', 'error')
                  AND sessions.thread_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                    WHERE bindings.provider_session_id = sessions.provider_session_id
                  )
                UNION
                SELECT thread_id FROM pending_provider_threads
                UNION
                SELECT nodes.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_nodes AS nodes
                  ON nodes.node_id = pending_provider_threads.owner_node_id
                UNION
                SELECT subagents.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
                -- A delegated task's provider thread belongs to its child thread.
                WHERE subagents.origin = 'provider_native'
                UNION
                SELECT subagents.child_thread_id FROM orchestration_v2_projection_subagents AS subagents
                WHERE subagents.child_thread_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_nodes AS node
                      ${LIVE_NODES_INDEX}
                    WHERE node.thread_id = subagents.child_thread_id
                      AND node.status IN ('pending', 'starting', 'running', 'waiting')
                      AND node.run_id IS NULL
                      AND node.kind = 'root_turn'
                  )
                UNION
                -- No native subagent outlives the provider process that ran it.
                SELECT thread_id FROM orchestration_v2_projection_subagents
                WHERE origin = 'provider_native'
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION
                SELECT thread_id FROM orchestration_v2_effect_outbox
                WHERE status IN ('pending', 'running')
              `;
        }
      })();
      const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND thread_id IN (${candidates})
            ${projects?.include === undefined ? sql`` : sql`AND project_id IN (SELECT value FROM json_each(${encodeIdList(projects.include)}))`}
            ${projects?.exclude === undefined ? sql`` : sql`AND project_id NOT IN (SELECT value FROM json_each(${encodeIdList(projects.exclude)}))`}
            ${kind === "queued-runs" ? sql`AND archived_at IS NULL` : sql``}
          ORDER BY updated_at ASC, thread_id ASC
        `;
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getUnreadableThreadIds = Effect.fn("ProjectionStore.getUnreadableThreadIds")(
    function* () {
      const actualThreadIds = new Set<ThreadId>();
      const unreadable = new Set<ThreadId>();
      const forkChildren = new Map<ThreadId, Array<ThreadId>>();
      const tables: ReadonlyArray<{
        readonly name: string;
        readonly id: string;
        readonly decode: (
          payload: string,
          entityId: string,
        ) => Effect.Effect<unknown, Schema.SchemaError>;
      }> = [
        {
          name: "threads",
          id: "thread_id",
          decode: (payload: string, entityId: string) =>
            decodeThreadPayload(payload).pipe(
              Effect.tap((thread) =>
                Effect.sync(() => {
                  if (thread.forkedFrom?.type !== "run") return;
                  const sourceId = thread.forkedFrom.threadId;
                  const children = forkChildren.get(sourceId) ?? [];
                  children.push(ThreadId.make(entityId));
                  forkChildren.set(sourceId, children);
                }),
              ),
            ),
        },
        { name: "runs", id: "run_id", decode: (payload) => decodeRunPayload(payload) },
        {
          name: "run_attempts",
          id: "attempt_id",
          decode: (payload) => decodeRunAttemptPayload(payload),
        },
        { name: "nodes", id: "node_id", decode: (payload) => decodeNodePayload(payload) },
        {
          name: "subagents",
          id: "subagent_id",
          decode: (payload) => decodeSubagentPayload(payload),
        },
        {
          name: "provider_sessions",
          id: "provider_session_id",
          decode: (payload) => decodeProviderSessionPayload(payload),
        },
        {
          name: "provider_threads",
          id: "provider_thread_id",
          decode: (payload) => decodeProviderThreadPayload(payload),
        },
        {
          name: "provider_turns",
          id: "provider_turn_id",
          decode: (payload) => decodeProviderTurnPayload(payload),
        },
        {
          name: "runtime_requests",
          id: "runtime_request_id",
          decode: (payload) => decodeRuntimeRequestPayload(payload),
        },
        {
          name: "messages",
          id: "message_id",
          decode: (payload) => decodeMessagePayload(payload),
        },
        { name: "plans", id: "plan_id", decode: (payload) => decodePlanJson(payload) },
        {
          name: "turn_items",
          id: "turn_item_id",
          decode: (payload) => decodeTurnItemPayload(payload),
        },
        {
          name: "checkpoint_scopes",
          id: "scope_id",
          decode: (payload) => decodeCheckpointScopePayload(payload),
        },
        {
          name: "context_handoffs",
          id: "context_handoff_id",
          decode: (payload) => decodeContextHandoffPayload(payload),
        },
        {
          name: "context_transfers",
          id: "context_transfer_id",
          decode: (payload) => decodeContextTransferPayload(payload),
        },
      ];
      const pageSize = 500;
      for (const table of tables) {
        let afterRowId = 0;
        while (true) {
          const rows = yield* sql<{
            readonly row_id: number;
            readonly entity_id: string;
            readonly thread_id: string | null;
            readonly target_thread_id: string | null;
            readonly payload_json: string;
          }>`
              SELECT rowid AS row_id, ${sql(table.id)} AS entity_id,
                ${sql(table.name === "context_transfers" ? "source_thread_id" : "thread_id")} AS thread_id,
                ${table.name === "context_transfers" ? sql`target_thread_id` : sql`NULL`} AS target_thread_id,
                payload_json
              FROM ${sql(`orchestration_v2_projection_${table.name}`)}
              WHERE rowid > ${afterRowId}
              ORDER BY rowid ASC LIMIT ${pageSize}
            `;
          for (const row of rows) {
            if (table.name === "threads") actualThreadIds.add(ThreadId.make(row.entity_id));
            const decoded = yield* Effect.exit(
              Effect.suspend(() => table.decode(row.payload_json, row.entity_id)),
            );
            if (decoded._tag === "Success") continue;
            if (table.name === "provider_sessions") {
              const bindings = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
                  WHERE provider_session_id = ${row.entity_id}
                `;
              for (const binding of bindings) unreadable.add(ThreadId.make(binding.thread_id));
            } else {
              if (row.thread_id !== null) unreadable.add(ThreadId.make(row.thread_id));
              if (row.target_thread_id !== null)
                unreadable.add(ThreadId.make(row.target_thread_id));
            }
            if (table.name === "provider_threads") {
              const owners = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_nodes
                  WHERE node_id = (
                    SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${row.entity_id}
                  )
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_subagents
                  WHERE provider_thread_id = ${row.entity_id}
                `;
              for (const owner of owners) unreadable.add(ThreadId.make(owner.thread_id));
            }
          }
          if (rows.length < pageSize) break;
          afterRowId = rows[rows.length - 1]!.row_id;
          yield* Effect.yieldNow;
        }
      }
      const pending = [
        ...unreadable,
        ...[...forkChildren.keys()].filter((sourceId) => !actualThreadIds.has(sourceId)),
      ];
      for (let index = 0; index < pending.length; index += 1) {
        for (const childId of forkChildren.get(pending[index]!) ?? []) {
          if (unreadable.has(childId)) continue;
          unreadable.add(childId);
          pending.push(childId);
        }
      }
      return [...unreadable].filter((threadId) => actualThreadIds.has(threadId)).sort();
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* getThread(threadId);
          const runs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} ORDER BY ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
          const attempts = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} ORDER BY run_id ASC, attempt_ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeRunAttemptPayload, threadId)));
          const nodes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_nodes
              -- Look up the root node by key, not every node in the thread.
              INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
              WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));
          // Only the completed provider-native ones are routed. A long thread holds thousands of delegated ones.
          const subagents = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'completed' ORDER BY subagent_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
          const providerThreads = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)));
          const providerTurns = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_turns
              WHERE thread_id = ${threadId} ORDER BY provider_thread_id ASC, ordinal ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderTurnPayload, threadId)));
          const checkpointScopes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId)));
          const contextHandoffs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_handoffs
              WHERE thread_id = ${threadId} ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId)));
          // The fork into this thread and the transfers its handoffs came from, not the thousands of delegated results.
          const contextTransfers = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_transfers
              WHERE (target_thread_id = ${threadId} AND type = 'fork')
                OR context_transfer_id IN (
                  SELECT json_extract(payload_json, '$.transferId')
                  FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
                )
              ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId)));
          const turnItems = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_turn_items
              -- Look up one run's items by key, not by walking the thread's whole history in ordinal order.
              INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
              WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
          const providerSessions = yield* sql<PayloadRow>`
              SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
              INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                ON bindings.provider_session_id = sessions.provider_session_id
              WHERE bindings.thread_id = ${threadId}
              ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId)));
          const run = runs.find((source) => source.id === runId);
          const unsentSource = unsentManualContinuationSource(run, {
            runs,
            attempts,
            providerTurns,
          });
          const messageIds = [run, unsentSource].flatMap((source) =>
            source === undefined ? [] : [source.userMessageId],
          );
          // Earlier slash command turns defer context too; isSlashCommandMessage narrows the match.
          const messages = yield* sql<PayloadRow>`
              SELECT payload_json FROM (
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND message_id IN ${sql.in(messageIds)}
                UNION
                SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
              ) ORDER BY created_at ASC, message_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
          const conversation = yield* sql<{ present: number }>`
              SELECT EXISTS(
                SELECT 1 FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND role = 'user'
                    AND (lower(trim(json_extract(payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) <> '/compact'
                      OR json_array_length(payload_json, '$.attachments') > 0)
              ) AS present
            `;
          return {
            hasConversation:
              conversation[0]?.present === 1 ||
              inheritsForkConversation({ thread, contextTransfers, contextHandoffs }),
            thread,
            runs,
            attempts,
            nodes,
            subagents,
            providerSessions,
            providerThreads,
            providerTurns,
            messages,
            checkpointScopes,
            contextHandoffs,
            contextTransfers,
            turnItems,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = Effect.fn(
    "ProjectionStore.getTurnStartHistory",
  )(
    function* (threadId, runIds) {
      const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type IN ('user_message','assistant_message','command_execution','error',
              'run_interrupt_result','file_change','proposed_plan','subagent','todo_list','compaction','dynamic_tool')
            AND ${runIds === undefined ? sql`1` : sql`run_id IN ${sql.in(runIds)}`}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
      return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
    },
    (effect, threadId, _runIds) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  const getThreadProjection: ProjectionStoreV2Shape["getThreadProjection"] = (threadId) =>
    sql
      .withTransaction(readProjection(threadId, new Set()))
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getRuntimeRecoveryProjection: ProjectionStoreV2Shape["getRuntimeRecoveryProjection"] =
    Effect.fn("ProjectionStore.getRuntimeRecoveryProjection")(
      function* (threadId) {
        const threadRows = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `;
        if (threadRows[0] === undefined) {
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        const thread = yield* decodeThreadPayload(threadRows[0].payload_json);
        // One worker round trip and one SQLite snapshot; decisions still read after the prior commit.
        const queries = {
          runs: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs AS run
              WHERE run.thread_id = ${threadId}
                AND (
                  run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  OR run.run_id = (
                    SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
                    WHERE latest.thread_id = ${threadId}
                    ORDER BY latest.ordinal DESC LIMIT 1
                  )
                  -- Retain the latest ended run for each provider thread with lost
                  -- background work, including owners used before a handoff. An
                  -- unfinished run is read above and may prove never started.
                  OR run.run_id IN (
                    SELECT (
                      SELECT ended.run_id FROM orchestration_v2_projection_runs AS ended
                      WHERE ended.thread_id = ${threadId}
                        AND ended.provider_thread_id = roster.provider_thread_id
                        AND ended.status NOT IN (
                          'queued', 'preparing', 'starting', 'running', 'waiting', 'rolled_back'
                        )
                        -- A run that never started (see neverStarted) owns no work.
                        AND NOT (
                          json_type(ended.payload_json, '$.startedAt') = 'null'
                          AND json_type(ended.payload_json, '$.restartContinuationOfRunId') IS NULL
                        )
                      ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC,
                        ended.ordinal DESC
                      LIMIT 1
                    )
                    FROM orchestration_v2_projection_provider_threads AS roster
                    WHERE roster.thread_id = ${threadId}
                      AND CASE WHEN json_valid(roster.payload_json)
                        THEN json_array_length(roster.payload_json, '$.pendingBackgroundTasks') > 0
                        ELSE 0 END
                  )
                  OR run.run_id IN (
                    SELECT item.run_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                      AND item.run_id IS NOT NULL
                  )
                )
              ORDER BY run.ordinal ASC
            `,
          attempts: sql<PayloadRow>`
              SELECT attempt.payload_json
              FROM orchestration_v2_projection_run_attempts AS attempt
              WHERE attempt.thread_id = ${threadId}
                AND attempt.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
              ORDER BY attempt.run_id ASC, attempt.attempt_ordinal ASC
            `,
          nodes: sql<PayloadRow>`
              SELECT node.payload_json FROM orchestration_v2_projection_nodes AS node
                ${LIVE_NODES_INDEX}
              WHERE node.thread_id = ${threadId}
                AND node.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  (node.run_id IS NULL AND node.kind = 'root_turn')
                  OR node.node_id IN (
                    SELECT node_id FROM orchestration_v2_projection_runtime_requests
                    WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
                  )
                  OR node.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT item.node_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT subagent_id FROM orchestration_v2_projection_subagents
                    WHERE thread_id = ${threadId} AND origin = 'provider_native'
                      AND status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
            `,
          subagents: sql<PayloadRow>`
              SELECT subagent.payload_json FROM orchestration_v2_projection_subagents AS subagent
              WHERE subagent.thread_id = ${threadId}
                AND subagent.status IN ('pending', 'starting', 'running', 'waiting', 'paused')
                AND (
                  subagent.origin = 'provider_native'
                  OR subagent.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR subagent.subagent_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(subagent.started_at, ''), subagent.subagent_id ASC
            `,
          providerSessions: sql<PayloadRow>`
              SELECT session.payload_json
              FROM orchestration_v2_projection_provider_sessions AS session
              WHERE (
                  session.provider_session_id IN (
                    SELECT binding.provider_session_id
                    FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.thread_id = ${threadId}
                  )
                  AND (
                    session.status NOT IN ('stopped', 'error')
                    OR (session.status = 'error' AND CASE WHEN json_valid(session.payload_json)
                      THEN json_array_length(session.payload_json, '$.extensionStatuses') > 0
                      ELSE 0 END)
                    OR session.provider_session_id IN (
                      SELECT provider_thread.provider_session_id
                      FROM orchestration_v2_projection_provider_threads AS provider_thread
                      WHERE provider_thread.provider_thread_id IN (
                        SELECT run.provider_thread_id
                        FROM orchestration_v2_projection_runs AS run
                        WHERE run.thread_id = ${threadId}
                          AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                    )
                  )
                )
                -- This thread detached it, which keeps its status. Its process
                -- did not outlive the server either, so recovery stops it.
                OR (
                  session.thread_id = ${threadId}
                  AND session.status NOT IN ('stopped', 'error')
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.provider_session_id = session.provider_session_id
                  )
                )
              ORDER BY session.updated_at ASC, session.provider_session_id ASC
            `,
          providerThreads: sql<PayloadRow>`
              SELECT provider_thread.payload_json
              FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.provider_thread_id IN (
                  SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE thread_id = ${threadId}
                  UNION
                  -- Start with non-null owners; a thread can have a large settled node history.
                  SELECT owned.provider_thread_id
                  FROM orchestration_v2_projection_provider_threads AS owned
                    INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                  CROSS JOIN orchestration_v2_projection_nodes AS owner
                    ON owner.node_id = owned.owner_node_id
                  WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
                  UNION
                  SELECT provider_thread_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
                    AND origin = 'provider_native'
                )
                AND (
                  provider_thread.status = 'active'
                  OR CASE WHEN json_valid(provider_thread.payload_json)
                    THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${threadId}
                      AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR provider_thread.provider_thread_id IN (
                    SELECT item.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  -- A native subagent's item names its own provider thread; the
                  -- run that waits on it (see awaitingProviderThreadId) is woken.
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                    JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
            `,
          providerTurns: sql<PayloadRow>`
              SELECT provider_turn.payload_json
              FROM orchestration_v2_projection_provider_turns AS provider_turn
              WHERE provider_turn.thread_id = ${threadId}
                AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  provider_turn.run_attempt_id IN (
                    SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                    WHERE thread_id = ${threadId}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                  )
                  OR (
                    provider_turn.run_attempt_id IS NULL
                    AND provider_turn.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
            `,
          runtimeRequests: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status = 'pending'
              ORDER BY created_at ASC, runtime_request_id ASC
            `,
          // CROSS JOIN keeps empty run cohorts out of message history; the run index bounds each lookup.
          messages: sql<PayloadRow>`
              SELECT message.payload_json FROM orchestration_v2_projection_runs AS message_run
              CROSS JOIN orchestration_v2_projection_messages AS message
                INDEXED BY orchestration_v2_projection_messages_run_idx ON message.run_id = message_run.run_id
              WHERE message_run.thread_id = ${threadId}
                AND message_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND message.thread_id = ${threadId} AND message.streaming = 1
              ORDER BY message.created_at ASC, message.message_id ASC
            `,
          turnItems: sql<PayloadRow>`
              SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = ${threadId}
                AND item.status IN ('pending', 'running', 'waiting')
                AND (
                  item.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  OR (
                    item.type = 'user_input_request'
                    AND json_extract(item.payload_json, '$.requestId') IN (
                      SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
                      WHERE thread_id = ${threadId} AND status = 'pending' AND kind = 'user_input'
                    )
                  )
                  OR (
                    item.run_id IS NULL
                    AND item.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY item.ordinal ASC, item.turn_item_id ASC
            `,
        };
        const sections = Object.entries(queries).map(
          ([section, query]) => sql`
              SELECT ${section} AS section, payload_json, row_number() OVER () AS position
              FROM (${query})
            `,
        );
        const rows = yield* sql<PayloadRow & { readonly section: string }>`
            ${sql.join(" UNION ALL ", false)(sections)}
            ORDER BY section, position
          `;
        const readRows = (section: keyof typeof queries) =>
          rows.filter((row) => row.section === section);
        const [
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(readRows("runs")),
          decodeRows(decodeRunAttemptPayload, threadId)(readRows("attempts")),
          decodeRows(decodeNodePayload, threadId)(readRows("nodes")),
          decodeRows(decodeSubagentPayload, threadId)(readRows("subagents")),
          decodeRows(decodeProviderSessionPayload, threadId)(readRows("providerSessions")),
          decodeRows(decodeProviderThreadPayload, threadId)(readRows("providerThreads")),
          decodeRows(decodeProviderTurnPayload, threadId)(readRows("providerTurns")),
          decodeRows(decodeRuntimeRequestPayload, threadId)(readRows("runtimeRequests")),
          decodeRows(decodeMessagePayload, threadId)(readRows("messages")),
          decodeRows(decodeTurnItemPayload, threadId)(readRows("turnItems")),
        ]);
        return {
          thread,
          runs,
          attempts,
          nodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        } satisfies ProjectionRuntimeRecoveryState;
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isProjectionStoreThreadNotFoundError(cause)
              ? cause
              : new ProjectionStoreReadError({ threadId, cause }),
          ),
        ),
    );

  const selectThread = (threadId: ThreadId) =>
    sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined ? Effect.succeed(null) : decodeThreadPayload(rows[0].payload_json),
      ),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );

  const getThread: ProjectionStoreV2Shape["getThread"] = Effect.fn("ProjectionStore.getThread")(
    function* (threadId) {
      const thread = yield* selectThread(threadId);
      if (thread === null) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      return thread;
    },
  );

  const findThread: ProjectionStoreV2Shape["findThread"] = Effect.fn("ProjectionStore.findThread")(
    selectThread,
  );

  const requireThread = Effect.fn("ProjectionStore.requireThread")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
      `;
    if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
  });
  const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
    isProjectionStoreThreadNotFoundError(cause)
      ? cause
      : new ProjectionStoreReadError({ threadId, cause });

  const getPendingNativeUserInputs: ProjectionStoreV2Shape["getPendingNativeUserInputs"] = (
    threadId,
    providerTurnId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND kind = 'user_input' AND status = 'pending'
        `;
          const runtimeRequests = (yield* decodeRows(
            decodeRuntimeRequestPayload,
            threadId,
          )(rows)).filter((request) => request.responseCapability.type !== "message");
          if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
          const nodeRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND ${sql.in(
            "node_id",
            runtimeRequests.map((request) => request.nodeId),
          )}
        `;
          const itemRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND type = 'user_input_request'
        `;
          const requestIds = new Set(runtimeRequests.map((request) => request.id));
          return {
            runtimeRequests,
            nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
            turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
              (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
            ),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`;
          return rows[0] === undefined ? undefined : yield* decodePlanJson(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
    Effect.fn("ProjectionStore.hasUnpairedRunInterruptRequest")(
      function* (threadId, requestId, resultId) {
        const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId}
        ) AS pending
      `;
        return rows[0]?.pending === 1;
      },
      (effect, threadId, _requestId, _resultId) =>
        effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

  const getSubagentStatuses: ProjectionStoreV2Shape["getSubagentStatuses"] = Effect.fn(
    "ProjectionStore.getSubagentStatuses",
  )(
    function* (threadId, subagentIds) {
      if (subagentIds.length === 0) return [];
      const rows = yield* sql<{ readonly subagent_id: NodeId; readonly status: string }>`
          SELECT subagent_id, status FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${threadId}
            AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(subagentIds)}))`;
      return rows.map((row) => ({ subagentId: row.subagent_id, status: row.status }));
    },
    (effect, threadId, _subagentIds) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const hasRunInterruptRequest: ProjectionStoreV2Shape["hasRunInterruptRequest"] = Effect.fn(
    "ProjectionStore.hasRunInterruptRequest",
  )(
    function* (threadId, runId) {
      yield* requireThread(threadId);
      // The literal type lets SQLite use the partial stop-request index.
      const rows = yield* sql<{ readonly found: number }>`
          SELECT 1 AS found FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND type = 'run_interrupt_request'
          LIMIT 1`;
      return rows.length > 0;
    },
    (effect, threadId, _runId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const isNodeStored: ProjectionStoreV2Shape["isNodeStored"] = Effect.fn(
    "ProjectionStore.isNodeStored",
    { attributes: routineSpan },
  )(
    function* (node) {
      const payloadJson = yield* encodeNodePayload(node);
      const cache = (yield* ProviderBatchProjectionState)?.nodeReads;
      if (cache?.has(node.id)) return cache.get(node.id) === payloadJson;
      const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id}
        `;
      cache?.set(node.id, rows[0]?.payload_json);
      return rows[0]?.payload_json === payloadJson;
    },
    (effect, node) => effect.pipe(Effect.mapError(controlReadError(node.threadId))),
  );

  const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `;
          return rows[0] === undefined
            ? undefined
            : yield* decodeRuntimeRequestPayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
    threadId,
    target,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const [threadRows, turnRows, attemptRows, messageRows] = yield* Effect.all([
            sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${target.providerThreadId} AND (
              thread_id = ${threadId}
              OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
              OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId})
            )`,
            sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
            target.attemptId === undefined
              ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
              : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId}`,
            target.messageId === undefined
              ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
              : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND message_id = ${target.messageId}`,
          ]);
          const providerThread =
            threadRows[0] === undefined
              ? undefined
              : yield* decodeProviderThreadPayload(threadRows[0].payload_json);
          const providerTurn =
            turnRows[0] === undefined
              ? undefined
              : yield* decodeProviderTurnPayload(turnRows[0].payload_json);
          const attempt =
            attemptRows[0] === undefined
              ? undefined
              : yield* decodeRunAttemptPayload(attemptRows[0].payload_json);
          const message =
            messageRows[0] === undefined
              ? undefined
              : yield* decodeMessagePayload(messageRows[0].payload_json);
          let run: OrchestrationV2Run | undefined;
          if (target.messageId !== undefined && providerTurn !== undefined) {
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.activeAttemptId') IS ${providerTurn.runAttemptId}
            ORDER BY ordinal ASC LIMIT 1`;
            if (rows[0] !== undefined) run = yield* decodeRunPayload(rows[0].payload_json);
          }
          return { providerThread, providerTurn, attempt, message, run };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`;
          const run =
            rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
          if (run === undefined) return { run, providerThread: undefined, providerTurn: undefined };
          const threadRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`;
          const turnRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
          WHERE provider_thread_id = ${run.providerThreadId}
            AND run_attempt_id = ${run.activeAttemptId}
            AND node_id = ${run.rootNodeId}
            AND status = 'running'`;
          return {
            run,
            providerThread:
              threadRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(threadRows[0].payload_json),
            providerTurn:
              turnRows[0] === undefined
                ? undefined
                : yield* decodeProviderTurnPayload(turnRows[0].payload_json),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getThreadProviderContext: ProjectionStoreV2Shape["getThreadProviderContext"] = (
    threadId,
    targetInstanceId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* getThread(threadId);
          const sessionRows = yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId}
          ORDER BY session.updated_at ASC, session.provider_session_id ASC
        `;
          const threadRows =
            targetInstanceId === undefined
              ? []
              : yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${thread.activeProviderThreadId}
             OR provider_thread_id = (
               SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
               WHERE thread_id = ${threadId} AND owner_node_id IS NULL
                 AND provider_instance_id = ${targetInstanceId}
               ORDER BY updated_at DESC, provider_thread_id ASC LIMIT 1
             )
          ORDER BY updated_at ASC, provider_thread_id ASC
        `;
          return {
            thread,
            providerSessions: yield* decodeRows(
              decodeProviderSessionPayload,
              threadId,
            )(sessionRows),
            providerThreads: yield* decodeRows(decodeProviderThreadPayload, threadId)(threadRows),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRuntimeResponseContext: ProjectionStoreV2Shape["getRuntimeResponseContext"] = (
    threadId,
    requestId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const request = yield* getRuntimeRequest(threadId, requestId);
          if (request === undefined)
            return { request, node: undefined, item: undefined, session: undefined };
          const nodeRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`;
          const itemRows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
          const sessionRows =
            request.responseCapability.type !== "live"
              ? []
              : yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`;
          return {
            request,
            node:
              nodeRows[0] === undefined
                ? undefined
                : yield* decodeNodePayload(nodeRows[0].payload_json),
            item:
              itemRows[0] === undefined
                ? undefined
                : yield* decodeTurnItemPayload(itemRows[0].payload_json),
            session:
              sessionRows[0] === undefined
                ? undefined
                : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getCheckpointContext: ProjectionStoreV2Shape["getCheckpointContext"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const threads = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} LIMIT 1
          `;
          if (threads.length === 0) {
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          }
          const [runs, checkpointScopes] = yield* Effect.all([
            sql`
              SELECT run_id AS id, ordinal, status
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
              ORDER BY ordinal ASC
            `,
            sql`
              SELECT scope_id AS id, run_id AS "runId", kind,
                json_extract(payload_json, '$.cwd') AS cwd,
                json_extract(payload_json, '$.label') AS label,
                json_extract(payload_json, '$.repositoryPath') AS "repositoryPath"
              FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId}
              ORDER BY ordinal_within_parent ASC, scope_id ASC
            `,
          ]);
          return yield* decodeCheckpointContext({ runs, checkpointScopes });
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getRunMessage: ProjectionStoreV2Shape["getRunMessage"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`;
          return rows[0] === undefined
            ? undefined
            : yield* decodeMessagePayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getDelegatedChildControls: ProjectionStoreV2Shape["getDelegatedChildControls"] = (
    threadId,
    { taskIds, windowSize },
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const records = yield* getThreadRecords(
            threadId,
            ["messages", "subagents", "providerThreads"],
            { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
          );
          // Spells migration 84's order and predicate so the window walks that index.
          const windowRows = yield* sql<PayloadRow & { readonly completed_at: string | null }>`
              SELECT payload_json, completed_at FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status <> 'queued'
                AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              ORDER BY (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
              LIMIT ${windowSize}
            `;
          const window = yield* decodeRows(decodeRunPayload, threadId)(windowRows);
          const last = window.length < windowSize ? undefined : window.at(-1);
          const floorCompletedAt = windowRows.at(-1)?.completed_at ?? null;
          // A window ending in unfinished runs bounds nothing, so read the whole thread.
          const floor = floorCompletedAt === null ? undefined : last;
          const rest = yield* (
            last !== undefined && floor === undefined
              ? sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}`
              : sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              UNION
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND json_valid(payload_json)
                AND (
                  json_extract(payload_json, '$.workspacePreparation.type') = 'worktree'
                  OR json_extract(payload_json, '$.delegatedTaskId')
                    IN (SELECT value FROM json_each(${encodeIdList(taskIds)}))
                )
              UNION
              -- Unstarted cancelled runs are outside the window's index.
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'cancelled'
                ${floor === undefined ? sql`` : sql`AND (completed_at IS NULL OR completed_at >= ${floorCompletedAt})`}`
          ).pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
          const runs = new Map([...window, ...rest].map((run) => [run.id, run]));
          const requested = new Set<RunId>();
          for (;;) {
            const wakeRunIds = [
              ...new Set(
                records.messages.flatMap((message) =>
                  message.runId !== null &&
                  message.delegatedCompletion !== undefined &&
                  runs.has(message.delegatedCompletion.parentRunId) &&
                  !runs.has(message.runId) &&
                  !requested.has(message.runId)
                    ? [message.runId]
                    : [],
                ),
              ),
            ];
            if (wakeRunIds.length === 0) break;
            for (const id of wakeRunIds) requested.add(id);
            const wakes = yield* getThreadRecords(threadId, ["runs"], { runIds: wakeRunIds });
            for (const run of wakes.runs) runs.set(run.id, run);
          }
          return {
            ...records,
            runs: [...runs.values()].toSorted((a, b) => a.ordinal - b.ordinal),
            runsFloor: floor,
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRun: ProjectionStoreV2Shape["getRun"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND thread_id = ${threadId}`;
          return rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued'
                AND (json_extract(payload_json, '$.queueHeld') IS NOT 1
                  OR json_extract(payload_json, '$.drainHeld') IS 1))
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'starting', 'running', 'waiting'))`;
          return rows.length > 0;
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getHeldQueuedRuns: ProjectionStoreV2Shape["getHeldQueuedRuns"] = (threadId) =>
    sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND status = 'queued'
          AND json_extract(payload_json, '$.queueHeld') IS 1
        ORDER BY ordinal ASC
      `.pipe(
      Effect.flatMap(decodeRows(decodeRunPayload, threadId)),
      Effect.mapError(controlReadError(threadId)),
    );

  const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  // Tool output reaches the export unchanged, so the bytes of its text, also inside a structured
  // result, are a floor for the export. Other stored bytes are not: decoding drops fields. A
  // rolled back run is the only way the export hides a tool row, and rows a fork inherits only
  // add to it. The output sum parses payloads, so it runs only when the tool rows exceed `limit`.
  const getTranscriptByteFloor: ProjectionStoreV2Shape["getTranscriptByteFloor"] = (
    threadId,
    limit,
  ) =>
    sql<{ bytes: number }>`
        WITH tool_rows AS (
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type IN ('command_execution', 'dynamic_tool')
            AND (run_id IS NULL OR run_id NOT IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'rolled_back'
            ))
        )
        SELECT CASE
          WHEN (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM tool_rows) <= ${limit}
            THEN 0
          ELSE (
            -- json_valid is false past SQLite's nesting limit, where json_tree would fail.
            SELECT COALESCE(SUM(CASE WHEN json_valid(payload_json) THEN (
              SELECT COALESCE(SUM(octet_length(leaf.value)), 0)
              FROM json_tree(tool_rows.payload_json, '$.output') AS leaf
              WHERE leaf.type = 'text'
            ) ELSE 0 END), 0)
            FROM tool_rows
          )
        END AS bytes
      `.pipe(
      Effect.map((rows) => rows[0]?.bytes ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  const listPausedDelegatedTasks = Effect.fn("ProjectionStore.listPausedDelegatedTasks")(
    function* () {
      const rows = yield* sql<PayloadRow & { readonly thread_id: string }>`
        SELECT task.payload_json, task.thread_id
        FROM orchestration_v2_projection_subagents task
        JOIN orchestration_v2_projection_threads parent ON parent.thread_id = task.thread_id
        JOIN orchestration_v2_projection_threads child ON child.thread_id = task.child_thread_id
        WHERE task.origin = 'app_owned' AND task.status = 'paused'
          AND parent.deleted_at IS NULL AND child.deleted_at IS NULL
      `;
      return (yield* Effect.forEach(rows, (row) =>
        isolateDisplayRow(decodeSubagentPayload(row.payload_json), {
          threadId: ThreadId.make(row.thread_id),
          record: "paused delegated task",
        }),
      )).filter((task) => task !== null);
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getRunCount: ProjectionStoreV2Shape["getRunCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  const getSubagentCount: ProjectionStoreV2Shape["getSubagentCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  const SubagentPageCursor = Schema.fromJsonString(
    Schema.Struct({
      sortAt: Schema.String,
      subagentId: Schema.String,
    }),
  );
  const decodeSubagentPageCursor = Schema.decodeUnknownOption(SubagentPageCursor);
  const encodeSubagentPageCursor = Schema.encodeEffect(SubagentPageCursor);
  const noScopedPayloadRows: ReadonlyArray<ScopedPayloadRow> = [];
  const firstDecodedByScope = Effect.fnUntraced(function* <A, B, E>(
    rows: ReadonlyArray<ScopedPayloadRow>,
    decode: (json: string) => Effect.Effect<A, E>,
    pick: (decoded: A) => B | null,
  ) {
    const byScope = new Map<string, B>();
    for (const row of rows) {
      if (byScope.has(row.scope_id)) continue;
      const decoded = yield* decode(row.payload_json).pipe(Effect.orElseSucceed(() => null));
      const value = decoded === null ? null : pick(decoded);
      if (value !== null) byScope.set(row.scope_id, value);
    }
    return byScope;
  });
  // Subagent activity summaries, keyed by child thread or by native subagent node.
  const readSubagentWork = Effect.fnUntraced(function* (
    column: "node_id" | "thread_id",
    ids: ReadonlyArray<string>,
    failedIds: ReadonlyArray<string>,
    scope: (ids: ReadonlyArray<string>) => Statement.Fragment,
  ) {
    const key = sql(column);
    const latest = (
      table: string,
      scopeIds: ReadonlyArray<string>,
      where: Statement.Fragment,
      order: Statement.Fragment,
    ) =>
      scopeIds.length === 0
        ? Effect.succeed(noScopedPayloadRows)
        : sql<ScopedPayloadRow>`
              WITH ranked AS (
                SELECT
                  rowid AS row_id,
                  ROW_NUMBER() OVER (PARTITION BY ${key} ORDER BY ${order}) AS rn
                FROM ${sql(table)}
                WHERE ${scope(scopeIds)}
                  AND ${where}
              )
              SELECT latest.${key} AS scope_id, latest.payload_json
              FROM ranked
              JOIN ${sql(table)} latest ON latest.rowid = ranked.row_id
              WHERE ranked.rn = 1
            `;
    const toolCountRows =
      ids.length === 0
        ? []
        : yield* sql<{ readonly scope_id: string; readonly count: number }>`
              SELECT ${key} AS scope_id, COUNT(*) AS count
              FROM orchestration_v2_projection_turn_items
              WHERE ${scope(ids)}
                AND type IN ('file_change', 'command_execution', 'file_search', 'web_search', 'dynamic_tool')
              GROUP BY ${key}
            `;
    const planRows = yield* latest(
      "orchestration_v2_projection_plans",
      ids,
      sql`kind = 'todo_list'`,
      sql`rowid DESC`,
    );
    const turnRows = yield* latest(
      "orchestration_v2_projection_provider_turns",
      ids,
      sql`json_valid(payload_json) AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL`,
      sql`ordinal DESC, rowid DESC`,
    );
    const errorRows = yield* latest(
      "orchestration_v2_projection_turn_items",
      failedIds,
      sql`type = 'error'`,
      sql`updated_at DESC, ordinal DESC, turn_item_id DESC`,
    );
    return {
      toolCallCounts: new Map(toolCountRows.map((row) => [row.scope_id, row.count] as const)),
      planProgress: yield* firstDecodedByScope(planRows, decodePlanJson, (plan) =>
        plan.kind === "todo_list" ? planProgressFromSteps(plan.steps) : null,
      ),
      tokenUsage: yield* firstDecodedByScope(
        turnRows,
        decodeProviderTurnPayload,
        tokenUsageFromProviderTurn,
      ),
      failures: yield* firstDecodedByScope(errorRows, decodeTurnItemPayload, (item) =>
        item.type === "error"
          ? {
              summary: truncateBoundedText(
                item.failure.message,
                SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
              ),
              failureClass: truncateBoundedText(
                item.failure.class,
                SUBAGENT_FAILURE_CLASS_MAX_CHARS,
              ),
            }
          : null,
      ),
    };
  });
  const listThreadSubagentsPage: ProjectionStoreV2Shape["listThreadSubagentsPage"] = Effect.fn(
    "ProjectionStore.listThreadSubagentsPage",
  )(
    function* (input) {
      const limit = Math.max(1, Math.min(100, input.limit ?? 100));
      let parsedCursor: { readonly sortAt: string; readonly subagentId: string } | undefined;
      if (input.cursor !== undefined) {
        const decoded = Base64Url.decodeString(input.cursor);
        if (Result.isSuccess(decoded)) {
          const parsed = decodeSubagentPageCursor(decoded.success);
          if (parsed._tag === "Some") {
            parsedCursor = parsed.value;
          }
        }
      }
      const rows = yield* sql<{
        readonly subagent_id: string;
        readonly sort_at: string;
        readonly payload_json: string;
      }>`
          SELECT
            subagent_id,
            COALESCE(started_at, updated_at) AS sort_at,
            payload_json
          FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${input.threadId}${
            parsedCursor === undefined
              ? sql``
              : sql` AND (
                  COALESCE(started_at, updated_at) < ${parsedCursor.sortAt}
                  OR (
                    COALESCE(started_at, updated_at) = ${parsedCursor.sortAt}
                    AND subagent_id < ${parsedCursor.subagentId}
                  )
                )`
          }
          ORDER BY COALESCE(started_at, updated_at) DESC, subagent_id DESC
          LIMIT ${limit + 1}
        `;
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const decodedSubagents = yield* decodeRows(decodeSubagentPayload, input.threadId)(pageRows);

      // Compute deterministic waveId (`${runId}:wave-${batchIndex}`) matching SubagentActivityHub
      // from persisted parent run turn-item ordinals (falling back to assistant messages when no
      // subagent turn items were persisted for a run).
      const runIds = [
        ...new Set(
          decodedSubagents
            .map((subagent) => subagent.runId)
            .filter((runId): runId is RunId => runId !== null),
        ),
      ];
      const waveBySubagentId = new Map<string, string>();
      if (runIds.length > 0) {
        const encodedRunIds = encodeIdList(runIds);
        const [runSubagentRows, runTurnItemRows] = yield* Effect.all([
          sql<{
            readonly subagent_id: string;
            readonly run_id: string;
            readonly sort_at: string;
            readonly wave_id: string | null;
          }>`
              SELECT
                subagent_id,
                run_id,
                COALESCE(started_at, updated_at) AS sort_at,
                CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.waveId') END AS wave_id
              FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${input.threadId}
                AND run_id IN (SELECT value FROM json_each(${encodedRunIds}))
              ORDER BY run_id ASC, COALESCE(started_at, updated_at) ASC, subagent_id ASC
            `,
          sql<{
            readonly run_id: string;
            readonly ordinal: number;
            readonly type: string;
            readonly node_id: string | null;
            readonly subagent_id: string | null;
            readonly text: string | null;
          }>`
              SELECT
                run_id,
                ordinal,
                type,
                node_id,
                CASE
                  WHEN type = 'subagent' AND json_valid(payload_json)
                  THEN json_extract(payload_json, '$.subagentId')
                END AS subagent_id,
                CASE
                  WHEN type = 'assistant_message' AND json_valid(payload_json)
                  THEN json_extract(payload_json, '$.text')
                END AS text
              FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${input.threadId}
                AND run_id IN (SELECT value FROM json_each(${encodedRunIds}))
                AND type IN ('subagent', 'assistant_message')
              ORDER BY run_id ASC, ordinal ASC, turn_item_id ASC
            `,
        ]);

        const runSubagentIds = new Map<string, Set<string>>();
        const runSubagentsSorted = new Map<
          string,
          Array<{ readonly subagentId: string; readonly sortAt: string }>
        >();
        for (const row of runSubagentRows) {
          let ids = runSubagentIds.get(row.run_id);
          if (ids === undefined) {
            ids = new Set();
            runSubagentIds.set(row.run_id, ids);
          }
          ids.add(row.subagent_id);
          if (row.wave_id !== null) {
            waveBySubagentId.set(row.subagent_id, row.wave_id);
            continue;
          }
          let list = runSubagentsSorted.get(row.run_id);
          if (list === undefined) {
            list = [];
            runSubagentsSorted.set(row.run_id, list);
          }
          list.push({ subagentId: row.subagent_id, sortAt: row.sort_at });
        }

        const itemsByRun = new Map<string, Array<(typeof runTurnItemRows)[number]>>();
        for (const item of runTurnItemRows) {
          let list = itemsByRun.get(item.run_id);
          if (list === undefined) {
            list = [];
            itemsByRun.set(item.run_id, list);
          }
          list.push(item);
        }

        const runStates = new Map<string, { batchIndex: number; inDelegationBurst: boolean }>();
        const fallbackRunIds: Array<string> = [];

        for (const runId of runIds) {
          const subIds = runSubagentIds.get(runId) ?? new Set<string>();
          const items = itemsByRun.get(runId) ?? [];
          let batchIndex = 0;
          let inDelegationBurst = false;
          for (const item of items) {
            if (item.type === "subagent" && item.subagent_id !== null) {
              if (subIds.has(item.subagent_id) && !waveBySubagentId.has(item.subagent_id)) {
                if (!inDelegationBurst) {
                  batchIndex += 1;
                  inDelegationBurst = true;
                }
                waveBySubagentId.set(item.subagent_id, `${runId}:wave-${batchIndex}`);
              }
            } else if (item.type === "assistant_message") {
              const isParentMessage = item.node_id === null || !subIds.has(item.node_id);
              if (
                isParentMessage &&
                typeof item.text === "string" &&
                item.text.trim().length > 0 &&
                inDelegationBurst
              ) {
                inDelegationBurst = false;
              }
            }
          }
          runStates.set(runId, { batchIndex, inDelegationBurst });
          const allInRun = runSubagentsSorted.get(runId) ?? [];
          if (allInRun.some((entry) => !waveBySubagentId.has(entry.subagentId))) {
            fallbackRunIds.push(runId);
          }
        }

        if (fallbackRunIds.length > 0) {
          const assistantMsgRows = yield* sql<{
            readonly run_id: string;
            readonly node_id: string | null;
            readonly created_at: string;
            readonly text: string | null;
          }>`
              SELECT
                run_id,
                node_id,
                created_at,
                CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.text') END AS text
              FROM orchestration_v2_projection_messages
              WHERE thread_id = ${input.threadId}
                AND run_id IN (SELECT value FROM json_each(${encodeIdList(fallbackRunIds)}))
                AND role = 'assistant'
              ORDER BY run_id ASC, created_at ASC, message_id ASC
            `;
          const messagesByRun = new Map<string, Array<(typeof assistantMsgRows)[number]>>();
          for (const msg of assistantMsgRows) {
            let list = messagesByRun.get(msg.run_id);
            if (list === undefined) {
              list = [];
              messagesByRun.set(msg.run_id, list);
            }
            list.push(msg);
          }

          for (const runId of fallbackRunIds) {
            const subIds = runSubagentIds.get(runId) ?? new Set<string>();
            const state = runStates.get(runId) ?? { batchIndex: 0, inDelegationBurst: false };
            const unassigned = (runSubagentsSorted.get(runId) ?? []).filter(
              (entry) => !waveBySubagentId.has(entry.subagentId),
            );
            const parentMessages = (messagesByRun.get(runId) ?? []).filter(
              (msg) =>
                (msg.node_id === null || !subIds.has(msg.node_id)) &&
                typeof msg.text === "string" &&
                msg.text.trim().length > 0,
            );
            type FallbackEvent =
              | { readonly kind: "subagent"; readonly at: string; readonly subagentId: string }
              | { readonly kind: "message"; readonly at: string };
            const timeline: Array<FallbackEvent> = [
              ...unassigned.map((entry) => ({
                kind: "subagent" as const,
                at: entry.sortAt,
                subagentId: entry.subagentId,
              })),
              ...parentMessages.map((msg) => ({
                kind: "message" as const,
                at: msg.created_at,
              })),
            ].toSorted((left, right) => {
              const cmp = left.at.localeCompare(right.at);
              if (cmp !== 0) return cmp;
              if (left.kind !== right.kind) return left.kind === "subagent" ? -1 : 1;
              return left.kind === "subagent" && right.kind === "subagent"
                ? left.subagentId.localeCompare(right.subagentId)
                : 0;
            });
            for (const event of timeline) {
              if (event.kind === "subagent") {
                if (!state.inDelegationBurst) {
                  state.batchIndex += 1;
                  state.inDelegationBurst = true;
                }
                waveBySubagentId.set(event.subagentId, `${runId}:wave-${state.batchIndex}`);
              } else if (state.inDelegationBurst) {
                state.inDelegationBurst = false;
              }
            }
          }
        }
      }

      const childThreadIds = [
        ...new Set(
          decodedSubagents
            .map((subagent) => subagent.childThreadId)
            .filter((childThreadId): childThreadId is ThreadId => childThreadId !== null),
        ),
      ];
      const nativeNodeIds = [
        ...new Set(
          decodedSubagents
            .filter((subagent) => subagent.childThreadId === null)
            .map((subagent) => subagent.id),
        ),
      ];
      const failedChildThreadIds = [
        ...new Set(
          decodedSubagents
            .filter(
              (
                subagent,
              ): subagent is OrchestrationV2Subagent & { readonly childThreadId: ThreadId } =>
                subagent.status === "failed" && subagent.childThreadId !== null,
            )
            .map((subagent) => subagent.childThreadId),
        ),
      ];
      const failedNativeNodeIds = [
        ...new Set(
          decodedSubagents
            .filter((subagent) => subagent.status === "failed" && subagent.childThreadId === null)
            .map((subagent) => subagent.id),
        ),
      ];

      const effortByChildThreadId = new Map<string, string | null>();
      if (childThreadIds.length > 0) {
        const childThreadRows = yield* sql<{
          readonly thread_id: string;
          readonly payload_json: string;
        }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_threads
            WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(childThreadIds)}))
          `;
        for (const row of childThreadRows) {
          const decoded = yield* decodeThreadPayload(row.payload_json).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (decoded !== null) {
            effortByChildThreadId.set(
              row.thread_id,
              extractEffortFromModelSelection(decoded.modelSelection),
            );
          }
        }
      }
      const childWork = yield* readSubagentWork(
        "thread_id",
        childThreadIds,
        failedChildThreadIds,
        (ids) => sql`thread_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`,
      );
      const nativeWork = yield* readSubagentWork(
        "node_id",
        nativeNodeIds,
        failedNativeNodeIds,
        (ids) =>
          sql`thread_id = ${input.threadId}
              AND node_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`,
      );

      const subagents: ReadonlyArray<ThreadSubagentPageRow> = decodedSubagents.map((subagent) => {
        // App-owned children keep their work in their own thread; native ones under their node.
        const [work, workKey] =
          subagent.childThreadId !== null
            ? [childWork, subagent.childThreadId]
            : [nativeWork, subagent.id];
        const failure = work.failures.get(workKey);
        const effort =
          extractEffortFromModelSelection(subagent.modelSelection) ??
          (subagent.childThreadId !== null
            ? (effortByChildThreadId.get(subagent.childThreadId) ?? null)
            : null);
        const toolCallCount = work.toolCallCounts.get(workKey) ?? 0;
        const planProgress = work.planProgress.get(workKey) ?? null;
        const tokenUsage = work.tokenUsage.get(workKey) ?? null;
        return {
          ...subagent,
          waveId:
            subagent.waveId ??
            (subagent.runId === null
              ? null
              : (waveBySubagentId.get(subagent.id) ?? `${subagent.runId}:wave-1`)),
          effort,
          toolCallCount,
          failureSummary:
            subagent.status === "failed"
              ? (failure?.summary ??
                truncateBoundedText(
                  subagent.result ?? subagent.progress,
                  SUBAGENT_FAILURE_SUMMARY_MAX_CHARS,
                ))
              : null,
          failureClass: subagent.status === "failed" ? (failure?.failureClass ?? null) : null,
          planProgress,
          tokenUsage,
        };
      });
      const lastRow = pageRows.at(-1);
      const nextCursor =
        hasMore && lastRow !== undefined
          ? Base64Url.encode(
              yield* encodeSubagentPageCursor({
                sortAt: lastRow.sort_at,
                subagentId: lastRow.subagent_id,
              }),
            )
          : null;
      return { subagents, nextCursor };
    },
    (effect, input) => effect.pipe(Effect.mapError(controlReadError(input.threadId))),
  );
  const listAppOwnedChildThreadIds: ProjectionStoreV2Shape["listAppOwnedChildThreadIds"] = (
    threadId,
  ) =>
    sql<{ readonly child_thread_id: string }>`SELECT child_thread_id
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
        ORDER BY COALESCE(started_at, ''), subagent_id ASC`.pipe(
      Effect.map((rows) => [...new Set(rows.map((row) => ThreadId.make(row.child_thread_id)))]),
      Effect.mapError(controlReadError(threadId)),
    );
  const hasPendingDelegatedCompletion: ProjectionStoreV2Shape["hasPendingDelegatedCompletion"] =
    Effect.fn("ProjectionStore.hasPendingDelegatedCompletion")((childThreadId) =>
      sql`SELECT 1 FROM orchestration_v2_projection_subagents AS task
        LEFT JOIN orchestration_v2_projection_runs AS owner ON owner.run_id = task.run_id
        WHERE task.child_thread_id = ${childThreadId} AND task.origin = 'app_owned'
          AND (json_extract(task.payload_json, '$.result') IS NULL
            OR (task.completion_delivery_state = 'claimed'
              AND json_extract(owner.payload_json, '$.delegatedCompletion.disposition') = 'open'
              AND json_type(owner.payload_json, '$.delegatedCompletion.delivery') = 'object'))
        LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(controlReadError(childThreadId)),
      ),
    );
  const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
    sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
      Effect.mapError(controlReadError(threadId)),
    );

  const getTurnItem: ProjectionStoreV2Shape["getTurnItem"] = ({ threadId, itemId }) =>
    sql<{ payload_json: string }>`SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}`.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined ? Effect.succeed(null) : decodeTurnItemPayload(rows[0].payload_json),
      ),
      Effect.mapError(controlReadError(threadId)),
    );

  // A run fork shows its source's history through the fork run without copying it, and every
  // run fork below it shows that history too. Delegated history strips attachment references.
  // Returns the last source run live forks show, with
  // and without `leavingForkId`.
  const lastRunsShownByLiveForks = (threadId: ThreadId, leavingForkId: ThreadId) =>
    sql<{ with_fork: number | null; without_fork: number | null }>`
        WITH RECURSIVE showing(thread_id, deleted_at, through) AS (
          SELECT fork.thread_id, fork.deleted_at, MAX(fork_run.ordinal, COALESCE((
            SELECT MAX(member.ordinal)
            FROM json_each(fork.fork_run_ids_json) AS id
            JOIN orchestration_v2_projection_runs AS member ON member.run_id = id.value
          ), fork_run.ordinal))
          FROM orchestration_v2_projection_context_transfers AS transfer
          JOIN orchestration_v2_projection_threads AS fork
            ON fork.thread_id = transfer.target_thread_id
          JOIN orchestration_v2_projection_runs AS fork_run
            ON fork_run.run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
          WHERE transfer.source_thread_id = ${threadId}
            AND transfer.type = 'fork'
            AND json_extract(transfer.payload_json, '$.mode') IS NOT 'delegated_portable'
            AND fork_run.thread_id = ${threadId}
            AND json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(fork.payload_json, '$.forkedFrom.threadId') = ${threadId}
            AND json_extract(fork.payload_json, '$.lineage.sideChat') IS NOT 1
          UNION
          SELECT child.thread_id, child.deleted_at, showing.through
          FROM showing
          JOIN orchestration_v2_projection_context_transfers AS transfer
            ON transfer.source_thread_id = showing.thread_id AND transfer.type = 'fork'
          JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = transfer.target_thread_id
          WHERE json_extract(transfer.payload_json, '$.mode') IS NOT 'delegated_portable'
            AND json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(child.payload_json, '$.forkedFrom.threadId') = showing.thread_id
            AND json_extract(child.payload_json, '$.lineage.sideChat') IS NOT 1
        )
        SELECT
          MAX(through) AS with_fork,
          MAX(CASE WHEN thread_id <> ${leavingForkId} THEN through END) AS without_fork
        FROM showing
        WHERE deleted_at IS NULL
      `.pipe(Effect.map((rows) => rows[0] ?? { with_fork: null, without_fork: null }));

  // A row with no run predates every run (-1), so any live fork shows it.
  const runOrdinalBetween = (runIdColumn: string, from: number, through: number) => sql`
      COALESCE((
        SELECT run.ordinal FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = ${sql.literal(runIdColumn)}
      ), -1) BETWEEN ${from} AND ${through}
    `;

  const runAttachmentIds = Effect.fn("ProjectionStore.runAttachmentIds")(function* (
    threadId: ThreadId,
    from: number,
    through: number,
  ) {
    const [messages, renders, answerFiles] = yield* Effect.all([
      sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
        AND ${runOrdinalBetween("message.run_id", from, through)}
    `,
      sql<{ payload_json: string }>`
      SELECT item.payload_json
      FROM orchestration_v2_projection_turn_items AS item
      WHERE item.thread_id = ${threadId}
        AND item.type = 'dynamic_tool'
        AND (item.payload_json LIKE '%htmlRender%'
          OR item.payload_json LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}
          OR item.payload_json LIKE '%preview_recording%')
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
      sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_turn_items AS item,
        json_each(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') AS question,
        json_each(question.value) AS attachment
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_input_request'
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
    ]);
    return [
      ...messages.map((row) => row.id),
      ...answerFiles.map((row) => row.id),
      ...threadHtmlRenderAttachmentIds(
        threadId,
        renders.map((row) => {
          const item = parseEncodedPayload(row.payload_json);
          return {
            toolName: typeof item.toolName === "string" ? item.toolName : null,
            output: item.output,
          };
        }),
      ),
    ];
  });

  const unshownRunAttachmentIds = Effect.fn("ProjectionStore.unshownRunAttachmentIds")(function* (
    threadId: ThreadId,
    from: number,
    through: number,
  ) {
    const candidates = yield* runAttachmentIds(threadId, from, through);
    if (from <= -1 || candidates.length === 0) return candidates;
    const retained = new Set(yield* runAttachmentIds(threadId, -1, from - 1));
    return candidates.filter((id) => !retained.has(id));
  });

  // Deleting a fork also frees what its deleted sources kept only for it.
  const getThreadAttachmentIds: ProjectionStoreV2Shape["getThreadAttachmentIds"] = Effect.fn(
    "ProjectionStore.getThreadAttachmentIds",
  )(
    function* (threadId, options) {
      const deletedSources = yield* sql<{ thread_id: ThreadId }>`
          WITH RECURSIVE source(thread_id) AS (
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            WHERE thread.thread_id = ${threadId}
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
            UNION
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            JOIN source USING (thread_id)
            WHERE thread.deleted_at IS NOT NULL
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
          )
          SELECT thread.thread_id
          FROM source
          JOIN orchestration_v2_projection_threads AS thread USING (thread_id)
          WHERE thread.deleted_at IS NOT NULL
        `;
      const afterRun = (ordinal: number | null) => (ordinal === null ? -1 : ordinal + 1);
      const own = yield* lastRunsShownByLiveForks(threadId, threadId);
      const released = yield* Effect.forEach(
        options?.includeShownByLiveFork ? [] : deletedSources,
        ({ thread_id: source }) =>
          lastRunsShownByLiveForks(source, threadId).pipe(
            Effect.flatMap((shown) =>
              shown.with_fork === null
                ? Effect.succeed([])
                : unshownRunAttachmentIds(source, afterRun(shown.without_fork), shown.with_fork),
            ),
          ),
      );
      // A guest's waiting files are pending uploads that no message row holds yet.
      const guestFiles = yield* sql<{ id: string }>`
          SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
          FROM orchestration_v2_projection_threads AS thread,
            json_each(thread.payload_json, '$.guestShare.messages') AS message,
            json_each(message.value, '$.attachments') AS attachment
          WHERE thread.thread_id = ${threadId}
            AND json_extract(message.value, '$.status') = 'pending'
        `;
      return [
        ...new Set([
          ...(yield* unshownRunAttachmentIds(
            threadId,
            options?.includeShownByLiveFork ? -1 : afterRun(own.with_fork),
            Number.MAX_SAFE_INTEGER,
          )),
          ...guestFiles.map((row) => row.id),
          ...released.flat(),
        ]),
      ];
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  const getMessagesById = Effect.fn("ProjectionStore.getMessagesById")(
    function* (threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) {
      if (messageIds.length === 0) return new Map<MessageId, OrchestrationV2ConversationMessage>();
      const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json
          FROM json_each(${encodeIdList([...new Set(messageIds)])}) AS requested
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = requested.value
          WHERE message.thread_id = ${threadId}
        `;
      const messages = yield* decodeRows(decodeMessagePayload, threadId)(rows);
      return new Map(messages.map((message) => [message.id, message]));
    },
    (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getForkSourceRunIds = Effect.fn("ProjectionStore.getForkSourceRunIds")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<{ readonly run_ids: string }>`
          SELECT COALESCE(fork.fork_run_ids_json, (
            SELECT json_group_array(run.run_id)
            FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = ${displayJsonField("fork.payload_json", "$.forkedFrom.threadId")}
              AND run.ordinal <= (
                SELECT ordinal FROM orchestration_v2_projection_runs
                WHERE run_id = ${displayJsonField("fork.payload_json", "$.forkedFrom.runId")}
              )
              AND NOT COALESCE(
                run.status = 'rolled_back' AND julianday(run.rolled_back_at) < julianday(fork.created_at), 0
              )
          )) AS run_ids
          FROM orchestration_v2_projection_threads AS fork WHERE fork.thread_id = ${threadId}
        `;
      return yield* decodeForkRunIds(rows[0]?.run_ids ?? "[]");
    },
    (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (threadId, fields, filter) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const projection: OrchestrationV2ThreadProjection = yield* readCanonicalProjection(
            threadId,
            undefined,
            fields,
            filter,
          );
          const selected = fields.some(
            (field) => field === "runLedger" || field === "waveRunLedgers",
          )
            ? { ...projection, ...(yield* readRunLedger(sql, threadId, filter?.waveLedgerLimit)) }
            : projection;
          return Object.fromEntries([
            ["thread", projection.thread],
            ...fields.map((field) => [field, selected[field]]),
          ]) as ProjectionRecords<(typeof fields)[number]>;
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const delegatedHistoryIndex = sql`INDEXED BY orchestration_v2_delegated_history_idx
      WHERE type IN ('user_message', 'assistant_message', 'proposed_plan', 'file_change')`;
  const readDelegatedTimelineIndex = Effect.fn("ProjectionStore.readDelegatedTimelineIndex")(
    function* (thread: OrchestrationV2AppThread) {
      const { segments, sourceThreadIds } = yield* readDelegatedForkSegments(
        { getThreadRecords, getForkSourceRunIds },
        thread,
        Effect.fnUntraced(function* (_store, threadId, runs) {
          for (const run of runs.toReversed()) {
            if (!run.freshContext || run.status === "queued" || cancelledBeforeStart(run)) continue;
            const prompt = yield* sql<{ scheduled: number | null }>`
                SELECT json_extract(delegated_metadata, '$.scheduled') AS scheduled
                FROM orchestration_v2_projection_turn_items ${delegatedHistoryIndex}
                  AND thread_id = ${threadId} AND run_id = ${run.id} AND type = 'user_message'
                ORDER BY ordinal, turn_item_id LIMIT 1
              `.pipe(Effect.mapError(controlReadError(threadId)));
            if (prompt[0]?.scheduled !== 1) return run.ordinal;
          }
          return 0;
        }),
      );
      const rows: TimelineIndexRow[] = [];
      for (const { threadId, runs } of segments) {
        const metadata = yield* sql<{
          turn_item_id: TurnItemId;
          run_id: RunId;
          type: TimelineIndexItem["type"];
          ordinal: number;
          message_id: unknown;
          input_intent: TimelineIndexItem["inputIntent"] | null;
          created_by: TimelineIndexItem["createdBy"] | null;
          bytes: number;
        }>`
            SELECT turn_item_id, run_id, type, ordinal,
              json_extract(delegated_metadata, '$.messageId') AS message_id,
              json_extract(delegated_metadata, '$.inputIntent') AS input_intent,
              json_extract(delegated_metadata, '$.createdBy') AS created_by,
              json_extract(delegated_metadata, '$.bytes') AS bytes
            FROM orchestration_v2_projection_turn_items ${delegatedHistoryIndex}
              AND thread_id = ${threadId} AND status = 'completed'
              AND run_id IN (SELECT value FROM json_each(${encodeIdList(runs.map(({ id }) => id))}))
              AND json_extract(delegated_metadata, '$.eligible') = 1
            ORDER BY ordinal, turn_item_id
          `;
        for (const row of metadata) {
          rows.push({
            sourceThreadId: threadId,
            sourceItemId: row.turn_item_id,
            visibility: "inherited",
            delegated: true,
            item: {
              id: row.turn_item_id,
              threadId,
              runId: row.run_id,
              runStatus: "completed",
              nodeId: null,
              parentItemId: null,
              type: row.type,
              status: "completed",
              ordinal: row.ordinal,
              payloadBytes: row.bytes,
              ...(isMessageId(row.message_id) ? { messageId: row.message_id } : {}),
              ...(row.input_intent == null ? {} : { inputIntent: row.input_intent }),
              ...(row.created_by == null ? {} : { createdBy: row.created_by }),
            },
          });
        }
      }
      return { rows, sourceThreadIds };
    },
  );

  const timelinePayload = (delegated: Statement.Fragment) => sql`
      CASE WHEN ${delegated} AND item.type = 'file_change' THEN json_set(
        json_remove(item.payload_json, '$.diffStr', '$.oldStr', '$.newStr', '$.changes'),
        '$.fileName', COALESCE(
          (SELECT group_concat(json_extract(value, '$.path'), ', ')
           FROM json_each(item.payload_json, '$.changes')),
          json_extract(item.payload_json, '$.fileName')
        )
      ) ELSE item.payload_json END`;
  const hydrateDelegatedRows = Effect.fn("ProjectionStore.hydrateDelegatedRows")(function* (
    rows: ReadonlyArray<TimelineIndexRow>,
  ) {
    if (rows.length === 0) return [];
    const payloads = yield* sql<PayloadRow>`
        SELECT ${timelinePayload(sql`1`)} AS payload_json
        FROM json_each(${yield* encodeTimelineSources(
          rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
        )}) wanted
        CROSS JOIN orchestration_v2_projection_turn_items item
          ON item.turn_item_id = json_extract(wanted.value, '$.id')
          AND item.thread_id = json_extract(wanted.value, '$.threadId')
        ORDER BY wanted.key`;
    const items = yield* Effect.forEach(payloads, ({ payload_json }) =>
      decodeTurnItemPayload(payload_json).pipe(Effect.map(sanitizeDelegatedItem)),
    );
    return inheritedVisibleTurnItemsFromLocalItems(items.filter((item) => item !== null));
  });

  // Mirror idleCompactionOf, including JavaScript trim whitespace.
  const isIdleCompactionMessage = (alias: string) => {
    const payload = `${alias}.payload_json`;
    return sql`(
        ${sql.literal(`${alias}.role`)} = 'user'
        AND lower(trim(${displayJsonField(payload, "$.text")},
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
            8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        )) = ${IDLE_COMPACTION_TEXT}
        AND CASE WHEN json_valid(${sql.literal(payload)})
          THEN coalesce(json_array_length(${sql.literal(payload)}, '$.attachments'), 0) = 0
          ELSE 0 END
        AND (
          ${displayJsonField(payload, "$.idleCompaction")} IS NOT NULL
          OR (
            ${displayJsonField(payload, "$.createdBy")} = 'agent'
            AND ${displayJsonField(payload, "$.creationSource")} = 'server'
          )
        )
      )`;
  };
  // Mirrors isSilentRunForShell.
  const isSilentShellRun = (alias: string) => {
    const run = sql.literal(alias);
    return sql`(
        ${run}.status <> 'failed'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages prompt
          WHERE prompt.message_id = ${displayJsonField(`${alias}.payload_json`, "$.userMessageId")}
            AND ${isIdleCompactionMessage("prompt")}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items compaction
          WHERE compaction.thread_id = ${run}.thread_id AND compaction.run_id = ${run}.run_id
            AND compaction.type = 'compaction'
            AND compaction.status = 'failed'
        )
      )`;
  };
  // The newest run not held or outlived before it started, matching latestUnheldRun.
  const presentedShellRunId = (threadId: Statement.Fragment) => sql`(
      SELECT candidate.run_id
      FROM orchestration_v2_projection_runs candidate
      WHERE candidate.thread_id = ${threadId}
        AND candidate.status <> 'rolled_back'
        AND NOT (
          candidate.status = 'queued'
          AND ${displayJsonField("candidate.payload_json", "$.queueHeld")} IS 1
        )
        AND NOT (
          candidate.status = 'cancelled'
          AND ${displayJsonField("candidate.payload_json", "$.startedAt")} IS NULL
          AND candidate.completed_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs earlier
            WHERE earlier.thread_id = candidate.thread_id
              AND earlier.ordinal < candidate.ordinal
              AND earlier.status NOT IN ('queued', 'rolled_back')
              AND NOT ${isSilentShellRun("earlier")}
              AND (
                earlier.completed_at IS NULL
                OR julianday(earlier.completed_at) >= julianday(candidate.completed_at)
              )
          )
        )
        AND NOT ${isSilentShellRun("candidate")}
      ORDER BY candidate.ordinal DESC, candidate.run_id DESC
      LIMIT 1
    )`;

  return {
    displayJsonField,
    isolateDisplayRow,
    CONVERSATION_INDEX_EXCLUDED_TYPES,
    readProjection,
    getLimitRecoveryCandidates,
    getLimitRecoveryWakeAt,
    getRecoveryThreadIds,
    getUnreadableThreadIds,
    getTurnStartContext,
    getTurnStartHistory,
    getThreadProjection,
    getRuntimeRecoveryProjection,
    getThread,
    findThread,
    controlReadError,
    getPendingNativeUserInputs,
    getPlan,
    hasUnpairedRunInterruptRequest,
    getSubagentStatuses,
    hasRunInterruptRequest,
    isNodeStored,
    getRuntimeRequest,
    getProviderControlContext,
    getRunningTurnContext,
    getThreadProviderContext,
    getRuntimeResponseContext,
    getCheckpointContext,
    getRunMessage,
    getDelegatedChildControls,
    getRun,
    canStartQueuedRun,
    getHeldQueuedRuns,
    getMessageCount,
    getTranscriptByteFloor,
    listPausedDelegatedTasks,
    getRunCount,
    getSubagentCount,
    listThreadSubagentsPage,
    listAppOwnedChildThreadIds,
    hasPendingDelegatedCompletion,
    getNextTurnItemOrdinal,
    getTurnItem,
    getThreadAttachmentIds,
    getMessagesById,
    getForkSourceRunIds,
    getThreadRecords,
    delegatedHistoryIndex,
    readDelegatedTimelineIndex,
    timelinePayload,
    hydrateDelegatedRows,
    isIdleCompactionMessage,
    isSilentShellRun,
    presentedShellRunId,
  };
};

export type ProjectionReads = ReturnType<typeof makeProjectionReads>;

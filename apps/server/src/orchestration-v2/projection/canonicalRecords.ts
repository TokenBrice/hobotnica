import { runRanAfter } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  anchorsModelSwitch,
  isModelSwitchCandidate,
  isShownUserMessageItem,
} from "../modelSwitch.ts";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import { TurnItemId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import type * as Statement from "effect/sql/Statement";
import { DELEGATED_TASK_MESSAGE_CONDITION } from "../delegatedTaskMessage.ts";
import { projectTurnItemForWire } from "../WireProjection.ts";
import {
  encodeThreadHistoryCursor,
  projectedRowBoundedSnapshotEncodedBytes,
  projectedRowEncodedBytes,
  THREAD_HISTORY_PAGE_POLICY,
} from "../threadHistoryPaging.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  PROMPT_NARROWING_BLOCKING_FILTERS,
  type PayloadRow,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  type ProjectionWindow,
  decodeCheckpointScopePayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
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
  encodeIdList,
  matchesNothing,
  nullableStringField,
  sortMessagesByTurnItemOrder,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ReadSupport } from "./readSupport.ts";
import type { WindowReads } from "./windowReads.ts";

type Deps = Pick<ProjectionServices, "sql"> &
  Pick<
    ReadSupport,
    | "CONVERSATION_INDEX_EXCLUDED_TYPES"
    | "LIVE_NODES_INDEX"
    | "displayJsonField"
    | "isolateDisplayRow"
    | "nodesOwningProviderThreads"
  > &
  Pick<WindowReads, "presentedShellRunId" | "retainedWindowRows">;

export const makeCanonicalRecords = (ctx: Deps) => {
  const {
    sql,
    CONVERSATION_INDEX_EXCLUDED_TYPES,
    LIVE_NODES_INDEX,
    displayJsonField,
    isolateDisplayRow,
    nodesOwningProviderThreads,
    presentedShellRunId,
    retainedWindowRows,
  } = ctx;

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

  const turnItemSelection = (threadId: ThreadId, filter: ProjectionRecordFilter | undefined) => {
    const byRun = filter?.turnItemRunId !== undefined || filter?.turnItemRunIds !== undefined;
    const match = sql`
      ${byRun ? sql`thread_id` : threadColumn(filter?.turnItemNodeIds)} = ${threadId}
        ${filter?.turnItemRequestIds === undefined ? sql`` : sql`AND ${displayJsonField("payload_json", "$.requestId")} IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRequestIds)}))`}
        ${filter?.turnItemTypes === undefined ? sql`` : sql`AND type IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
        ${filter?.turnItemStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
        ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
        ${filter?.turnItemNodeIds === undefined ? sql`` : sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemNodeIds)}))`}
    `;
    if (filter?.turnItemRunIds !== undefined) {
      // IS seeks both keys even for a null run. An OR for null would only seek the thread.
      // The rowid set also keeps repeated run IDs from duplicating items.
      return sql`WHERE rowid IN (
        SELECT item.rowid FROM (SELECT value AS wanted_run_id FROM json_each(${JSON.stringify(filter.turnItemRunIds)}))
        CROSS JOIN orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
        WHERE run_id IS wanted_run_id AND ${match}
      )`;
    }
    if (byRun) {
      return sql`INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx WHERE ${match}`;
    }
    if (
      filter?.turnItemNodeIds !== undefined ||
      (filter?.turnItemTypes === undefined && filter?.turnItemStatuses === undefined)
    ) {
      return sql`WHERE ${match}`;
    }
    // Filter in the covering index before fetching payloads and sorting the matches.
    return sql`WHERE rowid IN (
      SELECT rowid FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
      WHERE ${match}
    )`;
  };

  // An id filter reads by primary key. `+` keeps SQLite off the thread index, which walks
  // every row of the thread to find the few ids.
  const threadColumn = (ids: ReadonlyArray<unknown> | undefined, column = "thread_id") =>
    sql.literal(ids === undefined ? column : `+${column}`);

  const runIdsMatch = (
    threadId: ThreadId,
    ids: ReadonlyArray<RunId>,
    includeContinuations?: true,
  ) => {
    const knownIds = sql`SELECT value FROM json_each(${encodeIdList(ids)})`;
    if (!includeContinuations) return sql`AND run_id IN (${knownIds})`;
    // Match the first continuation in ordinal order. Unary + on the CTE column removes
    // TEXT affinity so SQLite seeks both index keys. UNION also terminates a cyclic chain.
    return sql`AND run_id IN (
      WITH RECURSIVE run_chain(run_id) AS (
        SELECT run_id FROM orchestration_v2_projection_runs
        WHERE +thread_id = ${threadId} AND run_id IN (${knownIds})
        UNION
        SELECT (
          SELECT continuation.run_id
          FROM orchestration_v2_projection_runs AS continuation
            INDEXED BY orchestration_v2_projection_runs_restart_continuation_idx
          WHERE continuation.thread_id = ${threadId} AND json_valid(continuation.payload_json)
            AND json_extract(continuation.payload_json, '$.restartContinuationOfRunId') = +run_chain.run_id
          ORDER BY continuation.ordinal ASC LIMIT 1
        ) FROM run_chain WHERE run_chain.run_id IS NOT NULL
      )
      SELECT run_id FROM run_chain WHERE run_id IS NOT NULL
    )`;
  };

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
          WHERE thread_id = ${threadId} AND type IN ('user_message', 'notification')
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
      // Decode items once for cohort ids and projection; repeated parsing duplicates retained tool output.
      const decodeItem = Effect.fnUntraced(function* (row: WindowPayloadRow) {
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
      });

      const readWindow = Effect.fnUntraced(function* (window: ProjectionWindow) {
        const cold =
          window.userTurnLimit !== undefined &&
          window.historyAnchor === undefined &&
          Number.isSafeInteger(window.rowLimit) &&
          window.rowLimit > 0;
        const candidates = yield* sql<
          Omit<WindowPayloadRow, "payload_json"> & {
            payload_json: string | null;
            item_rowid: number;
            type: OrchestrationV2TurnItem["type"];
            payload_bytes: number;
          }
        >`
          ${yield* retainedWindowRows(threadId, window)}
          SELECT retained.item_rowid, retained.turn_item_id, item.type,
            ${cold ? sql`NULL` : sql`item.payload_json`} AS payload_json,
            octet_length(item.payload_json) AS payload_bytes, tail.turn_item_id AS work_last_id,
            deferred.last_ordinal AS work_last_ordinal, deferred.item_count AS work_item_count
          FROM retained
          CROSS JOIN orchestration_v2_projection_turn_items AS item ON item.rowid = retained.item_rowid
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
        if (!cold) {
          const decoded = yield* Effect.forEach(candidates, (row) =>
            decodeItem({ ...row, payload_json: row.payload_json! }),
          );
          return decoded.filter((item) => item !== null);
        }
        const newestFirst = candidates.toReversed();
        // The wire pass charges local items twice and inherited items once.
        const copies = window.requiredRunId === undefined ? 2 : 1;
        const items: OrchestrationV2TurnItem[] = [];
        let remaining: number = THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes;
        for (let start = 0; start < newestFirst.length;) {
          // The first item may be a hidden watermark. Keep an overflow row for the
          // cursor even if the first visible item alone exceeds the budget.
          const dependenciesOnly = remaining < 0 && items.length >= 3;
          let stop = dependenciesOnly ? newestFirst.length : start;
          let estimate = 0;
          let raw = 0;
          while (stop < newestFirst.length) {
            const row = newestFirst[stop]!;
            raw += row.payload_bytes;
            if (
              stop > start &&
              (raw > THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes || estimate > remaining)
            )
              break;
            stop++;
            const omitsBody =
              row.type === "command_execution" ||
              row.type === "dynamic_tool" ||
              row.type === "file_change";
            estimate +=
              copies * (omitsBody ? Math.min(row.payload_bytes, 1024) : row.payload_bytes);
          }
          // Interrupt requests are dependencies even when their turn is off screen.
          const batch = dependenciesOnly
            ? newestFirst.slice(start).filter((row) => row.type === "run_interrupt_request")
            : newestFirst.slice(start, stop);
          start = stop;
          if (batch.length === 0) break;
          const bodies = yield* sql<PayloadRow & { item_rowid: number }>`
            SELECT item.rowid AS item_rowid, item.payload_json
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.rowid IN ${sql.in(batch.map((row) => row.item_rowid))}
          `;
          const byRowid = new Map(bodies.map((row) => [row.item_rowid, row.payload_json]));
          for (const row of batch) {
            const item = yield* decodeItem({ ...row, payload_json: byRowid.get(row.item_rowid)! });
            if (item === null) continue;
            items.push(item);
            // Refill if projection or unreadable rows made the estimated batch too small.
            if (start < newestFirst.length && items.length > 1) {
              const projected = {
                sourceThreadId: threadId,
                sourceItemId: item.id,
                visibility: "local" as const,
                position: 0,
                item: projectTurnItemForWire(item),
              };
              remaining -=
                copies === 2
                  ? projectedRowBoundedSnapshotEncodedBytes(projected, threadId)
                  : projectedRowEncodedBytes(projected);
            }
          }
        }
        return items.reverse();
      });
      const storedTurnItems =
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
                ${turnItemSelection(threadId, filter)}
                ORDER BY ordinal ASC, turn_item_id ASC
              `.pipe(
                Effect.flatMap(Effect.forEach(decodeItem)),
                Effect.map((rows) => rows.filter((row) => row !== null)),
              )
            : yield* readWindow(window);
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
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId} AND run_id IN (
                SELECT value FROM json_each(${cohortRunIds})
                UNION ALL SELECT ${window.requiredRunId ?? null}
              )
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
              WHERE thread_id = ${threadId} AND status IN ('idle','pending','starting','running','waiting','paused')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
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
              ${filter?.runIds === undefined ? sql`` : runIdsMatch(threadId, filter.runIds, filter.includeRestartContinuations)}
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
            -- Separate seeks avoid walking settled attempts. IN deduplicates live cohort members.
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
            )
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
                  // drop it. The first predicate must match nodes_settled_leaf_idx. A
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
              AND (status IN ('pending','idle','running','waiting', 'paused')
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
              ${
                filter?.runningProviderTurnsOnly === true &&
                filter.providerTurnIds === undefined &&
                filter.providerTurnAttemptIds === undefined
                  ? sql`INDEXED BY orchestration_v2_projection_provider_turns_running_idx`
                  : sql``
              }
            WHERE ${threadColumn(filter?.providerTurnIds ?? filter?.providerTurnAttemptIds)} = ${threadId}
              ${filter?.runningProviderTurnsOnly === true ? sql`AND status = 'running'` : sql``}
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
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
              WHERE provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_node_idx
              WHERE node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              AND +thread_id = ${threadId}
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
        // message_ordinal_idx indexes exactly this expression, type list and json_valid term: changing
        // any, even the IN order, silently drops the index. ProjectionStore.records-reads.test.ts
        // asserts the plan.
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

  return {
    readCanonicalProjection,
  };
};

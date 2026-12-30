import { conversationToolContent } from "@hobotnica/shared/toolOutput";
import {
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  RunId,
  type ThreadId,
  TurnItemId,
  NodeId,
} from "@hobotnica/contracts";
import { createOrchestrationV2TurnItemVisibility } from "@hobotnica/shared/orchestrationV2Timeline";
import * as Effect from "effect/Effect";
import type * as Statement from "effect/sql/Statement";
import {
  ProjectionStoreReadError,
  type ProjectionStoreV2Error,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  type PayloadRow,
  type ProjectionStoreV2Shape,
  type TimelineIndex,
  type TimelineIndexItem,
  type TimelineIndexRow,
  createInheritedTurnItemVisibility,
  decodeTurnItemPayload,
  encodeIdList,
  inheritedRunFork,
  isMessageId,
  makeForkMarkerTurnItem,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";

type Deps = ProjectionServices & ProjectionReads;

/** Whole and partial timeline indexes, with the cache of whole ones. */
export const makeTimelineIndex = (ctx: Deps) => {
  const {
    CONVERSATION_INDEX_EXCLUDED_TYPES,
    controlReadError,
    delegatedHistoryIndex,
    displayJsonField,
    getForkSourceRunIds,
    getThreadRecords,
    isolateDisplayRow,
    readDelegatedTimelineIndex,
    sql,
  } = ctx;

  // Least recently used first; a few cover clients scrolling side by side without pinning every thread.
  const TIMELINE_INDEX_CACHE_LIMIT = 8;

  const timelineIndexes = new Map<
    string,
    { readonly sequence: number; readonly index: TimelineIndex }
  >();

  const timelinePayloadSizes = sql`
      octet_length(item.payload_json) AS payload_bytes,
      CASE WHEN item.type = 'subagent' THEN (
        SELECT octet_length(subagent.payload_json)
        FROM orchestration_v2_projection_subagents subagent
        WHERE subagent.subagent_id = ${displayJsonField("item.payload_json", "$.subagentId")}
          AND subagent.thread_id = item.thread_id
      ) END AS subagent_bytes`;

  const messageToolCandidate = sql`item.type = 'dynamic_tool' AND item.status = 'completed'
      AND (instr(item.payload_json, 'sentMessage') > 0 OR instr(item.payload_json, 'htmlRender') > 0)`;
  const readMessageTool = Effect.fn("ProjectionStore.readMessageTool")(function* (
    threadId: ThreadId,
    itemId: TurnItemId,
  ) {
    const rows = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}
      `.pipe(Effect.mapError(controlReadError(threadId)));
    if (rows[0] === undefined) return false;
    const item = yield* isolateDisplayRow(decodeTurnItemPayload(rows[0].payload_json), {
      threadId,
      itemId,
      record: "timeline message tool",
    });
    return item?.type === "dynamic_tool" && conversationToolContent(item) !== undefined;
  });

  const readTimelineIndex: (
    threadId: ThreadId,
    seen: ReadonlySet<ThreadId>,
    includeAttempts?: boolean,
    countOnly?: boolean,
    includeMessageTools?: boolean,
  ) => Effect.Effect<TimelineIndex, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readTimelineIndex",
  )(
    function* (
      threadId: ThreadId,
      seen: ReadonlySet<ThreadId>,
      includeAttempts = false,
      countOnly = false,
      includeMessageTools = true,
    ) {
      const records = yield* getThreadRecords(threadId, ["runs", "attempts"]);
      const rows = yield* sql<{
        turn_item_id: string;
        run_id: string | null;
        node_id: string | null;
        parent_item_id: string | null;
        type: OrchestrationV2TurnItem["type"];
        input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
        created_by: "user" | "agent" | "system" | null;
        message_id: unknown;
        status: OrchestrationV2TurnItem["status"];
        ordinal: number;
        attempt_id: string | null;
        attempt_status: string | null;
        message_tool_candidate: number;
        payload_bytes: number;
        subagent_bytes: number | null;
      }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          ${countOnly ? sql`0 AS payload_bytes, NULL AS subagent_bytes` : timelinePayloadSizes},
          ${countOnly || !includeMessageTools ? sql`0` : sql`CASE WHEN ${messageToolCandidate} THEN 1 ELSE 0 END`} AS message_tool_candidate,
          ${includeAttempts ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includeAttempts ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          CASE WHEN item.type = 'user_message' THEN
            ${
              countOnly
                ? sql`(
              SELECT json_extract(prompt.delegated_metadata, '$.inputIntent')
              FROM orchestration_v2_projection_turn_items AS prompt ${delegatedHistoryIndex}
                AND prompt.thread_id = item.thread_id AND prompt.run_id IS item.run_id
                AND prompt.type = 'user_message' AND prompt.status = item.status
                AND prompt.ordinal = item.ordinal AND prompt.turn_item_id = item.turn_item_id
            )`
                : displayJsonField("item.payload_json", "$.inputIntent")
            }
          END AS input_intent,
          ${countOnly ? sql`NULL` : sql`CASE WHEN item.type = 'user_message' THEN ${displayJsonField("item.payload_json", "$.createdBy")} END`} AS created_by,
          ${countOnly ? sql`NULL` : sql`CASE WHEN item.type IN ('user_message', 'assistant_message') THEN ${displayJsonField("item.payload_json", "$.messageId")} END`} AS message_id
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
        ${
          includeAttempts
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node
          INDEXED BY orchestration_v2_projection_nodes_root_idx ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC`;
      const runStatuses = new Map(records.runs.map((run) => [String(run.id), run.status]));
      const items: Array<TimelineIndexItem> = rows.map((row) => ({
        id: TurnItemId.make(row.turn_item_id),
        threadId,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
        parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
        type: row.type,
        status: row.status,
        ordinal: row.ordinal,
        runStatus: row.run_id === null ? undefined : runStatuses.get(row.run_id),
        attemptId: row.attempt_id,
        attemptStatus: row.attempt_status,
        payloadBytes: row.payload_bytes,
        ...(row.message_tool_candidate === 1 ? { messageTool: true } : {}),
        ...(row.subagent_bytes === null ? {} : { subagentBytes: row.subagent_bytes }),
        ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        ...(row.created_by === null ? {} : { createdBy: row.created_by }),
        ...(isMessageId(row.message_id) ? { messageId: row.message_id } : {}),
      }));
      const local: Array<TimelineIndexRow> = items.map((item) => ({
        sourceThreadId: threadId,
        sourceItemId: item.id,
        visibility: "local",
        item,
      }));
      const isVisible = createOrchestrationV2TurnItemVisibility({
        runs: records.runs,
        attempts: records.attempts,
        items,
      });
      const visible = local.filter((row) => isVisible(row.item));
      if (records.thread.contextForkSource != null) {
        const { rows, sourceThreadIds } = yield* readDelegatedTimelineIndex(records.thread);
        return {
          records,
          threadIds: [threadId, ...sourceThreadIds],
          local,
          visible: [...rows, ...visible],
        };
      }
      const fork = inheritedRunFork(records.thread);
      if (fork === null || seen.has(fork.threadId))
        return { records, threadIds: [threadId], local, visible };
      const source = yield* readTimelineIndex(
        fork.threadId,
        new Set([...seen, threadId]),
        includeAttempts,
        countOnly,
        includeMessageTools,
      );
      const sourceRun = source.records.runs.find((run) => run.id === fork.runId);
      let inherited: Array<TimelineIndexRow> = [];
      if (sourceRun !== undefined) {
        const inheritedRunIds = new Set(yield* getForkSourceRunIds(threadId));
        const isInheritedVisible = createInheritedTurnItemVisibility({
          runs: source.records.runs,
          attempts: source.records.attempts,
          items: source.local.map((row) => row.item),
        });
        inherited = [
          ...source.visible.filter(
            (row) => row.item.threadId !== fork.threadId || row.item.type === "fork",
          ),
          ...source.local.filter(
            (row) =>
              isInheritedVisible(row.item) &&
              row.item.runId !== null &&
              inheritedRunIds.has(row.item.runId),
          ),
        ].map((row) => ({ ...row, visibility: "inherited" }));
      }
      const marker = makeForkMarkerTurnItem({
        targetProjection: records,
        sourceThreadId: fork.threadId,
        sourceRunId: fork.runId,
      });
      return {
        records,
        threadIds: [threadId, ...source.threadIds],
        local,
        visible: [
          ...inherited,
          {
            sourceThreadId: fork.threadId,
            sourceItemId: marker.id,
            visibility: "synthetic" as const,
            item: marker,
            hydrated: marker,
          },
          ...visible,
        ],
      };
    },
    (effect, threadId, _seen) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      ),
  );

  // Every committed projection write appends a thread event, so the newest event across the
  // index's threads identifies its snapshot; apply also drops entries for replayed writes. Call
  // inside the read transaction. Without the index hint SQLite walks every newer V2 event.
  const latestThreadEventSequence = (threadId: ThreadId, threadIds: ReadonlyArray<ThreadId>) =>
    sql<{ sequence: number }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2
        AND aggregate_kind = 'thread' AND stream_id IN ${sql.in(threadIds)}`.pipe(
      Effect.map((rows) => rows[0]?.sequence ?? 0),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );
  const delegatedHistoryRevision: ProjectionStoreV2Shape["getDelegatedHistoryRevision"] = (
    threadId,
    sourceThreadIds,
  ) =>
    sourceThreadIds.length === 0
      ? Effect.succeed(0)
      : latestThreadEventSequence(threadId, sourceThreadIds);
  const readSnapshotTimelineIndex = Effect.fn("ProjectionStore.readSnapshotTimelineIndex")(
    function* (threadId: ThreadId, includeAttempts: boolean) {
      const key = `${includeAttempts ? "work" : "plain"}:${threadId}`;
      const cached = timelineIndexes.get(key);
      const index =
        cached !== undefined &&
        (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence
          ? cached.index
          : yield* readTimelineIndex(threadId, new Set(), includeAttempts);
      const sequence =
        index === cached?.index
          ? cached.sequence
          : yield* latestThreadEventSequence(threadId, index.threadIds);
      timelineIndexes.delete(key);
      timelineIndexes.set(key, { sequence, index });
      const oldest = timelineIndexes.keys().next();
      if (timelineIndexes.size > TIMELINE_INDEX_CACHE_LIMIT && oldest.done !== true)
        timelineIndexes.delete(oldest.value);
      return index;
    },
  );

  /**
   * Index columns of the thread's own turn items that `where` selects, in timeline order. The
   * same columns as `readTimelineIndex`, which reads every row and stays as it is.
   */
  const readTimelineWindow = Effect.fn("ProjectionStore.readTimelineWindow")(function* (
    threadId: ThreadId,
    includePersistentOutput: boolean,
    where: Statement.Fragment,
    limit: Statement.Fragment = sql``,
  ) {
    const rows = yield* sql<{
      turn_item_id: string;
      run_id: string | null;
      node_id: string | null;
      parent_item_id: string | null;
      type: OrchestrationV2TurnItem["type"];
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
      created_by: "user" | "agent" | "system" | null;
      message_id: unknown;
      status: OrchestrationV2TurnItem["status"];
      ordinal: number;
      persistent_output: number;
      attempt_id: string | null;
      attempt_status: string | null;
      run_status: OrchestrationV2Run["status"] | null;
      payload_bytes: number;
      subagent_bytes: number | null;
    }>`SELECT item.turn_item_id, item.run_id, item.node_id, item.parent_item_id, item.type, item.status, item.ordinal,
          ${timelinePayloadSizes},
          run.status AS run_status,
          ${includePersistentOutput ? sql`attempt.attempt_id` : sql`NULL`} AS attempt_id,
          ${includePersistentOutput ? sql`attempt.status` : sql`NULL`} AS attempt_status,
          ${includePersistentOutput ? sql`item.inline_work_output` : sql`0`} AS persistent_output,
          CASE WHEN item.type = 'user_message' THEN ${displayJsonField("item.payload_json", "$.inputIntent")} END AS input_intent,
          CASE WHEN item.type = 'user_message' THEN ${displayJsonField("item.payload_json", "$.createdBy")} END AS created_by,
          CASE WHEN item.type IN ('user_message', 'assistant_message') THEN ${displayJsonField("item.payload_json", "$.messageId")} END AS message_id
        FROM orchestration_v2_projection_turn_items AS item
        LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
        ${
          includePersistentOutput
            ? sql`LEFT JOIN orchestration_v2_projection_nodes AS node
          INDEXED BY orchestration_v2_projection_nodes_root_idx ON node.node_id = item.node_id
        LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
          SELECT attempt_id FROM orchestration_v2_projection_run_attempts
          WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
          ORDER BY attempt_ordinal DESC LIMIT 1
        )`
            : sql``
        }
        WHERE item.thread_id = ${threadId} ${where}
        ORDER BY item.ordinal ASC, item.turn_item_id ASC ${limit}`;
    return rows.map((row): TimelineIndexItem => ({
      id: TurnItemId.make(row.turn_item_id),
      threadId,
      runId: row.run_id === null ? null : RunId.make(row.run_id),
      nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
      parentItemId: row.parent_item_id === null ? null : TurnItemId.make(row.parent_item_id),
      type: row.type,
      status: row.status,
      ordinal: row.ordinal,
      runStatus: row.run_status ?? undefined,
      attemptId: row.attempt_id,
      attemptStatus: row.attempt_status,
      persistentOutput: row.persistent_output === 1,
      payloadBytes: row.payload_bytes,
      ...(row.subagent_bytes === null ? {} : { subagentBytes: row.subagent_bytes }),
      ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
      ...(row.created_by === null ? {} : { createdBy: row.created_by }),
      ...(isMessageId(row.message_id) ? { messageId: row.message_id } : {}),
    }));
  });
  const localTimelineRow = (item: TimelineIndexItem): TimelineIndexRow => ({
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    visibility: "local",
    item,
  });

  /**
   * Reads parts of a thread's own timeline without indexing all of it. Null when callers read
   * the full index instead: the thread shows fork ancestry, so its rows come from other threads,
   * or a full index of this snapshot is cached already.
   */
  const openLocalTimeline = Effect.fn("ProjectionStore.openLocalTimeline")(function* (
    threadId: ThreadId,
    includePersistentOutput = false,
  ) {
    // A read that only the full index can answer left it cached, and it answers faster than
    // a window. The key is the one `readSnapshotTimelineIndex` uses.
    const cached = timelineIndexes.get(`${includePersistentOutput ? "work" : "plain"}:${threadId}`);
    if (
      cached !== undefined &&
      (yield* latestThreadEventSequence(threadId, cached.index.threadIds)) === cached.sequence
    )
      return null;
    // Checked in SQL, so a fork loads no runs and no thread here before the full index does.
    const ownRowsOnly = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND NOT (${displayJsonField("payload_json", "$.forkedFrom.type")} IS 'run'
            AND ${displayJsonField("payload_json", "$.lineage.sideChat")} IS NOT 1)`;
    if (ownRowsOnly.length === 0) return null;
    const records = yield* getThreadRecords(threadId, []);
    if (inheritedRunFork(records.thread) !== null || records.thread.contextForkSource != null)
      return null;
    // Only these runs and attempts can hide rows, and their columns are all visibility reads.
    const [hidingRuns, superseded] = yield* Effect.all([
      sql<{ id: RunId; status: OrchestrationV2Run["status"] }>`
          SELECT run_id AS id, status FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND (status IN ('rolled_back', 'queued')
              OR (status = 'cancelled' AND ${displayJsonField("payload_json", "$.startedAt")} IS NULL))`,
      sql<{ runId: RunId; rootNodeId: NodeId; status: "superseded" }>`
          SELECT run_id AS runId, root_node_id AS rootNodeId, status
          FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ${threadId} AND status = 'superseded'`,
    ]);
    const stopRequests =
      superseded.length === 0
        ? []
        : yield* sql<{ run_id: string | null }>`
              SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request'`;
    const isVisible = createOrchestrationV2TurnItemVisibility({
      runs: hidingRuns,
      attempts: superseded,
      items: stopRequests.map((row) => ({
        type: "run_interrupt_request" as const,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: null,
      })),
    });
    // Only these runs can hide rows: every row of a rolled-back run, the queued turn of a
    // queued run or a cancelled one that never started, and the stop result of a replaced attempt.
    // So the hidden rows are found without reading the thread.
    const stoppedRuns = new Set(stopRequests.map((row) => row.run_id));
    const runsWithStatus = (...statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
      hidingRuns.flatMap((run) => (statuses.includes(run.status) ? [String(run.id)] : []));
    const rolledBack = runsWithStatus("rolled_back");
    const heldInput = runsWithStatus("queued", "cancelled");
    const steered = [...new Set(superseded.map((attempt) => String(attempt.runId)))].filter(
      (runId) => !stoppedRuns.has(runId) && !rolledBack.includes(runId),
    );
    type HiddenCandidate = {
      turn_item_id: string;
      run_id: string;
      node_id: string | null;
      type: OrchestrationV2TurnItem["type"];
      ordinal: number;
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
    };
    const candidateColumns = sql`item.turn_item_id, item.run_id, item.node_id, item.type,
        item.ordinal, CASE WHEN item.type = 'user_message'
          THEN ${displayJsonField("item.payload_json", "$.inputIntent")} END AS input_intent`;
    const [rolledBackRows, conversationRows] = yield* Effect.all([
      rolledBack.length === 0
        ? Effect.succeed([])
        : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM json_each(${encodeIdList(rolledBack)}) AS wanted
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                ON item.thread_id = ${threadId} AND item.run_id = wanted.value`,
      // The conversation index holds the type and run of these rows, so only the matches are
      // fetched. Through the run index, every row of each such run would be.
      heldInput.length + steered.length === 0
        ? Effect.succeed([])
        : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
              WHERE item.thread_id = ${threadId}
                AND item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
                AND ((item.type = 'user_message'
                    AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(heldInput)})))
                  OR (item.type = 'run_interrupt_result'
                    AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(steered)}))))`,
    ]);
    const hidden = [...rolledBackRows, ...conversationRows].filter(
      (row) =>
        !isVisible({
          type: row.type,
          runId: RunId.make(row.run_id),
          nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
          ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        }),
    );
    /** Counts the visible rows that sort before the given ordinal and item id. */
    const visibleBefore = Effect.fn("ProjectionStore.countVisibleTimelineRows")(function* (
      ordinal: number,
      itemId = "",
    ) {
      const rows = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND (ordinal, turn_item_id) < (${ordinal}, ${itemId})`;
      const hiddenBefore = hidden.filter(
        (row) =>
          row.ordinal < ordinal ||
          (row.ordinal === ordinal &&
            Buffer.compare(Buffer.from(row.turn_item_id), Buffer.from(itemId)) < 0),
      );
      return (rows[0]?.count ?? 0) - hiddenBefore.length;
    });
    return {
      records,
      isVisible,
      hidden,
      visibleBefore,
      read: (where: Statement.Fragment, limit?: Statement.Fragment) =>
        readTimelineWindow(threadId, includePersistentOutput, where, limit),
    };
  });

  return {
    timelineIndexes,
    messageToolCandidate,
    readMessageTool,
    readTimelineIndex,
    delegatedHistoryRevision,
    readSnapshotTimelineIndex,
    localTimelineRow,
    openLocalTimeline,
  };
};

export type TimelineIndexReads = ReturnType<typeof makeTimelineIndex>;
export type LocalTimeline = NonNullable<
  Effect.Success<ReturnType<TimelineIndexReads["openLocalTimeline"]>>
>;

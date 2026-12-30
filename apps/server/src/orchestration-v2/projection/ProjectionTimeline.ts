import {
  readDelegatedForkItems,
  readDelegatedForkSegments,
  sanitizeDelegatedItem,
} from "../ContextHandoffService.ts";
import { conversationToolContent } from "@hobotnica/shared/toolOutput";
import { projectTurnItemForWire } from "../WireProjection.ts";
import { makeThreadFind } from "../ThreadFind.ts";
import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@hobotnica/contracts";
import { RunId, ThreadId, TurnItemId, NodeId } from "@hobotnica/contracts";
import { createOrchestrationV2TurnItemVisibility } from "@hobotnica/shared/orchestrationV2Timeline";
import * as Effect from "effect/Effect";
import { readRunLedger } from "../RunLedger.ts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import {
  isFoldableWorkItem,
  isThreadHistoryUserTurn,
  isConversationHistoryItem,
  OLDER_THREAD_USER_TURN_LIMIT,
  THREAD_HISTORY_MAX_RAW_ROW_BYTES,
  THREAD_HISTORY_PAGE_BODY_BYTES,
  missingInterruptRequests,
  DEFERRED_WORK_ITEM_TYPES,
  decodeThreadHistoryCursor,
  deferWorkHistoryRows,
  findCursorEndIndex,
  InvalidThreadHistoryCursorError,
  selectDeferredWorkPage,
  olderHistoryPagePolicy,
  projectedRowEncodedBytes,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  type SelectTimelinePageResult,
  type ThreadHistoryCursorPayload,
  type ThreadHistoryPrefix,
} from "../threadHistoryPaging.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  type IndexedTimelineRow,
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type PayloadRow,
  type PositionedTimelineRow,
  type ProjectionStoreV2Shape,
  type ProjectionTimelinePageOptions,
  type ProjectionWindow,
  type TimelineIndex,
  type TimelineIndexItem,
  type TimelineIndexRow,
  createInheritedTurnItemVisibility,
  decodeSubagentPayload,
  decodeTurnItemPayload,
  encodeIdList,
  encodeTimelineSources,
  inheritedRunFork,
  isMessageId,
  makeForkMarkerTurnItem,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";

type ProjectionTimelineDeps = ProjectionServices & ProjectionReads;

/** Timeline indexes, history pages, timeline pages and snapshot windows. */
export const makeProjectionTimeline = Effect.fnUntraced(function* (ctx: ProjectionTimelineDeps) {
  const {
    CONVERSATION_INDEX_EXCLUDED_TYPES,
    controlReadError,
    delegatedHistoryIndex,
    displayJsonField,
    getForkSourceRunIds,
    getThreadRecords,
    getTurnItem,
    hydrateDelegatedRows,
    isolateDisplayRow,
    readDelegatedTimelineIndex,
    readProjection,
    sql,
    timelinePayload,
  } = ctx;

  // Least recently used first; a few cover clients scrolling side by side without pinning every thread.
  const TIMELINE_INDEX_CACHE_LIMIT = 8;
  const FORK_HISTORY_CACHE_LIMIT = 8;
  const timelineIndexes = new Map<
    string,
    { readonly sequence: number; readonly index: TimelineIndex }
  >();

  // Every seat of a wave forks the same pinned runs, so their sanitized history is read once.
  // The key is the pin plus the newest event revision of only those runs' items: the parent's
  // wave and task events advance its stream without changing what a seat inherits, and a
  // deleted source drops its segments from the pin.
  const pinnedItemFingerprint = (threadId: ThreadId, runIds: ReadonlyArray<string>) =>
    sql<{ readonly items: number; readonly revision: number | null }>`
        WITH pinned_items AS (
          SELECT turn_item_id FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE thread_id = ${threadId}
            AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
        )
        SELECT (SELECT COUNT(*) FROM pinned_items) AS items, (
          SELECT MAX(event.sequence) FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_agent_stream_sequence
          WHERE event.application_event_version = 2 AND event.aggregate_kind = 'thread'
            AND event.stream_id = ${threadId} AND event.event_type = 'turn-item.updated'
            AND (CASE WHEN json_valid(event.payload_json)
              THEN json_extract(event.payload_json, '$.id') END)
              IN (SELECT turn_item_id FROM pinned_items)
        ) AS revision
      `.pipe(
      Effect.map(([row]) => `${row?.items ?? 0}/${row?.revision ?? 0}`),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );
  const forkHistoryItems = new Map<
    string,
    Effect.Success<ReturnType<typeof readDelegatedForkItems>>
  >();
  const getDelegatedForkHistory: ProjectionStoreV2Shape["getDelegatedForkHistory"] = (thread) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const store = { getThreadRecords, getForkSourceRunIds };
          const { segments, sourceThreadIds } = yield* readDelegatedForkSegments(store, thread);
          const revision = yield* delegatedHistoryRevision(thread.id, sourceThreadIds);
          const key = (yield* Effect.forEach(segments, ({ threadId, direct, runs }) => {
            const runIds = runs.map(({ id }) => id);
            return pinnedItemFingerprint(threadId, runIds).pipe(
              Effect.map(
                (fingerprint) => `${threadId}\t${direct}\t${runIds.join("\t")}\t${fingerprint}`,
              ),
            );
          })).join("\n");
          const cached = forkHistoryItems.get(key);
          const history = cached ?? (yield* readDelegatedForkItems(store, segments));
          forkHistoryItems.delete(key);
          forkHistoryItems.set(key, history);
          const oldest = forkHistoryItems.keys().next();
          if (forkHistoryItems.size > FORK_HISTORY_CACHE_LIMIT && oldest.done !== true)
            forkHistoryItems.delete(oldest.value);
          return { ...history, sourceThreadIds, revision };
        }),
      )
      .pipe(Effect.mapError(controlReadError(thread.id)));
  const delegatedTimelinePayload = timelinePayload(
    sql`json_extract(wanted.value, '$.delegated') = 1`,
  );

  const getRunProviderRecords: ProjectionStoreV2Shape["getRunProviderRecords"] = Effect.fn(
    "ProjectionStore.getRunProviderRecords",
  )(
    function* (threadId, runId, nodeId) {
      const controls = yield* getThreadRecords(threadId, ["runs", "nodes"], {
        runIds: [runId],
        nodeIds: [nodeId],
      });
      const run = controls.runs[0];
      const attemptIds = run?.activeAttemptId == null ? [] : [run.activeAttemptId];
      const records = yield* getThreadRecords(
        threadId,
        ["providerThreads", "providerTurns", "attempts"],
        {
          providerThreadIds: run?.providerThreadId == null ? [] : [run.providerThreadId],
          providerTurnAttemptIds: attemptIds,
          attemptIds,
        },
      );
      const attemptTurnId = records.attempts[0]?.providerTurnId;
      if (records.providerTurns.length > 0 || attemptTurnId == null)
        return { ...controls, ...records };
      // A steered run's attempt can point at a provider turn that another attempt started.
      const { providerTurns } = yield* getThreadRecords(threadId, ["providerTurns"], {
        providerTurnIds: [attemptTurnId],
      });
      return { ...controls, ...records, providerTurns };
    },
    (effect, threadId, _runId, _nodeId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getRunCardRecords: ProjectionStoreV2Shape["getRunCardRecords"] = Effect.fn(
    "ProjectionStore.getRunCardRecords",
  )(
    function* (threadId, runId, nodeId, cardType) {
      const records = yield* getRunProviderRecords(threadId, runId, nodeId);
      const { turnItems } = yield* getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: [cardType],
      });
      return { ...records, turnItems };
    },
    (effect, threadId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getThreadSnapshot: ProjectionStoreV2Shape["getThreadSnapshot"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const projection = yield* readDisplayProjection(threadId);
          // Deletion keeps the rows for surviving forks; a client reads the thread as gone.
          if (projection.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
            SELECT MAX(sequence) AS snapshot_sequence
            FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
          `;
          return {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
            projection: {
              ...projection,
              ...(yield* readRunLedger(sql, threadId)),
            },
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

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

  const readDisplayProjection = Effect.fn("ProjectionStore.readDisplayProjection")(
    (threadId: ThreadId, window?: ProjectionWindow) =>
      readProjection(threadId, new Set(), window, true),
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

  const getAssistantMessageItem: ProjectionStoreV2Shape["getAssistantMessageItem"] = Effect.fn(
    "ProjectionStore.getAssistantMessageItem",
  )(
    function* (threadId, messageId) {
      const { thread } = yield* getThreadRecords(threadId, []);
      if (thread.deletedAt !== null) return null;
      if (inheritedRunFork(thread) === null && thread.contextForkSource == null) {
        const rows = yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND type = 'assistant_message'
              -- Spelled as the message index's own WHERE, so its predicate matches.
              AND type IN ('user_message', 'assistant_message') AND json_valid(payload_json)
              AND json_extract(payload_json, '$.messageId') = ${messageId}
            LIMIT 1
          `;
        return rows[0] ? yield* decodeTurnItemPayload(rows[0].payload_json) : null;
      }
      const index = yield* readSnapshotTimelineIndex(threadId, false);
      const row = index.visible.findLast(
        ({ item }) => item.type === "assistant_message" && item.messageId === messageId,
      );
      if (row === undefined) return null;
      if (row.delegated) {
        const item = (yield* hydrateDelegatedRows([row]))[0]?.item;
        return item === undefined ? null : { ...item, delegatedHistory: true as const };
      }
      return yield* getTurnItem({ threadId: row.sourceThreadId, itemId: row.sourceItemId });
    },
    (effect, threadId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const { searchThread, searchThreadStream } = yield* makeThreadFind(
    (threadId, includeMessageTools) =>
      readTimelineIndex(threadId, new Set(), false, false, includeMessageTools).pipe(
        Effect.map((index) => index.visible),
      ),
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
  type LocalTimeline = NonNullable<Effect.Success<ReturnType<typeof openLocalTimeline>>>;

  /** True when a visible user turn starts before the ordinal. Reads the nearest user messages. */
  const olderUserTurn = (local: LocalTimeline, ordinal: number) =>
    sql<{
      run_id: string | null;
      node_id: string | null;
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]>;
    }>`
        SELECT item.run_id, item.node_id,
          ${displayJsonField("item.payload_json", "$.inputIntent")} AS input_intent
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
        WHERE item.thread_id = ${local.records.thread.id} AND item.type = 'user_message'
          AND item.ordinal < ${ordinal}
          AND ${displayJsonField("item.payload_json", "$.inputIntent")} IN ('turn_start', 'queued_turn')
          AND ${displayJsonField("item.payload_json", "$.createdBy")} = 'user'
        ORDER BY item.ordinal DESC, item.turn_item_id DESC
        LIMIT ${local.hidden.length + 1}`.pipe(
      Effect.map((rows) =>
        rows.some((row) =>
          local.isVisible({
            type: "user_message",
            runId: row.run_id === null ? null : RunId.make(row.run_id),
            nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
            inputIntent: row.input_intent,
          }),
        ),
      ),
    );

  /**
   * A notification starts a turn only as its run's first input. For each run whose first input
   * in `rows` is a notification, this finds whether an input row sits before the ordinal.
   */
  const runsStartedBefore = Effect.fn("ProjectionStore.runsStartedBefore")(function* (
    local: LocalTimeline,
    ordinal: number,
    rows: ReadonlyArray<TimelineIndexRow>,
  ) {
    const seen = new Set<string>();
    const unknown = new Set<string>();
    for (const { item } of rows) {
      if (item.runId === null) continue;
      if (item.type !== "user_message" && item.type !== "notification") continue;
      if (item.type === "notification" && !seen.has(item.runId)) unknown.add(item.runId);
      seen.add(item.runId);
    }
    if (unknown.size === 0) return new Set<string>();
    const counts = yield* sql<{ run_id: string; inputs: number }>`
        SELECT wanted.value AS run_id, (
          SELECT COUNT(*) FROM orchestration_v2_projection_turn_items AS input
            INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
          WHERE input.thread_id = ${local.records.thread.id}
            AND input.ordinal >= (
              SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
              WHERE run_id = wanted.value
            )
            AND input.ordinal < ${ordinal}
            AND input.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
            AND input.type IN ('user_message', 'notification')
            AND input.run_id = wanted.value
        ) AS inputs
        FROM json_each(${encodeIdList([...unknown])}) AS wanted`;
    const isHiddenInput = (row: LocalTimeline["hidden"][number], runId: string) =>
      row.run_id === runId &&
      row.ordinal < ordinal &&
      (row.type === "user_message" || row.type === "notification");
    return new Set(
      counts.flatMap((row) =>
        row.inputs > local.hidden.filter((hidden) => isHiddenInput(hidden, row.run_id)).length
          ? [row.run_id]
          : [],
      ),
    );
  });

  /**
   * Selects an older history page from the rows near its cursor. The window grows until the
   * page ends inside rows whose inputs are all known, so `select` gives the page it gives on
   * the full index. Null when the cursor names no visible row, which needs the full index.
   */
  const selectHistoryPageInWindow = Effect.fn("ProjectionStore.selectHistoryPageInWindow")(
    function* <
      Selection extends {
        readonly page: SelectTimelinePageResult<IndexedTimelineRow>;
        readonly historyItems: ReadonlyArray<IndexedTimelineRow>;
      },
    >(
      local: LocalTimeline,
      input: {
        readonly cursor: ThreadHistoryCursorPayload;
        readonly throughEntryId: string | undefined;
        readonly workMode: "deferred" | "work" | undefined;
      },
      select: (
        indexed: ReadonlyArray<IndexedTimelineRow>,
        prefix?: ThreadHistoryPrefix,
        requests?: ReadonlyArray<IndexedTimelineRow>,
      ) => Effect.Effect<Selection, ProjectionStoreV2Error>,
    ) {
      const threadId = local.records.thread.id;
      const cursor = input.cursor;
      const invalidCursor = () =>
        new ProjectionStoreReadError({ threadId, cause: new InvalidThreadHistoryCursorError() });
      if (cursor.st !== threadId) return yield* invalidCursor();
      // Looked up by key alone: with the thread in the query, SQLite scans the thread's index.
      const ends = (yield* sql<{ turn_item_id: string; thread_id: string; ordinal: number }>`
          SELECT turn_item_id, thread_id, ordinal FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN (${cursor.si}, ${input.throughEntryId ?? cursor.si})`).filter(
        (row) => row.thread_id === threadId,
      );
      const upper = ends.find((row) => row.turn_item_id === cursor.si)?.ordinal;
      if (upper === undefined) return yield* invalidCursor();
      /* Runs for each window this operation tries; the operation owns the span. */
      const indexFrom = Effect.fnUntraced(function* (
        items: ReadonlyArray<TimelineIndexItem>,
        from: number | null,
      ) {
        const base = from === null ? 0 : yield* local.visibleBefore(from);
        return items.filter(local.isVisible).map((item, offset): IndexedTimelineRow => ({
          ...localTimelineRow(item),
          position: base + offset,
          canonicalPosition: base + offset,
        }));
      });
      const isCursorRow = (row: TimelineIndexRow) => row.sourceItemId === cursor.si;
      // The ordinals come from the stop request index, so this does not walk the thread.
      const interruptRequests = yield* Effect.cached(
        local
          .read(
            sql`AND item.type = 'run_interrupt_request' AND item.ordinal IN (
              SELECT ordinal FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request')`,
          )
          .pipe(Effect.flatMap((items) => indexFrom(items, null))),
      );

      if (input.workMode === "work") {
        // A work group lies between its first row and the cursor, so that range is the read.
        const lower = ends.find((row) => row.turn_item_id === input.throughEntryId)?.ordinal;
        if (lower === undefined) return null;
        const indexed = yield* indexFrom(
          yield* local.read(sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`),
          lower,
        );
        if (!indexed.some(isCursorRow)) return null;
        if (!indexed.some((row) => row.sourceItemId === input.throughEntryId)) return null;
        return {
          indexed,
          selection: yield* select(indexed),
          olderUserTurn: olderUserTurn(local, lower),
          interruptRequests,
        };
      }

      const rowsBelow = (ordinal: number, count: number) =>
        sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND ordinal < ${ordinal}
            ORDER BY ordinal DESC LIMIT 1 OFFSET ${count - 1}`.pipe(
          Effect.map((rows) => rows[0]?.ordinal ?? null),
        );
      // `trusted` is the lowest ordinal the page may reach. `lower` can sit below it, because
      // a run that folds work is read whole.
      let step = THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT;
      let trusted = yield* rowsBelow(upper, step);
      let lower = trusted;
      let higher = upper;
      let items = yield* local.read(
        lower === null
          ? sql`AND item.ordinal <= ${upper}`
          : sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`,
      );
      const wholeRuns = new Set<string>();
      while (true) {
        if (input.workMode === "deferred") {
          // Folding needs every row of a run: its stop and error rows, and its group sizes.
          const folding = new Set<string>();
          for (const item of items) {
            if (item.runId === null || wholeRuns.has(item.runId)) continue;
            if (item.ordinal > upper || (trusted !== null && item.ordinal < trusted)) continue;
            if (isFoldableWorkItem(item) && local.isVisible(item)) folding.add(item.runId);
          }
          if (folding.size > 0) {
            const runs = encodeIdList([...folding]);
            const [extent] = yield* sql<{ lower: number; higher: number }>`
                SELECT MIN(run.lower) AS lower, MAX(run.higher) AS higher FROM (
                  SELECT
                    (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS lower,
                    (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS higher
                  FROM json_each(${runs}) AS wanted
                ) AS run`;
            if (extent !== undefined && lower !== null && extent.lower < lower) {
              const below = yield* local.read(
                sql`AND item.ordinal >= ${extent.lower} AND item.ordinal < ${lower}`,
              );
              items = below.concat(items);
              lower = extent.lower;
            }
            if (extent !== undefined && extent.higher > higher) {
              const newer = yield* local.read(
                sql`AND item.ordinal > ${higher} AND item.ordinal <= ${extent.higher}`,
              );
              items = items.concat(newer);
              higher = extent.higher;
            }
            for (const runId of folding) wholeRuns.add(runId);
          }
        }
        const indexed = yield* indexFrom(items, lower);
        const end = indexed.findIndex(isCursorRow);
        if (end < 0) return null;
        const older = lower === null ? Effect.succeed(false) : olderUserTurn(local, lower);
        const prefix: ThreadHistoryPrefix | undefined =
          lower === null
            ? undefined
            : {
                hasUserTurn: indexed.slice(0, end).some((row) => isThreadHistoryUserTurn(row.item))
                  ? false
                  : yield* older,
                startedRuns: yield* runsStartedBefore(local, lower, indexed),
              };
        const selection = yield* select(
          indexed,
          prefix,
          indexed.some((row) => row.item.type === "run_interrupt_result")
            ? yield* interruptRequests
            : [],
        );
        // The full index checks for persistent tool output in the cursor's run.
        if (!selection.historyItems.some(isCursorRow)) return null;
        const oldest = selection.page.oldestScanned;
        if (
          lower === null ||
          (trusted !== null &&
            oldest !== undefined &&
            oldest !== selection.historyItems[0] &&
            oldest.item.ordinal >= trusted)
        ) {
          return { indexed, selection, olderUserTurn: older, interruptRequests };
        }
        step *= 2;
        trusted = trusted === null ? null : yield* rowsBelow(trusted, step);
        if (trusted === null || trusted < lower) {
          const below = yield* local.read(
            trusted === null
              ? sql`AND item.ordinal < ${lower}`
              : sql`AND item.ordinal >= ${trusted} AND item.ordinal < ${lower}`,
          );
          items = below.concat(items);
          lower = trusted;
        }
      }
    },
  );

  const historyRowBytes = (row: IndexedTimelineRow, subagentOwner?: ThreadId) => {
    if (row.hydrated !== undefined) return Buffer.byteLength(JSON.stringify(row.hydrated)) + 256;
    const payloadBytes = row.item.payloadBytes ?? 0;
    const subagentBytes = row.sourceThreadId === subagentOwner ? (row.item.subagentBytes ?? 0) : 0;
    return (
      Buffer.byteLength(
        JSON.stringify([
          row.sourceThreadId,
          row.sourceItemId,
          row.item.runId,
          row.item.nodeId,
          row.item.parentItemId,
        ]),
      ) +
      (payloadBytes > THREAD_HISTORY_MAX_RAW_ROW_BYTES &&
      DEFERRED_WORK_ITEM_TYPES.some((type) => type === row.item.type)
        ? 512
        : payloadBytes) +
      (subagentBytes <= THREAD_HISTORY_MAX_RAW_ROW_BYTES ? subagentBytes + 1 : 0) +
      (row.item.deferredWork === undefined
        ? 0
        : Buffer.byteLength(JSON.stringify(row.item.deferredWork))) +
      256
    );
  };

  const decodeHistoryTimestamp = Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString);
  const summarizeOversizedHistoryItem = Effect.fn("ProjectionStore.summarizeOversizedHistoryItem")(
    function* (item: TimelineIndexItem, updatedAt: string) {
      const base = {
        id: item.id,
        threadId: item.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        parentItemId: item.parentItemId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        ordinal: item.ordinal,
        status: item.status,
        title: "History item details omitted",
        startedAt: null,
        completedAt: null,
        updatedAt: yield* decodeHistoryTimestamp(updatedAt),
      };
      const message = "Details exceed the history page size limit.";
      switch (item.type) {
        case "command_execution":
          return { ...base, type: item.type, input: message, outputOmitted: true } as const;
        case "dynamic_tool":
          return {
            ...base,
            type: item.type,
            toolName: null,
            input: message,
            outputOmitted: true,
          } as const;
        default:
          return { ...base, type: "system_notice", message } as const;
      }
    },
  );

  const compareLocalHistoryKey = (left: TimelineIndexItem, right: TimelineIndexItem) =>
    left.ordinal - right.ordinal || Buffer.compare(Buffer.from(left.id), Buffer.from(right.id));

  const resolveHistoryEnd = (
    indexed: ReadonlyArray<IndexedTimelineRow>,
    cursor: ThreadHistoryCursorPayload,
    hiddenAnchor?: TimelineIndexItem,
  ) => {
    if (hiddenAnchor !== undefined) {
      // A stored but hidden local anchor still has the same SQLite ordering key.
      const nextVisible = indexed.findIndex(
        (row) => row.visibility === "local" && compareLocalHistoryKey(row.item, hiddenAnchor) >= 0,
      );
      return nextVisible === -1 ? indexed.length : nextVisible;
    }
    return findCursorEndIndex(indexed, cursor);
  };

  const getThreadHistoryPage: ProjectionStoreV2Shape["getThreadHistoryPage"] = (
    threadId,
    cursor,
    throughEntryId,
    conversationOnly,
    workMode,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const decoded = Result.try(() => decodeThreadHistoryCursor(cursor));
          if (Result.isFailure(decoded))
            return yield* new ProjectionStoreReadError({ threadId, cause: decoded.failure });
          const decodedCursor = decoded.success;
          const withWork = workMode !== undefined;
          // A jump to a target entry selects from the whole index.
          const local =
            (workMode === "work") === (throughEntryId !== undefined)
              ? yield* openLocalTimeline(threadId, withWork)
              : null;
          const full = local === null ? yield* readSnapshotTimelineIndex(threadId, withWork) : null;
          if ((local ?? full)?.records.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const revisions = yield* sql<{
            sequence: number;
          }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
          FROM orchestration_events WHERE application_event_version = 2
          AND aggregate_kind = 'thread' AND stream_id = ${threadId}`;
          const snapshotSequence = revisions[0]?.sequence ?? 0;
          const select = (
            indexed: ReadonlyArray<IndexedTimelineRow>,
            prefix?: ThreadHistoryPrefix,
            requests: ReadonlyArray<IndexedTimelineRow> = indexed,
            hiddenAnchor?: TimelineIndexItem,
          ) =>
            Effect.try({
              try: () => {
                const historyItems =
                  workMode === "deferred" ? deferWorkHistoryRows(indexed) : indexed;
                const anchorEnd = resolveHistoryEnd(indexed, decodedCursor, hiddenAnchor);
                const readPolicy = {
                  ...THREAD_HISTORY_PAGE_POLICY,
                  maxEncodedBytes: THREAD_HISTORY_PAGE_BODY_BYTES,
                };
                const policy = olderHistoryPagePolicy({
                  items: indexed,
                  cursor,
                  throughEntryId,
                  exclusiveEndIndex: anchorEnd,
                  policy: { ...readPolicy, maxUserTurns: OLDER_THREAD_USER_TURN_LIMIT },
                });
                // Folding can hide the cursor's row: a snapshot folds no work in a thread with no
                // user turn. The page then ends at the first row kept from the cursor on.
                const cursorRow = indexed[anchorEnd];
                const end =
                  cursorRow === undefined
                    ? -1
                    : historyItems.findIndex(
                        (row) => row.canonicalPosition >= cursorRow.canonicalPosition,
                      );
                const requestBytes = new Map<string, number>();
                for (const request of requests) {
                  if (request.item.type !== "run_interrupt_request" || request.item.runId === null)
                    continue;
                  const key = request.item.runId;
                  requestBytes.set(key, (requestBytes.get(key) ?? 0) + historyRowBytes(request));
                }
                const rowEncodedBytes = (row: IndexedTimelineRow) =>
                  historyRowBytes(row, threadId) +
                  (row.item.type === "run_interrupt_result" &&
                  row.item.runId !== null &&
                  workMode !== "work"
                    ? (requestBytes.get(row.item.runId) ?? 0)
                    : 0);
                const page =
                  workMode === "work"
                    ? selectDeferredWorkPage({
                        items: indexed,
                        cursor,
                        exclusiveEndIndex: anchorEnd,
                        throughEntryId,
                        snapshotSequence,
                        rowEncodedBytes,
                        policy: readPolicy,
                      })
                    : selectHistoryPageFromCursor({
                        items: historyItems,
                        cursor,
                        exclusiveEndIndex: end === -1 ? historyItems.length : end,
                        snapshotSequence,
                        rowEncodedBytes,
                        policy,
                        prefix,
                      });
                return { page, historyItems };
              },
              catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
            });
          const window =
            local === null
              ? null
              : yield* selectHistoryPageInWindow(
                  local,
                  { cursor: decodedCursor, throughEntryId, workMode },
                  select,
                );
          const whole = Effect.gen(function* () {
            const index = full ?? (yield* readSnapshotTimelineIndex(threadId, withWork));
            const indexed = index.visible.map((row, position): IndexedTimelineRow => ({
              ...row,
              position,
              canonicalPosition: position,
            }));
            const hiddenAnchor =
              decodedCursor.st === threadId &&
              !indexed.some((row) => row.sourceItemId === decodedCursor.si)
                ? index.local.find((row) => row.sourceItemId === decodedCursor.si)?.item
                : undefined;
            let selection = yield* select(indexed, undefined, indexed, hiddenAnchor);
            // Only the runs spanned by the page need an inline-output lookup.
            const scannedRuns = new Set<string>();
            const persistentOutputs = new Set<string>();
            // Rows hidden in a work group move the page, so scan up to the cursor boundary.
            const cursorPosition =
              workMode === undefined
                ? -1
                : Math.min(
                    resolveHistoryEnd(indexed, decodedCursor, hiddenAnchor),
                    indexed.length - 1,
                  );
            while (true) {
              if (workMode === undefined) break;
              const { page } = selection;
              const span = [...page.items.slice(0, 1), ...page.items.slice(-1)].map(
                (row) => row.canonicalPosition,
              );
              if (cursorPosition >= 0) span.push(cursorPosition);
              if (span.length === 0) break;
              const runs = new Map(
                // A work page holds rows of one run, which can be the rows that have no run.
                (workMode === "work"
                  ? page.items.slice(0, 1)
                  : indexed.slice(Math.min(...span), Math.max(...span) + 1)
                ).flatMap(({ sourceThreadId, item }) =>
                  (workMode === "work" ||
                    (item.runId !== null &&
                      (item.runStatus === "completed" || item.attemptStatus === "superseded"))) &&
                  !scannedRuns.has(`${sourceThreadId}:${item.runId}`)
                    ? [
                        [
                          `${sourceThreadId}:${item.runId}`,
                          { threadId: sourceThreadId, id: item.runId },
                        ] as const,
                      ]
                    : [],
                ),
              );
              if (runs.size === 0) break;
              for (const run of runs.keys()) scannedRuns.add(run);
              const found = yield* sql<{ thread_id: string; turn_item_id: string }>`
          SELECT item.thread_id, item.turn_item_id
          FROM json_each(${yield* encodeTimelineSources([...runs.values()])}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
            ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.run_id IS json_extract(wanted.value, '$.id')
          WHERE item.status = 'completed' AND item.inline_work_output = 1`;
              if (found.length === 0) break;
              for (const row of found)
                persistentOutputs.add(`${row.thread_id}:${row.turn_item_id}`);
              selection = yield* select(
                indexed.map((row) =>
                  persistentOutputs.has(`${row.sourceThreadId}:${row.sourceItemId}`)
                    ? { ...row, item: { ...row.item, persistentOutput: true } }
                    : row,
                ),
                undefined,
                indexed,
                hiddenAnchor,
              );
            }
            return {
              indexed,
              selection,
              olderUserTurn: Effect.succeed(false),
              interruptRequests: Effect.succeed(indexed),
            };
          });
          const { indexed, selection, olderUserTurn, interruptRequests } = window ?? (yield* whole);
          const { page } = selection;
          const end = (page.items.at(-1)?.canonicalPosition ?? -1) + 1;
          const hasUserTurns =
            conversationOnly === true &&
            (indexed.some(
              (row) => row.canonicalPosition < end && isThreadHistoryUserTurn(row.item),
            ) ||
              (yield* olderUserTurn));
          const selected = hasUserTurns
            ? page.items.filter((row) => isConversationHistoryItem(row.item))
            : page.items;
          const candidates =
            workMode !== "work" && selected.some((row) => row.item.type === "run_interrupt_result")
              ? missingInterruptRequests(yield* interruptRequests, selected)
              : [];
          let remainingBytes = selected.reduce(
            (remaining, row) => remaining - historyRowBytes(row, threadId),
            THREAD_HISTORY_PAGE_BODY_BYTES,
          );
          const requests = candidates.filter((row) => {
            const bytes = historyRowBytes(row);
            if (bytes > remainingBytes) return false;
            remainingBytes -= bytes;
            return true;
          });
          const requested = [...requests, ...selected];
          const sources = yield* encodeTimelineSources(
            requested
              .filter((row) => row.hydrated === undefined)
              .map((row) => ({
                threadId: row.sourceThreadId,
                id: row.sourceItemId,
                delegated: row.delegated,
              })),
          );
          const payloads = yield* sql<{
            turn_item_id: string;
            payload_json: string | null;
            updated_at: string;
          }>`
              WITH sizes AS (
                SELECT item.rowid AS item_rowid, json_extract(wanted.value, '$.delegated') AS delegated,
                  SUM(CASE WHEN json_extract(wanted.value, '$.delegated') = 1 AND item.type = 'file_change' THEN 512
                    WHEN item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
                      OR octet_length(item.payload_json) <= ${THREAD_HISTORY_MAX_RAW_ROW_BYTES}
                    THEN octet_length(item.payload_json) ELSE 0 END) OVER (ORDER BY wanted.key) AS bytes
                FROM json_each(${sources}) wanted
                CROSS JOIN orchestration_v2_projection_turn_items item
                  ON item.turn_item_id = json_extract(wanted.value, '$.id')
                  AND item.thread_id = json_extract(wanted.value, '$.threadId')
              )
              SELECT item.turn_item_id, item.updated_at,
                CASE WHEN sizes.delegated = 1 OR item.type NOT IN ${CONVERSATION_INDEX_EXCLUDED_TYPES}
                    OR (sizes.bytes <= ${THREAD_HISTORY_PAGE_BODY_BYTES}
                      AND octet_length(item.payload_json) <= ${THREAD_HISTORY_MAX_RAW_ROW_BYTES})
                  THEN ${timelinePayload(sql`sizes.delegated = 1`)}
                END AS payload_json
              FROM sizes CROSS JOIN orchestration_v2_projection_turn_items item
                ON item.rowid = sizes.item_rowid`;
          const byIdentity = new Map(payloads.map((row) => [row.turn_item_id, row]));
          const pageItems = (yield* Effect.forEach(requested, (row, position) =>
            Effect.gen(function* () {
              const stored = byIdentity.get(row.sourceItemId);
              const decoded =
                row.hydrated ??
                (yield* isolateDisplayRow<OrchestrationV2TurnItem>(
                  stored?.payload_json === null
                    ? summarizeOversizedHistoryItem(row.item, stored.updated_at)
                    : decodeTurnItemPayload(stored?.payload_json ?? "null"),
                  {
                    threadId: row.sourceThreadId,
                    itemId: row.sourceItemId,
                    record: "history turn item",
                  },
                ));
              const item =
                row.delegated && decoded !== null ? sanitizeDelegatedItem(decoded) : decoded;
              if (item === null) return null;
              return {
                position,
                visibility: row.visibility,
                sourceThreadId: row.sourceThreadId,
                sourceItemId: row.sourceItemId,
                item: projectTurnItemForWire(
                  row.item.deferredWork === undefined
                    ? item
                    : { ...item, deferredWork: row.item.deferredWork },
                ),
              };
            }),
          )).filter((row) => row !== null);
          const rows = conversationOnly
            ? pageItems.filter((row) => isConversationHistoryItem(requested[row.position]!.item))
            : pageItems;
          const subagentIds = rows.flatMap(({ sourceThreadId, item }) =>
            item.type === "subagent" && sourceThreadId === threadId ? [item.subagentId] : [],
          );
          const rawBytes = payloads.reduce(
            (bytes, row) => bytes + Buffer.byteLength(row.payload_json ?? ""),
            0,
          );
          const wireBytes = rows.reduce(
            (bytes, row) => bytes + projectedRowEncodedBytes(row) + 1,
            0,
          );
          const subagentBudget = THREAD_HISTORY_PAGE_BODY_BYTES - Math.max(rawBytes, wireBytes);
          const subagentRows =
            subagentIds.length === 0 || subagentBudget <= 0
              ? []
              : yield* sql<PayloadRow & { subagent_id: string }>`
                WITH sizes AS (
                  SELECT rowid AS agent_rowid, SUM(octet_length(payload_json) + 1)
                    OVER (ORDER BY COALESCE(started_at, ''), subagent_id) AS bytes
                  FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId}
                    AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(subagentIds)}))
                    AND octet_length(payload_json) <= ${THREAD_HISTORY_MAX_RAW_ROW_BYTES}
                )
                SELECT subagent.subagent_id, subagent.payload_json
                FROM sizes CROSS JOIN orchestration_v2_projection_subagents subagent
                  ON subagent.rowid = sizes.agent_rowid
                WHERE sizes.bytes <= ${subagentBudget}
                ORDER BY sizes.bytes`;
          const subagents = (yield* Effect.forEach(subagentRows, (row) =>
            isolateDisplayRow(decodeSubagentPayload(row.payload_json), {
              threadId,
              itemId: row.subagent_id,
              record: "history subagent",
            }),
          )).filter((row) => row !== null);
          return {
            snapshotSequence,
            items: rows,
            nextCursor: page.nextCursor,
            hasMoreHistory: page.hasMoreHistory,
            ...(subagents.length === 0 ? {} : { subagents }),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  /**
   * The rows `getTimelinePage` matches, cut after the first `limit + 1`, with their positions
   * in the full visible index. Reads only the rows from the start position to the page end.
   */
  const matchLocalTimelineRows = Effect.fn("ProjectionStore.matchLocalTimelineRows")(function* (
    local: LocalTimeline,
    options: ProjectionTimelinePageOptions,
    totalItems: number,
  ) {
    const threadId = local.records.thread.id;
    const typeFilter = options.itemTypes?.length
      ? sql`AND item.type IN ${sql.in(options.itemTypes)}`
      : sql``;
    if (options.itemId !== undefined) {
      const found = (yield* local.read(
        sql`AND item.turn_item_id = ${options.itemId} ${typeFilter}`,
      )).filter(local.isVisible);
      const matching = yield* Effect.forEach(found, (item) =>
        local
          .visibleBefore(item.ordinal, item.id)
          .pipe(Effect.map((position) => ({ ...localTimelineRow(item), position }))),
      );
      return { matching, totalItems, hasEarlier: false };
    }
    const afterPosition = options.afterPosition ?? -1;
    const firstPosition = Math.max(afterPosition + 1, 0);
    // The row at this raw offset sorts at or before the first wanted row: hidden rows only
    // push visible rows to later offsets.
    const starts = yield* sql<{ ordinal: number }>`
        SELECT ordinal FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
        ORDER BY ordinal ASC, turn_item_id ASC LIMIT 1 OFFSET ${firstPosition}`;
    const start = starts[0]?.ordinal;
    if (start === undefined) {
      const earlier = yield* local.read(typeFilter, sql`LIMIT ${local.hidden.length + 1}`);
      return { matching: [], totalItems, hasEarlier: earlier.some(local.isVisible) };
    }
    const base = yield* local.visibleBefore(start);
    const hiddenAfter = local.hidden.filter((row) => row.ordinal >= start).length;
    const filtered = !!options.itemTypes?.length;
    const candidates = (yield* local.read(
      sql`AND item.ordinal >= ${start} ${typeFilter}`,
      sql`LIMIT ${firstPosition - base + Math.min(options.limit, totalItems) + 1 + hiddenAfter}`,
    )).filter(local.isVisible);
    const positions = new Map<string, number>();
    const last = candidates.at(-1);
    if (filtered && last !== undefined) {
      const hiddenIds = new Set(local.hidden.map((row) => row.turn_item_id));
      const span = yield* sql<{ turn_item_id: string }>`
          SELECT turn_item_id FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND ordinal >= ${start} AND ordinal <= ${last.ordinal}
          ORDER BY ordinal ASC, turn_item_id ASC`;
      for (const row of span) {
        if (!hiddenIds.has(row.turn_item_id))
          positions.set(row.turn_item_id, base + positions.size);
      }
    }
    const rows = candidates.map((item, offset) => ({
      ...localTimelineRow(item),
      position: filtered ? (positions.get(item.id) ?? -1) : base + offset,
    }));
    const matching = rows.filter((row) => row.position > afterPosition);
    // At most `hidden.length` of the first matches before the start are hidden.
    const hasEarlier =
      matching.length < rows.length ||
      (base > 0 &&
        (!filtered ||
          (yield* local.read(
            sql`AND item.ordinal < ${start}
                ${typeFilter}`,
            sql`LIMIT ${local.hidden.length + 1}`,
          )).some(local.isVisible)));
    return { matching, totalItems, hasEarlier };
  });
  const pageMessageTimeline = Effect.fn("ProjectionStore.pageMessageTimeline")(function* <E>(
    options: ProjectionTimelinePageOptions,
    totalItems: number,
    scan: (
      from: number,
      to: number,
      backwards: boolean,
      count: number,
    ) => Effect.Effect<PositionedTimelineRow[], E>,
  ) {
    const from = Math.min(totalItems, Math.max(0, (options.afterPosition ?? -1) + 1));
    const to = Math.min(totalItems, options.beforePosition ?? totalItems);
    const backwards = options.beforePosition !== undefined;
    const matches = yield* scan(from, to, backwards, options.limit + 1);
    const page = matches.slice(0, options.limit);
    if (backwards) page.reverse();
    const hasEarlier =
      (backwards && page.length > 0 && matches.length > page.length) ||
      (yield* scan(0, from, true, 1)).length > 0;
    const hasMore = backwards
      ? (yield* scan(Math.max(0, to), totalItems, false, 1)).length > 0
      : matches.length > page.length;
    return { page, totalItems, hasEarlier, hasMore };
  });

  const scanLocalMessages = (
    local: LocalTimeline,
    totalItems: number,
    types: ProjectionTimelinePageOptions["itemTypes"],
  ) => {
    const threadId = local.records.thread.id;
    const hidden =
      local.hidden.length === 0
        ? sql``
        : sql`AND item.turn_item_id NOT IN (
            SELECT value FROM json_each(${encodeIdList(local.hidden.map((row) => row.turn_item_id))})
          )`;
    const typeFilter = types?.length ? sql`AND item.type IN ${sql.in(types)}` : sql``;
    type Key = { ordinal: number; turn_item_id: TurnItemId };
    const keyAt = (position: number) =>
      sql<Key>`
        SELECT item.ordinal, item.turn_item_id
        FROM orchestration_v2_projection_turn_items AS item
        WHERE item.thread_id = ${threadId} ${hidden}
        ORDER BY item.ordinal, item.turn_item_id LIMIT 1 OFFSET ${position}
      `.pipe(Effect.map((rows) => rows[0]));
    return Effect.fn("ProjectionStore.scanLocalMessages")(function* (
      from: number,
      to: number,
      backwards: boolean,
      count: number,
    ) {
      const matches: Key[] = [];
      if (from >= to) return [];
      const lower = from === 0 ? undefined : yield* keyAt(from);
      const upper = to === totalItems ? undefined : yield* keyAt(to);
      const lowerBound =
        lower === undefined
          ? sql``
          : sql`AND (item.ordinal, item.turn_item_id) >= (${lower.ordinal}, ${lower.turn_item_id})`;
      const upperBound =
        upper === undefined
          ? sql``
          : sql`AND (item.ordinal, item.turn_item_id) < (${upper.ordinal}, ${upper.turn_item_id})`;
      const order = backwards
        ? sql`item.ordinal DESC, item.turn_item_id DESC`
        : sql`item.ordinal ASC, item.turn_item_id ASC`;
      const batchSize = 64;
      let last: Key | undefined;
      while (matches.length < count) {
        const resume =
          last === undefined
            ? sql``
            : backwards
              ? sql`AND (item.ordinal, item.turn_item_id) < (${last.ordinal}, ${last.turn_item_id})`
              : sql`AND (item.ordinal, item.turn_item_id) > (${last.ordinal}, ${last.turn_item_id})`;
        const batch = yield* sql<Key & { type: OrchestrationV2TurnItem["type"] }>`
            SELECT item.ordinal, item.turn_item_id, item.type
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.thread_id = ${threadId} ${lowerBound} ${upperBound} ${resume} ${typeFilter} ${hidden}
              AND (item.type IN ('user_message', 'assistant_message', 'proposed_plan') OR (${messageToolCandidate}))
            ORDER BY ${order} LIMIT ${batchSize}
          `;
        for (const row of batch) {
          if (row.type === "dynamic_tool" && !(yield* readMessageTool(threadId, row.turn_item_id)))
            continue;
          matches.push(row);
          if (matches.length === count) break;
        }
        if (batch.length < batchSize) break;
        last = batch.at(-1);
      }
      if (matches.length === 0) return [];
      // One prefix count, then number only the visible span between accepted keys.
      // A lookahead for hasEarlier/hasMore needs no span scan.
      const first = backwards ? matches.at(-1)! : matches[0]!;
      const final = backwards ? matches[0]! : matches.at(-1)!;
      const base = yield* local.visibleBefore(first.ordinal, first.turn_item_id);
      const positions =
        matches.length === 1
          ? []
          : yield* sql<{ turn_item_id: TurnItemId; offset: number }>`
        SELECT turn_item_id, offset FROM (
          SELECT item.turn_item_id, ROW_NUMBER() OVER (ORDER BY item.ordinal, item.turn_item_id) - 1 AS offset
          FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = ${threadId} ${hidden}
            AND (item.ordinal, item.turn_item_id) BETWEEN
              (${first.ordinal}, ${first.turn_item_id}) AND (${final.ordinal}, ${final.turn_item_id})
        ) WHERE turn_item_id IN (SELECT value FROM json_each(${encodeIdList(matches.map((row) => row.turn_item_id))}))
      `;
      const offsets = new Map(positions.map((row) => [row.turn_item_id, row.offset]));
      return matches.map((row): PositionedTimelineRow => ({
        sourceThreadId: threadId,
        sourceItemId: row.turn_item_id,
        visibility: "local",
        position: base + (offsets.get(row.turn_item_id) ?? 0),
      }));
    });
  };

  /**
   * A `getTimelinePage` page from `matchLocalTimelineRows`. A backward page reads forward from
   * ever earlier starts until it holds `limit` matches or reaches `afterPosition`.
   */
  const readLocalTimelinePage = Effect.fn("ProjectionStore.readLocalTimelinePage")(function* (
    local: LocalTimeline,
    options: ProjectionTimelinePageOptions,
  ) {
    const totals = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${local.records.thread.id}`;
    const totalItems = (totals[0]?.count ?? 0) - local.hidden.length;
    if (options.limit === 0) {
      return {
        page: [],
        totalItems,
        hasMore: totalItems > (options.afterPosition ?? -1) + 1,
        hasEarlier: (options.afterPosition ?? -1) >= 0,
      };
    }
    if (options.view !== "activity" && options.itemId === undefined)
      return yield* pageMessageTimeline(
        options,
        totalItems,
        scanLocalMessages(local, totalItems, options.itemTypes),
      );
    if (options.beforePosition === undefined || options.itemId !== undefined) {
      const { matching, hasEarlier } = yield* matchLocalTimelineRows(local, options, totalItems);
      return {
        page: matching.slice(0, options.limit),
        totalItems,
        hasMore: matching.length > options.limit,
        hasEarlier,
      };
    }
    const afterPosition = options.afterPosition ?? -1;
    const end = Math.min(options.beforePosition, totalItems);
    let span = Math.max(options.limit, 1);
    while (true) {
      // The `span` positions before `end` hold at most `span` matches, so a forward read of
      // `span + 1` from the start holds all of them and shows whether any follow.
      const from = Math.max(afterPosition, end - span - 1);
      const read = yield* matchLocalTimelineRows(
        local,
        { ...options, afterPosition: from, limit: span },
        totalItems,
      );
      const before = read.matching.filter((row) => row.position < end);
      if (before.length >= options.limit || from === afterPosition) {
        const page = before.slice(Math.max(0, before.length - options.limit));
        return {
          page,
          totalItems,
          hasMore: read.matching.length > before.length,
          hasEarlier: read.hasEarlier || before.length > page.length,
        };
      }
      span *= 2;
    }
  });

  const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const local =
            options.attachmentId === undefined &&
            Number.isSafeInteger(options.limit) &&
            options.limit >= 0 &&
            Number.isSafeInteger(options.afterPosition ?? -1) &&
            (options.beforePosition === undefined ||
              options.beforePosition === Number.POSITIVE_INFINITY ||
              Number.isSafeInteger(options.beforePosition))
              ? yield* openLocalTimeline(threadId)
              : null;
          const whole = Effect.gen(function* () {
            if (options.limit === 0) {
              const { visible } = yield* readTimelineIndex(threadId, new Set(), false, true);
              return {
                page: [],
                totalItems: visible.length,
                hasMore: visible.length > (options.afterPosition ?? -1) + 1,
                hasEarlier: (options.afterPosition ?? -1) >= 0,
              };
            }
            const index = yield* readSnapshotTimelineIndex(threadId, false);
            const attachmentOwners =
              options.attachmentId === undefined
                ? undefined
                : new Set(
                    (yield* sql<{ thread_id: string; turn_item_id: string }>`
          SELECT item.thread_id, item.turn_item_id
          FROM orchestration_v2_projection_turn_items AS item,
            json_each(item.payload_json, '$.attachments') AS attachment
          WHERE item.thread_id IN ${sql.in([...new Set(index.visible.flatMap((row) => (row.hydrated === undefined && !row.delegated ? [row.sourceThreadId] : [])))])}
            AND item.type = 'user_message'
            AND json_extract(attachment.value, '$.id') = ${options.attachmentId}`).map(
                      (row) => `${row.thread_id}:${row.turn_item_id}`,
                    ),
                  );
            const matchesFilters = (row: TimelineIndexRow) =>
              (!options.itemTypes?.length || options.itemTypes.includes(row.item.type)) &&
              (options.attachmentId === undefined ||
                (!row.delegated &&
                  (row.hydrated !== undefined
                    ? row.hydrated.type === "user_message" &&
                      row.hydrated.attachments.some(({ id }) => id === options.attachmentId)
                    : attachmentOwners?.has(`${row.sourceThreadId}:${row.sourceItemId}`) ===
                      true)));
            if (options.view !== "activity" && options.itemId === undefined)
              return yield* pageMessageTimeline(
                options,
                index.visible.length,
                Effect.fnUntraced(function* (from, to, backwards, count) {
                  const matches: PositionedTimelineRow[] = [];
                  for (
                    let i = backwards ? to - 1 : from;
                    i >= from && i < to;
                    i += backwards ? -1 : 1
                  ) {
                    const row = index.visible[i]!;
                    if (!matchesFilters(row)) continue;
                    const matchesView =
                      ["user_message", "assistant_message", "proposed_plan"].includes(
                        row.item.type,
                      ) ||
                      (row.item.messageTool === true &&
                        (yield* readMessageTool(row.sourceThreadId, row.sourceItemId)));
                    if (!matchesView) continue;
                    matches.push({ ...row, position: i });
                    if (matches.length === count) break;
                  }
                  return matches;
                }),
              );
            const inView = index.visible
              .map((row, position) => ({ ...row, position }))
              .filter(
                (row) =>
                  (options.itemId === undefined || row.sourceItemId === options.itemId) &&
                  matchesFilters(row),
              );
            const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
            const matching =
              options.itemId === undefined
                ? inView.filter(
                    (row) => row.position > (options.afterPosition ?? -1) && row.position < before,
                  )
                : inView;
            const page =
              options.beforePosition === undefined
                ? matching.slice(0, options.limit)
                : matching.slice(Math.max(0, matching.length - options.limit));
            const pageStart = page[0]?.position ?? (options.afterPosition ?? -1) + 1;
            return {
              page,
              totalItems: index.visible.length,
              hasMore:
                options.beforePosition === undefined
                  ? matching.length > page.length
                  : (inView.at(-1)?.position ?? -1) >= before,
              hasEarlier: (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
            };
          });
          const { page, totalItems, hasMore, hasEarlier } =
            local === null ? yield* whole : yield* readLocalTimelinePage(local, options);
          if (page.length === 0) return { items: [], totalItems, hasMore, hasEarlier };
          const sources = yield* encodeTimelineSources(
            page
              .filter((row) => row.hydrated === undefined)
              .map((row) => ({
                threadId: row.sourceThreadId,
                id: row.sourceItemId,
                delegated: row.delegated,
              })),
          );
          const payloads = yield* sql<{
            thread_id: string;
            turn_item_id: string;
            payload_json: string;
          }>`
          SELECT item.thread_id, item.turn_item_id, ${delegatedTimelinePayload} AS payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
          const byIdentity = new Map(
            payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
          );
          const items = yield* Effect.forEach(page, (row) =>
            Effect.gen(function* () {
              if (row.hydrated !== undefined)
                return {
                  position: row.position,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  visibility: row.visibility,
                  item: row.hydrated,
                };
              const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
              if (payload === undefined)
                return yield* new ProjectionStoreReadError({
                  threadId,
                  cause: "Timeline item disappeared during snapshot",
                });
              const decoded = yield* decodeTurnItemPayload(payload).pipe(
                Effect.mapError(
                  (cause) => new ProjectionStoreReadError({ threadId: row.sourceThreadId, cause }),
                ),
              );
              const item = row.delegated ? sanitizeDelegatedItem(decoded) : decoded;
              if (item === null) return null;
              return {
                position: row.position,
                sourceThreadId: row.sourceThreadId,
                sourceItemId: row.sourceItemId,
                visibility: row.visibility,
                item,
              };
            }),
          );
          return {
            items: items.filter((item) => item !== null),
            totalItems,
            hasMore,
            hasEarlier,
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getThreadSnapshotWindow: ProjectionStoreV2Shape["getThreadSnapshotWindow"] = (
    threadId,
    options,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const historyAnchor =
            options.anchorItemId === undefined
              ? undefined
              : {
                  itemId: options.anchorItemId,
                  threadId:
                    options.anchorThreadId ??
                    (yield* sql<{ readonly thread_id: string }>`
                        SELECT thread_id
                        FROM orchestration_v2_projection_turn_items
                        WHERE turn_item_id = ${options.anchorItemId}
                        LIMIT 1
                      `).map((row) => ThreadId.make(row.thread_id))[0] ??
                    threadId,
                };
          const window: ProjectionWindow = {
            rowLimit: options.rowLimit,
            userTurnLimit: options.userTurnLimit,
            deferWork: options.deferWork,
            ...(historyAnchor?.threadId === threadId ? { anchorItemId: historyAnchor.itemId } : {}),
            ...(historyAnchor === undefined ? {} : { historyAnchor }),
          };
          // Display callers request a turn window. Guest-message intake uses a strict row read.
          const display = options.userTurnLimit !== undefined;
          const projection = yield* display
            ? readDisplayProjection(threadId, window)
            : readProjection(threadId, new Set(), window);
          if (projection.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          // Pending requests outlive their turn's window; clients read their prompt from the card.
          const retainedIds = new Set(projection.turnItems.map((item) => item.id));
          const pendingCardRows = yield* sql<PayloadRow & { turn_item_id: string }>`
                SELECT item.payload_json, item.turn_item_id
                FROM orchestration_v2_projection_runtime_requests AS request
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.node_id = request.node_id
                  AND item.type IN ('approval_request', 'user_input_request')
                  AND ${displayJsonField("item.payload_json", "$.requestId")} = request.runtime_request_id
                WHERE request.thread_id = ${threadId} AND request.status = 'pending'
                  AND item.thread_id = ${threadId}
              `;
          const pendingCards = (yield* Effect.forEach(pendingCardRows, (row) => {
            const decoded = decodeTurnItemPayload(row.payload_json);
            return display
              ? isolateDisplayRow(decoded, {
                  threadId,
                  itemId: row.turn_item_id,
                  record: "pending turn item",
                })
              : decoded;
          }))
            .filter((item) => item !== null)
            .filter((item) => !retainedIds.has(item.id));
          const windowProjection =
            pendingCards.length === 0
              ? projection
              : {
                  ...projection,
                  turnItems: [...projection.turnItems, ...pendingCards].toSorted(
                    (left, right) =>
                      left.ordinal - right.ordinal || left.id.localeCompare(right.id),
                  ),
                };
          const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
              SELECT MAX(sequence) AS snapshot_sequence
              FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            `;
          return {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
            projection: {
              ...windowProjection,
              ...(display ? yield* readRunLedger(sql, threadId) : {}),
            },
          };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  return {
    timelineIndexes,
    getDelegatedForkHistory,
    getRunProviderRecords,
    getRunCardRecords,
    getThreadSnapshot,
    delegatedHistoryRevision,
    getAssistantMessageItem,
    searchThread,
    searchThreadStream,
    decodeHistoryTimestamp,
    getThreadHistoryPage,
    getTimelinePage,
    getThreadSnapshotWindow,
  };
});

export type ProjectionTimeline = Effect.Success<ReturnType<typeof makeProjectionTimeline>>;

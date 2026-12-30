import { sanitizeDelegatedItem } from "../ContextHandoffService.ts";
import { projectTurnItemForWire } from "../WireProjection.ts";
import { type OrchestrationV2TurnItem, RunId, type ThreadId, NodeId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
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
  type ProjectionStoreV2Error,
} from "./errors.ts";
import {
  type IndexedTimelineRow,
  type PayloadRow,
  type ProjectionStoreV2Shape,
  type TimelineIndexItem,
  type TimelineIndexRow,
  decodeSubagentPayload,
  decodeTurnItemPayload,
  encodeIdList,
  encodeTimelineSources,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import type { TimelineIndexReads, LocalTimeline } from "./timelineIndex.ts";

type Deps = ProjectionServices & ProjectionReads & TimelineIndexReads;

/** Older history pages, selected from a window of rows or from the whole index. */
export const makeHistoryPageReads = (ctx: Deps) => {
  const {
    CONVERSATION_INDEX_EXCLUDED_TYPES,
    controlReadError,
    displayJsonField,
    isolateDisplayRow,
    sql,
    timelinePayload,
    readSnapshotTimelineIndex,
    localTimelineRow,
    openLocalTimeline,
  } = ctx;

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

  return { decodeHistoryTimestamp, getThreadHistoryPage };
};

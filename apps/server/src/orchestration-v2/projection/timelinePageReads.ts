import { sanitizeDelegatedItem } from "../ContextHandoffService.ts";
import type { OrchestrationV2TurnItem, TurnItemId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import {
  ProjectionStoreReadError,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  type PositionedTimelineRow,
  type ProjectionStoreV2Shape,
  type ProjectionTimelinePageOptions,
  type TimelineIndexRow,
  decodeTurnItemPayload,
  encodeIdList,
  encodeTimelineSources,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import type { TimelineIndexReads, LocalTimeline } from "./timelineIndex.ts";

type Deps = ProjectionServices & ProjectionReads & TimelineIndexReads;

/** Pages of the visible timeline by position. */
export const makeTimelinePageReads = (ctx: Deps) => {
  const {
    sql,
    timelinePayload,
    messageToolCandidate,
    readMessageTool,
    readTimelineIndex,
    readSnapshotTimelineIndex,
    localTimelineRow,
    openLocalTimeline,
  } = ctx;

  const delegatedTimelinePayload = timelinePayload(
    sql`json_extract(wanted.value, '$.delegated') = 1`,
  );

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

  return { getTimelinePage };
};

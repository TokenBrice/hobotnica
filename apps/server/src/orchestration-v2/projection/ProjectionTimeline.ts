import { readDelegatedForkItems, readDelegatedForkSegments } from "../ContextHandoffService.ts";
import { makeThreadFind } from "../ThreadFind.ts";
import type { ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { ProjectionStoreReadError } from "./errors.ts";
import {
  type PayloadRow,
  type ProjectionStoreV2Shape,
  decodeTurnItemPayload,
  encodeIdList,
  inheritedRunFork,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";
import { makeTimelineIndex } from "./timelineIndex.ts";
import { makeHistoryPageReads } from "./historyPageReads.ts";
import { makeTimelinePageReads } from "./timelinePageReads.ts";
import { makeSnapshotReads } from "./snapshotReads.ts";

type ProjectionTimelineDeps = ProjectionServices & ProjectionReads;

/** Timeline indexes, history pages, timeline pages and snapshot windows. */
export const makeProjectionTimeline = Effect.fnUntraced(function* (ctx: ProjectionTimelineDeps) {
  const {
    controlReadError,
    getForkSourceRunIds,
    getThreadRecords,
    getTurnItem,
    hydrateDelegatedRows,
    sql,
  } = ctx;
  const timelineIndex = makeTimelineIndex(ctx);
  const {
    timelineIndexes,
    readTimelineIndex,
    delegatedHistoryRevision,
    readSnapshotTimelineIndex,
  } = timelineIndex;
  const timelineCtx = { ...ctx, ...timelineIndex };
  const { decodeHistoryTimestamp, getThreadHistoryPage } = makeHistoryPageReads(timelineCtx);
  const { getTimelinePage } = makeTimelinePageReads(timelineCtx);
  const { getThreadSnapshot, getThreadSnapshotWindow } = makeSnapshotReads(ctx);

  const FORK_HISTORY_CACHE_LIMIT = 8;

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

import { ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { readRunLedger } from "../RunLedger.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./errors.ts";
import {
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type PayloadRow,
  type ProjectionStoreV2Shape,
  type ProjectionWindow,
  decodeTurnItemPayload,
} from "./helpers.ts";
import type { ProjectionServices } from "./context.ts";
import type { ProjectionReads } from "./ProjectionReads.ts";

type Deps = ProjectionServices & ProjectionReads;

/** Whole and windowed thread snapshots with their event sequence. */
export const makeSnapshotReads = (ctx: Deps) => {
  const { displayJsonField, isolateDisplayRow, readProjection, sql } = ctx;

  const readDisplayProjection = Effect.fn("ProjectionStore.readDisplayProjection")(
    (threadId: ThreadId, window?: ProjectionWindow) =>
      readProjection(threadId, new Set(), window, true),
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

  return { getThreadSnapshot, getThreadSnapshotWindow };
};

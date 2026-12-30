import type { ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import { DEFERRED_WORK_ITEM_TYPES } from "../threadHistoryPaging.ts";
import { ProjectionStoreReadError, isProjectionStoreThreadNotFoundError } from "./errors.ts";
import type { ProjectionServices } from "./context.ts";

type Deps = Pick<ProjectionServices, "sql">;

export const makeReadSupport = (ctx: Deps) => {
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

  // SQLite uses orchestration_v2_projection_turn_items_conversation_idx only for this predicate.
  const CONVERSATION_INDEX_EXCLUDED_TYPES = sql.literal(
    `(${DEFERRED_WORK_ITEM_TYPES.map((type) => `'${type}'`).join(", ")})`,
  );

  // SQLite satisfies orchestration_v2_projection_runs_last_executed_idx only for this exact WHERE predicate.
  const lastExecutedRunWhere = (alias: string) =>
    sql.literal(
      `${alias}.status <> 'queued' AND ${alias}.status <> 'rolled_back' AND NOT (${alias}.status = 'cancelled' AND json_extract(${alias}.payload_json, '$.startedAt') IS NULL)`,
    );

  // Other node indexes also start with thread_id. Without this hint SQLite reads a thread's live
  // nodes through one of them and fetches every node of the thread to check its status. The
  // query must filter on the same status list as that index.
  const LIVE_NODES_INDEX = sql.literal("INDEXED BY orchestration_v2_projection_nodes_live_idx");

  // Start from the few owned provider threads; a thread can have a large settled node history.
  const nodesOwningProviderThreads = (threadId: ThreadId) => sql`
      SELECT owner.node_id
      FROM orchestration_v2_projection_provider_threads AS owned
        INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
      CROSS JOIN orchestration_v2_projection_nodes AS owner
        ON owner.node_id = owned.owner_node_id
      WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
    `;

  const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
    isProjectionStoreThreadNotFoundError(cause)
      ? cause
      : new ProjectionStoreReadError({ threadId, cause });

  return {
    displayJsonField,
    isolateDisplayRow,
    CONVERSATION_INDEX_EXCLUDED_TYPES,
    LIVE_NODES_INDEX,
    lastExecutedRunWhere,
    nodesOwningProviderThreads,
    controlReadError,
  };
};

export type ReadSupport = ReturnType<typeof makeReadSupport>;

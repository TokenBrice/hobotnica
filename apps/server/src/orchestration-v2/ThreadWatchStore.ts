import { RunId, ThreadId } from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";

export class ThreadWatchStoreError extends Schema.TaggedError<ThreadWatchStoreError>()(
  "ThreadWatchStoreError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread watch store operation '${this.operation}' failed.`;
  }
}

const ThreadWatchState = Schema.Literals(["active", "settled_delivered", "cancelled"]);
export type ThreadWatchState = typeof ThreadWatchState.Type;

const ThreadWatchDbRow = Schema.Struct({
  watchId: Schema.String,
  watcherThreadId: ThreadId,
  targetThreadId: ThreadId,
  targetRunId: RunId,
  wakeGroup: Schema.NullOr(Schema.String),
  notifyOnBlocked: Schema.BooleanFromBit,
  notifiedBlockerIds: Schema.fromJsonString(Schema.Array(Schema.String)),
  state: ThreadWatchState,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ThreadWatchRow = typeof ThreadWatchDbRow.Type;

export interface CreateThreadWatchInput extends Pick<
  ThreadWatchRow,
  "watchId" | "watcherThreadId" | "targetThreadId" | "targetRunId" | "createdAt"
> {
  readonly wakeGroup?: string | null;
  /** Defaults to true. */
  readonly notifyOnBlocked?: boolean;
}

export class ThreadWatchStore extends Context.Service<
  ThreadWatchStore,
  {
    readonly subscribeChanges: Effect.Effect<PubSub.Subscription<ThreadId>, never, Scope.Scope>;
    readonly listWatcherThreadIds: (
      afterSequence: number,
    ) => Effect.Effect<ReadonlyArray<ThreadId>, ThreadWatchStoreError>;
    /** Returns the stored row unchanged when `watchId` already exists, whatever its state. */
    readonly create: (
      input: CreateThreadWatchInput,
    ) => Effect.Effect<ThreadWatchRow, ThreadWatchStoreError>;
    readonly getById: (
      watchId: string,
    ) => Effect.Effect<Option.Option<ThreadWatchRow>, ThreadWatchStoreError>;
    readonly listActive: () => Effect.Effect<ReadonlyArray<ThreadWatchRow>, ThreadWatchStoreError>;
    readonly listActiveByTarget: (
      targetThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadWatchRow>, ThreadWatchStoreError>;
    readonly listActiveByWatcher: (
      watcherThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadWatchRow>, ThreadWatchStoreError>;
    /** In any state. */
    readonly listByWatcher: (
      watcherThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadWatchRow>, ThreadWatchStoreError>;
    /** Leaves out watchers with no active watch. */
    readonly countActiveByWatchers: (
      watcherThreadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyMap<ThreadId, number>, ThreadWatchStoreError>;
    /** Includes settled and cancelled members. */
    readonly listByWatcherGroup: (
      watcherThreadId: ThreadId,
      wakeGroup: string,
    ) => Effect.Effect<ReadonlyArray<ThreadWatchRow>, ThreadWatchStoreError>;
    /** Watchers told of the blocker by a watch in any state. */
    readonly listWatchersNotifiedOf: (
      blockerId: string,
    ) => Effect.Effect<ReadonlyArray<ThreadId>, ThreadWatchStoreError>;
    /** True only for the call that first records the blocker on an active watch. */
    readonly recordNotifiedBlocker: (
      watchId: string,
      blockerId: string,
      updatedAt: string,
    ) => Effect.Effect<boolean, ThreadWatchStoreError>;
    /** True only for the call that moved the watch out of `active`. */
    readonly markSettledDelivered: (
      watchId: string,
      updatedAt: string,
    ) => Effect.Effect<boolean, ThreadWatchStoreError>;
    /**
     * Settles the watches one wake reported, all or none: that wake's id names every one of them,
     * so a crash that left only some active would send another. Returns how many left `active`.
     */
    readonly markManyDelivered: (
      watchIds: ReadonlyArray<string>,
      deliveredAt: string,
    ) => Effect.Effect<number, ThreadWatchStoreError>;
    /** Returns how many of the given watches moved out of `active`. */
    readonly markGroupSettledDelivered: (
      watcherThreadId: ThreadId,
      wakeGroup: string,
      watchIds: ReadonlyArray<string>,
      updatedAt: string,
    ) => Effect.Effect<number, ThreadWatchStoreError>;
    readonly cancelByWatcher: (
      watcherThreadId: ThreadId,
      updatedAt: string,
    ) => Effect.Effect<number, ThreadWatchStoreError>;
    readonly cancelByTarget: (
      targetThreadId: ThreadId,
      updatedAt: string,
    ) => Effect.Effect<number, ThreadWatchStoreError>;
    readonly cancel: (
      watchId: string,
      updatedAt: string,
    ) => Effect.Effect<boolean, ThreadWatchStoreError>;
  }
>()("hobotnica/orchestration-v2/ThreadWatchStore") {}

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(ThreadWatchDbRow));

const mapError =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new ThreadWatchStoreError({ operation, cause })));

export const layer = Layer.effect(
  ThreadWatchStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const changes = yield* PubSub.unbounded<ThreadId>();

    const select = (where: Statement.Fragment) =>
      sql`
        SELECT
          watch_id AS "watchId",
          watcher_thread_id AS "watcherThreadId",
          target_thread_id AS "targetThreadId",
          target_run_id AS "targetRunId",
          wake_group AS "wakeGroup",
          notify_on_blocked AS "notifyOnBlocked",
          notified_blocker_ids_json AS "notifiedBlockerIds",
          state,
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM orchestration_v2_thread_watches
        WHERE ${where}
        ORDER BY created_at, watch_id
      `.pipe(Effect.flatMap(decodeRows));

    // Every transition leaves `active` in one statement, so racing callers cannot both win.
    const leaveActive = (
      state: Exclude<ThreadWatchState, "active">,
      where: Statement.Fragment,
      updatedAt: string,
    ) =>
      sql<{ readonly watcher_thread_id: string }>`
        UPDATE orchestration_v2_thread_watches
        SET state = ${state}, updated_at = ${updatedAt}
        WHERE state = 'active' AND ${where}
        RETURNING watch_id, watcher_thread_id
      `.pipe(
        Effect.tap((rows) =>
          PubSub.publishAll(
            changes,
            new Set(rows.map((row) => ThreadId.make(row.watcher_thread_id))),
          ),
        ),
        Effect.map((rows) => rows.length),
      );

    return ThreadWatchStore.of({
      subscribeChanges: PubSub.subscribe(changes),
      // A later event on the watcher itself refreshes its shell. Other threads can advance
      // the cursor without clearing a disconnected client's last watch. Refresh on ties or pruning.
      listWatcherThreadIds: Effect.fn("ThreadWatchStore.listWatcherThreadIds")(function* (
        afterSequence,
      ) {
        const rows = yield* sql<{ readonly watcher_thread_id: string }>`
          SELECT watcher_thread_id FROM orchestration_v2_thread_watches
          GROUP BY watcher_thread_id
          HAVING MAX(state = 'active') OR MAX(updated_at) >= COALESCE((
            SELECT occurred_at FROM orchestration_events
            WHERE application_event_version = 2 AND aggregate_kind = 'thread'
              AND stream_id = watcher_thread_id AND sequence <= ${afterSequence}
            ORDER BY sequence DESC LIMIT 1
          ), '')
        `.pipe(NodeSqliteClient.readOnly);
        return rows.map((row) => ThreadId.make(row.watcher_thread_id));
      }, mapError("listWatcherThreadIds")),
      create: Effect.fn("ThreadWatchStore.create")(
        function* (input) {
          const inserted = yield* sql`
            INSERT OR IGNORE INTO orchestration_v2_thread_watches (
              watch_id, watcher_thread_id, target_thread_id, target_run_id, wake_group,
              notify_on_blocked, state, created_at, updated_at
            ) VALUES (
              ${input.watchId}, ${input.watcherThreadId}, ${input.targetThreadId},
              ${input.targetRunId}, ${input.wakeGroup ?? null},
              ${input.notifyOnBlocked === false ? 0 : 1}, 'active',
              ${input.createdAt}, ${input.createdAt}
            )
            RETURNING watcher_thread_id
          `;
          const [row] = yield* select(sql`watch_id = ${input.watchId}`);
          if (row === undefined) return yield* Effect.fail("Thread watch insert stored no row.");
          return { row, inserted: inserted.length > 0 };
        },
        sql.withTransaction,
        Effect.tap(({ row, inserted }) =>
          inserted ? PubSub.publish(changes, row.watcherThreadId) : Effect.void,
        ),
        Effect.map(({ row }) => row),
        mapError("create"),
      ),
      getById: Effect.fn("ThreadWatchStore.getById")(function* (watchId) {
        const rows = yield* select(sql`watch_id = ${watchId}`).pipe(NodeSqliteClient.readOnly);
        return Option.fromUndefinedOr(rows[0]);
      }, mapError("getById")),
      listActive: Effect.fn("ThreadWatchStore.listActive")(function* () {
        return yield* select(sql`state = 'active'`).pipe(NodeSqliteClient.readOnly);
      }, mapError("listActive")),
      listActiveByTarget: Effect.fn("ThreadWatchStore.listActiveByTarget")(function* (
        targetThreadId,
      ) {
        return yield* select(sql`target_thread_id = ${targetThreadId} AND state = 'active'`).pipe(
          NodeSqliteClient.readOnly,
        );
      }, mapError("listActiveByTarget")),
      listActiveByWatcher: Effect.fn("ThreadWatchStore.listActiveByWatcher")(function* (
        watcherThreadId,
      ) {
        return yield* select(sql`watcher_thread_id = ${watcherThreadId} AND state = 'active'`).pipe(
          NodeSqliteClient.readOnly,
        );
      }, mapError("listActiveByWatcher")),
      listByWatcher: Effect.fn("ThreadWatchStore.listByWatcher")(function* (watcherThreadId) {
        return yield* select(sql`watcher_thread_id = ${watcherThreadId}`).pipe(
          NodeSqliteClient.readOnly,
        );
      }, mapError("listByWatcher")),
      countActiveByWatchers: Effect.fn("ThreadWatchStore.countActiveByWatchers")(function* (
        watcherThreadIds,
      ) {
        if (watcherThreadIds.length === 0) return new Map();
        const rows = yield* sql<{ readonly watcher_thread_id: string; readonly active: number }>`
          SELECT watcher_thread_id, COUNT(*) AS active FROM orchestration_v2_thread_watches
          WHERE state = 'active' AND ${sql.in("watcher_thread_id", watcherThreadIds)}
          GROUP BY watcher_thread_id
        `.pipe(NodeSqliteClient.readOnly);
        return new Map(rows.map((row) => [ThreadId.make(row.watcher_thread_id), row.active]));
      }, mapError("countActiveByWatchers")),
      listByWatcherGroup: Effect.fn("ThreadWatchStore.listByWatcherGroup")(function* (
        watcherThreadId,
        wakeGroup,
      ) {
        return yield* select(
          sql`watcher_thread_id = ${watcherThreadId} AND wake_group = ${wakeGroup}`,
        ).pipe(NodeSqliteClient.readOnly);
      }, mapError("listByWatcherGroup")),
      listWatchersNotifiedOf: Effect.fn("ThreadWatchStore.listWatchersNotifiedOf")(function* (
        blockerId,
      ) {
        const rows = yield* select(
          sql`notified_blocker_ids_json <> '[]' AND EXISTS (
            SELECT 1 FROM json_each(notified_blocker_ids_json) WHERE value = ${blockerId}
          )`,
        ).pipe(NodeSqliteClient.readOnly);
        return [...new Set(rows.map((row) => row.watcherThreadId))];
      }, mapError("listWatchersNotifiedOf")),
      recordNotifiedBlocker: Effect.fn("ThreadWatchStore.recordNotifiedBlocker")(function* (
        watchId,
        blockerId,
        updatedAt,
      ) {
        const rows = yield* sql`
          UPDATE orchestration_v2_thread_watches
          SET notified_blocker_ids_json = json_insert(notified_blocker_ids_json, '$[#]', ${blockerId}),
            updated_at = ${updatedAt}
          WHERE watch_id = ${watchId} AND state = 'active' AND NOT EXISTS (
            SELECT 1 FROM json_each(notified_blocker_ids_json) WHERE value = ${blockerId}
          )
          RETURNING watch_id
        `;
        return rows.length > 0;
      }, mapError("recordNotifiedBlocker")),
      markSettledDelivered: Effect.fn("ThreadWatchStore.markSettledDelivered")(function* (
        watchId,
        updatedAt,
      ) {
        return (yield* leaveActive("settled_delivered", sql`watch_id = ${watchId}`, updatedAt)) > 0;
      }, mapError("markSettledDelivered")),
      markManyDelivered: Effect.fn("ThreadWatchStore.markManyDelivered")(function* (
        watchIds,
        deliveredAt,
      ) {
        return yield* leaveActive(
          "settled_delivered",
          sql`${sql.in("watch_id", watchIds)}`,
          deliveredAt,
        );
      }, mapError("markManyDelivered")),
      markGroupSettledDelivered: Effect.fn("ThreadWatchStore.markGroupSettledDelivered")(function* (
        watcherThreadId,
        wakeGroup,
        watchIds,
        updatedAt,
      ) {
        return yield* leaveActive(
          "settled_delivered",
          sql`watcher_thread_id = ${watcherThreadId} AND wake_group = ${wakeGroup}
            AND ${sql.in("watch_id", watchIds)}`,
          updatedAt,
        );
      }, mapError("markGroupSettledDelivered")),
      cancelByWatcher: Effect.fn("ThreadWatchStore.cancelByWatcher")(function* (
        watcherThreadId,
        updatedAt,
      ) {
        return yield* leaveActive(
          "cancelled",
          sql`watcher_thread_id = ${watcherThreadId}`,
          updatedAt,
        );
      }, mapError("cancelByWatcher")),
      cancelByTarget: Effect.fn("ThreadWatchStore.cancelByTarget")(function* (
        targetThreadId,
        updatedAt,
      ) {
        return yield* leaveActive(
          "cancelled",
          sql`target_thread_id = ${targetThreadId}`,
          updatedAt,
        );
      }, mapError("cancelByTarget")),
      cancel: Effect.fn("ThreadWatchStore.cancel")(function* (watchId, updatedAt) {
        return (yield* leaveActive("cancelled", sql`watch_id = ${watchId}`, updatedAt)) > 0;
      }, mapError("cancel")),
    });
  }),
);

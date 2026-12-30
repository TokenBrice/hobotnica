import { ThreadId } from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

export interface ProjectionReplayVerification {
  readonly valid: boolean;
  readonly schemaVersion: number;
  readonly expectedSequence: number;
  readonly projectionSequence: number;
  readonly unreadableThreadIds: ReadonlyArray<ThreadId>;
  readonly missingThreadIds: ReadonlyArray<ThreadId>;
  readonly unexpectedThreadIds: ReadonlyArray<ThreadId>;
  /** Replayed tables whose stored rows differ from a fresh replay of the event log. */
  readonly driftedTables: ReadonlyArray<string>;
}

export class ProjectionReplayError extends Schema.TaggedError<ProjectionReplayError>()(
  "ProjectionReplayError",
  { cause: Schema.Defect() },
) {}

/** Every table `ProjectionStore.apply` writes, plus the positions a replay restores. */
const REPLAYED_TABLES = [
  "orchestration_v2_projection_context_transfers",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_checkpoint_scopes",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_plans",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_provider_turns",
  "orchestration_v2_projection_provider_threads",
  "orchestration_v2_projection_provider_session_bindings",
  "orchestration_v2_projection_provider_sessions",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_wake_groups",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_run_attempts",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_threads",
  "orchestration_v2_turn_item_positions",
] as const;

/** Projection tables a replay must leave alone. A new table belongs here or in the list above. */
const NOT_REPLAYED_TABLES: ReadonlySet<string> = new Set([
  // Rewritten below with the replayed sequence.
  "orchestration_v2_projection_metadata",
  // Maintained by triggers on the turn item table.
  "orchestration_v2_projection_thread_item_counts",
  "orchestration_v2_projection_turn_item_counts",
  // Written by WaveCoordinator and TaskTimeouts, not by `ProjectionStore.apply`.
  "orchestration_v2_projection_waves",
  "orchestration_v2_projection_wave_members",
  "orchestration_v2_projection_task_timeouts",
  "orchestration_v2_projection_task_timeout_blockers",
]);

class UnclassifiedProjectionTables extends Schema.TaggedError<UnclassifiedProjectionTables>()(
  "UnclassifiedProjectionTables",
  { tables: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `ProjectionReplay does not know whether to replay ${this.tables.join(", ")}.`;
  }
}

/** Carries the comparison out of the transaction it rolls back. */
class ReplayRolledBack extends Schema.TaggedError<ReplayRolledBack>()("ReplayRolledBack", {
  driftedTables: Schema.Array(Schema.String),
}) {}

/**
 * Test oracle: projections must equal a replay of an unpruned event log. Production prunes
 * events the projections cover, so it never replays (see ProjectionMaintenance).
 */
export class ProjectionReplay extends Context.Service<
  ProjectionReplay,
  {
    readonly verify: Effect.Effect<ProjectionReplayVerification, ProjectionReplayError>;
    readonly rebuild: Effect.Effect<ProjectionReplayVerification, ProjectionReplayError>;
  }
>()("hobotnica/orchestration-v2/testkit/ProjectionReplay") {}

/** Decoding a stored event fills absent fields with `null` or `[]`, so those three compare equal. */
const omitDecodingDefaults = (_key: string, value: unknown) =>
  value === null || (Array.isArray(value) && value.length === 0) ? undefined : value;

const comparableRow = (row: Readonly<Record<string, unknown>>) =>
  JSON.stringify(
    Object.entries(row).map(([column, value]) => [
      column,
      column.endsWith("_json") && typeof value === "string"
        ? JSON.stringify(JSON.parse(value), omitDecodingDefaults)
        : value,
    ]),
  );

type ProjectionMetadataRow = {
  readonly schema_version: number;
  readonly last_sequence: number;
};

export const layer: Layer.Layer<
  ProjectionReplay,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = Layer.effect(
  ProjectionReplay,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;

    const replayEvents = Effect.gen(function* () {
      const projectionTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'orchestration\\_v2\\_projection\\_%' ESCAPE '\\'
        ORDER BY name ASC
      `;
      const replayed: ReadonlySet<string> = new Set(REPLAYED_TABLES);
      const unclassified = projectionTables
        .map(({ name }) => name)
        .filter((name) => !replayed.has(name) && !NOT_REPLAYED_TABLES.has(name));
      if (unclassified.length > 0) {
        return yield* new UnclassifiedProjectionTables({ tables: unclassified });
      }
      const throughSequence = yield* eventStore.latestSequence();
      for (const table of REPLAYED_TABLES) yield* sql`DELETE FROM ${sql(table)}`;

      const pageSize = 500;
      let lastSequence = 0;
      while (true) {
        const page = yield* eventStore
          .read({ afterSequence: lastSequence, throughSequence, limit: pageSize })
          .pipe(Stream.runCollect);
        for (const stored of page) {
          yield* projectionStore.apply(stored.event);
          if (stored.event.type === "turn-item.updated") {
            yield* sql`
            INSERT INTO orchestration_v2_turn_item_positions (
              thread_id,
              turn_item_id,
              ordinal
            )
            VALUES (
              ${stored.event.threadId},
              ${stored.event.payload.id},
              ${stored.event.payload.ordinal}
            )
            ON CONFLICT(thread_id, turn_item_id) DO UPDATE SET
              ordinal = excluded.ordinal
            `;
          }
          lastSequence = stored.sequence;
        }
        if (page.length < pageSize) break;
        yield* Effect.yieldNow;
      }
      return lastSequence;
    });

    const readReplayedRows = Effect.forEach(REPLAYED_TABLES, (table) =>
      sql<Record<string, unknown>>`SELECT * FROM ${sql(table)}`.pipe(
        Effect.map((rows) => rows.map(comparableRow).toSorted()),
      ),
    );

    // Replays into the live tables, compares, then rolls the replay back.
    const findDriftedTables = Effect.gen(function* () {
      const stored = yield* readReplayedRows;
      yield* replayEvents;
      const replayed = yield* readReplayedRows;
      return yield* new ReplayRolledBack({
        driftedTables: REPLAYED_TABLES.filter(
          (_, index) => stored[index]!.join("\n") !== replayed[index]!.join("\n"),
        ),
      });
    }).pipe(
      sql.withTransaction,
      Effect.catchTags({
        ReplayRolledBack: ({ driftedTables }) => Effect.succeed(driftedTables),
      }),
    );

    const verify = Effect.gen(function* () {
      const expectedThreadRows = yield* sql<{ readonly thread_id: string }>`
        SELECT DISTINCT stream_id AS thread_id
        FROM orchestration_events INDEXED BY orchestration_events_v2_created_threads_idx
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND event_type = 'thread.created'
        ORDER BY stream_id ASC
      `;
      const projectionRows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        ORDER BY thread_id ASC
      `;
      const actualIds = projectionRows.map((row) => ThreadId.make(row.thread_id));
      const expectedIds = expectedThreadRows.map((row) => ThreadId.make(row.thread_id));
      const actualSet = new Set(actualIds);
      const expectedSet = new Set(expectedIds);
      const missingThreadIds = expectedIds.filter((threadId) => !actualSet.has(threadId));
      const unexpectedThreadIds = actualIds.filter((threadId) => !expectedSet.has(threadId));
      const unreadableThreadIds = yield* projectionStore.getUnreadableThreadIds();
      const driftedTables = yield* findDriftedTables;
      const metadata = yield* sql<ProjectionMetadataRow>`
        SELECT schema_version, last_sequence
        FROM orchestration_v2_projection_metadata
        WHERE projection_name = 'thread-projections'
        LIMIT 1
      `;
      const expectedSequence = yield* eventStore.latestSequence();
      const schemaVersion = metadata[0]?.schema_version ?? 0;
      const projectionSequence = metadata[0]?.last_sequence ?? 0;
      return {
        valid:
          schemaVersion === ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION &&
          projectionSequence === expectedSequence &&
          missingThreadIds.length === 0 &&
          unexpectedThreadIds.length === 0 &&
          unreadableThreadIds.length === 0 &&
          driftedTables.length === 0,
        schemaVersion,
        expectedSequence,
        projectionSequence,
        unreadableThreadIds,
        missingThreadIds,
        unexpectedThreadIds,
        driftedTables,
      } satisfies ProjectionReplayVerification;
    }).pipe(sql.withTransaction);

    const rebuild = Effect.gen(function* () {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const lastSequence = yield* replayEvents;
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO orchestration_v2_projection_metadata (
              projection_name,
              schema_version,
              last_sequence,
              updated_at
            )
            VALUES (
              'thread-projections',
              ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
              ${lastSequence},
              ${now}
            )
            ON CONFLICT(projection_name) DO UPDATE SET
              schema_version = excluded.schema_version,
              last_sequence = excluded.last_sequence,
              updated_at = excluded.updated_at
          `;
        }),
      );
      return yield* verify;
    });

    const mapError = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionReplayError({ cause })));
    return ProjectionReplay.of({ verify: mapError(verify), rebuild: mapError(rebuild) });
  }),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { EnvironmentId, MessageId, TurnItemId } from "@hobotnica/contracts";
import { runExtendedSearchBackfill } from "../orchestration-v2/extendedSearchIndex.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { runMigrations } from "./Migrations.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as Sqlite from "./Sqlite.ts";

it.layer(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "DatabaseMaintenance",
  (it) => {
    it.effect("reports an unreadable database as an inspection failure", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-inspect-" }),
          "statev2.sqlite",
        );
        yield* fs.writeFileString(dbPath, "not a database");
        const failure = yield* Effect.flip(maintenance.inspect(dbPath));
        assert.equal(failure._tag, "DatabaseInspectError");
      }),
    );

    it.effect("runs a repair requested from Settings once and keeps its failure for Settings", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-requested-reclaim-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        const files = DatabaseMaintenance.reclaimFiles(path, dbPath);
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const autoVacuum = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`,
        ).pipe(
          Effect.map((rows) => rows[0]?.auto_vacuum),
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        // Every server exit runs this; without a request it must leave the database alone.
        yield* DatabaseMaintenance.runRequestedReclaim(dbPath);
        assert.equal(yield* autoVacuum, 0);

        yield* fs.writeFileString(files.request, "");
        yield* fs.writeFileString(files.failure, "an earlier failure");
        yield* DatabaseMaintenance.runRequestedReclaim(dbPath);
        assert.isFalse(yield* fs.exists(files.request));
        assert.isFalse(yield* fs.exists(files.failure));
        assert.equal(yield* autoVacuum, 2);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

        const brokenPath = path.join(baseDir, "broken", "statev2.sqlite");
        const broken = DatabaseMaintenance.reclaimFiles(path, brokenPath);
        yield* fs.makeDirectory(path.dirname(brokenPath));
        yield* fs.writeFileString(brokenPath, "not a database");
        yield* fs.writeFileString(broken.request, "");
        yield* DatabaseMaintenance.runRequestedReclaim(brokenPath);
        assert.isFalse(
          yield* fs.exists(broken.request),
          "a failed repair must not rerun on every exit",
        );
        assert.equal(
          yield* fs.readFileString(broken.failure),
          new DatabaseMaintenance.DatabaseCompactError({ path: brokenPath, cause: null }).message,
        );
      }),
    );

    it.effect("compacts a pre-011 database without creating extended search tables", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const db = path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite");
        const storage = NodeSqliteClient.layer({ filename: db });
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 10 });
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES ('child', 'project', 'Child', 'codex', 'full-access', 'default', '1960-01-01', '1960-01-01',
              '{"settledAt":"1960-01-01T00:00:00Z","lineage":{"parentThreadId":"parent","relationshipToParent":"subagent"}}')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items
              (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
            VALUES ('item', 'child', 1, 'command_execution', 'completed', '1960-01-01',
              json_object('type', 'command_execution', 'output', ${"x".repeat(16384)}))
          `;
        }).pipe(Effect.provide(storage));
        yield* maintenance.compact(db);
        const tables = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
          SELECT name FROM sqlite_schema WHERE name = 'orchestration_v2_extended_search_backfill'
        `,
        ).pipe(Effect.provide(storage));
        assert.deepEqual(tables, []);
        const output = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
          SELECT octet_length(payload_json ->> '$.output') AS bytes
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item'
        `,
        ).pipe(Effect.provide(storage));
        assert.deepEqual(output, [{ bytes: 8192 }]);
      }),
    );

    it.effect(
      "suppresses stale search rowids after interrupted compaction and repairs them at startup",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
          const db = path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite");
          const storage = NodeSqliteClient.layer({ filename: db });
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* runMigrations();
            yield* sql`
            INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('project', 'Project', '/work/project', '[]', '2026-09-01', '2026-09-01')
          `;
            yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, created_at, updated_at, payload_json)
            VALUES ('thread', 'project', 'Thread',
              '2026-09-01', '2026-09-01',
              '{"id":"thread","projectId":"project","title":"Thread","createdBy":"user",
                "creationSource":"web","providerInstanceId":"codex","modelSelection":{"instanceId":"codex","model":"gpt-5"},
                "runtimeMode":"full-access","interactionMode":"default","branch":null,
                "worktreePath":null,"activeProviderThreadId":null,
                "lineage":{"parentThreadId":null,"relationshipToParent":null,"rootThreadId":"thread"},
                "forkedFrom":null,"createdAt":"2026-09-01T00:00:00.000Z",
                "updatedAt":"2026-09-01T00:00:00.000Z","archivedAt":null,"deletedAt":null}')
          `;
            yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items
              (rowid, turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, extended_search_text)
            VALUES (50, 'item', 'thread', 1, 'file_change', 'completed', '2026-09-01',
              '{"type":"file_change","status":"completed","fileName":"artifact.ts"}', 'artifact.ts')
          `;
            yield* sql`
              INSERT INTO orchestration_v2_projection_messages
                (rowid, message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
              VALUES (60, 'ordinary-message', 'thread', 'user', 0,
                '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{"text":"ordinary message"}')
            `;
            yield* sql`UPDATE orchestration_v2_projection_messages SET rowid = 1 WHERE rowid = 60`;
            // Model rowid renumbering even when SQLite preserves this table's rowids during VACUUM.
            yield* sql`UPDATE orchestration_v2_projection_turn_items SET rowid = 1 WHERE rowid = 50`;
          }).pipe(Effect.provide(storage));

          const interrupted = yield* maintenance
            .compact(db, (step) => (step === "rebuild-search" ? Effect.interrupt : Effect.void))
            .pipe(Effect.forkChild, Effect.flatMap(Fiber.await));
          assert.isTrue(Exit.isFailure(interrupted));

          const verify = (repair: boolean) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const search = yield* ThreadSearch.ThreadSearch;
              const query = (term: string, scope: "activity" | "all" = "activity") =>
                search.searchExtended({
                  query: term,
                  scope,
                  callerThreadId: null,
                  environmentId: EnvironmentId.make("local"),
                });
              const rowids = sql`
            SELECT rowid FROM orchestration_v2_turn_item_search WHERE orchestration_v2_turn_item_search MATCH 'artifact'
          `;
              if (repair) {
                assert.deepEqual(yield* rowids, [{ rowid: 50 }]);
                assert.deepEqual(yield* query("artifact"), {
                  matches: [],
                  backfillIncomplete: true,
                });
                assert.deepEqual(yield* query("ar"), { matches: [], backfillIncomplete: true });
                const fallback = yield* query("ordinary", "all");
                assert.isTrue(fallback.backfillIncomplete);
                assert.deepEqual(
                  fallback.matches.map((hit) => hit.source === "user" && hit.messageId),
                  [MessageId.make("ordinary-message")],
                );
                yield* runExtendedSearchBackfill();
              }
              assert.deepEqual(yield* rowids, [{ rowid: 1 }]);
              const ordinary = yield* query("ordinary", "all");
              assert.isUndefined(ordinary.backfillIncomplete);
              assert.deepEqual(
                ordinary.matches.map((hit) => hit.source === "user" && hit.messageId),
                [MessageId.make("ordinary-message")],
              );
              const result = yield* query("artifact");
              assert.isUndefined(result.backfillIncomplete);
              assert.deepEqual(
                result.matches.map((hit) => hit.source === "activity" && hit.turnItemId),
                [TurnItemId.make("item")],
              );
              assert.deepEqual(
                yield* sql`
            SELECT cursor_rowid, high_water_rowid, needs_reset FROM orchestration_v2_extended_search_backfill
            WHERE source = 'turn_items'
          `,
                [{ cursor_rowid: 1, high_water_rowid: 1, needs_reset: 0 }],
              );
            }).pipe(Effect.provide(ThreadSearch.layer.pipe(Layer.provideMerge(storage))));

          yield* verify(true);
          yield* maintenance.compact(db);
          yield* verify(false);
        }),
    );

    it.effect("compacts an existing database offline only once its server has stopped", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
        // Opening the database migrates it.
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          yield* sql`CREATE TABLE retained_data (value TEXT)`;
          yield* sql`INSERT INTO retained_data VALUES ('keep')`;
          yield* sql`CREATE TABLE discarded_data (value BLOB)`;
          yield* sql`INSERT INTO discarded_data VALUES (zeroblob(4194304))`;
          yield* sql`DROP TABLE discarded_data`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            )
            VALUES (
              'message-1', 'thread-1', NULL, NULL, 'user', 0,
              '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '{"text":"needle"}'
            )
          `;
          // An index that drifted from its rows, as a renumbering VACUUM would leave it.
          yield* sql`
            INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
            VALUES ('delete-all')
          `;
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const sizeBefore = (yield* fs.stat(dbPath)).size;
        const refused = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT value FROM retained_data`;
          return yield* maintenance.compact(dbPath).pipe(Effect.flip);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        assert.equal(refused._tag, "DatabaseInUseError");
        assert.equal((yield* fs.stat(dbPath)).size, sizeBefore);

        const clock = yield* Clock.Clock;
        const pauses: number[] = [];
        let activeNanos = 0n;
        const steps: string[] = [];
        const result = yield* maintenance
          .compact(dbPath, (step) => Effect.sync(() => steps.push(step)))
          .pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              // Exceed the background budget whenever the compactor checks elapsed time.
              monotonicTimeNanos: Effect.sync(() => (activeNanos += 30_000_000n)),
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }),
          );
        assert.deepEqual(pauses, [], "offline doctor must not throttle compaction");
        assert.deepEqual(steps, ["prune-events", "vacuum", "rebuild-search", "checkpoint"]);
        assert.equal(result.deletedReceiptCount, 0);
        assert.isBelow(result.afterBytes, result.beforeBytes - 3 * 1024 * 1024);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
          assert.deepEqual(yield* sql`SELECT value FROM retained_data`, [{ value: "keep" }]);
          assert.deepEqual(
            yield* sql`
              SELECT messages.message_id AS "messageId"
              FROM orchestration_v2_message_search AS search
              INNER JOIN orchestration_v2_projection_messages AS messages
                ON messages.rowid = search.rowid
              WHERE orchestration_v2_message_search MATCH '"needle"'
            `,
            [{ messageId: "message-1" }],
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
      }),
    );

    it.effect("detects an uncheckpointed WAL during dry-run inspect through a symlink", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-inspect-symlink-wal-" });
        const targetDir = path.join(dir, "real");
        yield* fs.makeDirectory(targetDir, { recursive: true });
        const realDb = path.join(targetDir, "statev2.sqlite");
        const linkDb = path.join(dir, "linked.sqlite");

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`CREATE TABLE probe (value TEXT)`;
          yield* sql`INSERT INTO probe VALUES ('uncheckpointed')`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: realDb })));

        // Write a non-empty WAL sidecar beside the real target so dry-run inspect must follow the symlink.
        yield* fs.writeFileString(`${realDb}-wal`, "wal-bytes");
        yield* fs.symlink(realDb, linkDb);

        const inspection = yield* maintenance.inspect(linkDb, { dryRun: true });
        assert.isTrue(inspection.hasUninspectedWal);
      }),
    );

    it.effect("reports deletedReceiptCount during compact when old receipts are pruned", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const dbPath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-receipts-" }),
          "statev2.sqlite",
        );
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO orchestration_command_receipts (
              command_id, aggregate_kind, aggregate_id, command_type,
              accepted_at, result_sequence, status, error
            ) VALUES
              ('cmd-old-1', 'thread', 'thread-1', 'thread.turn.start', '1969-12-01T00:00:00.000Z', 1, 'accepted', NULL),
              ('cmd-old-2', 'project', 'project-1', 'project.update', '1969-12-02T00:00:00.000Z', 2, 'rejected', 'old error'),
              ('cmd-fresh', 'thread', 'thread-1', 'thread.turn.start', '2099-01-01T00:00:00.000Z', 3, 'accepted', NULL)
          `;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const result = yield* maintenance.compact(dbPath);
        assert.equal(result.deletedReceiptCount, 2);
        const remaining = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{
              readonly command_id: string;
            }>`SELECT command_id FROM orchestration_command_receipts`,
        ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        assert.deepEqual(remaining, [{ command_id: "cmd-fresh" }]);
      }),
    );
  },
);

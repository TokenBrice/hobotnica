import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeWorkerThreads from "node:worker_threads";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { inject, vi } from "vite-plus/test";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import * as SqliteTestkit from "./Sqlite.testkit.ts";
import * as SqliteTemplateGlobalSetup from "../testUtils/globalSetupSqliteTemplate.ts";

const workerData = vi.hoisted((): Array<unknown> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerData.push(args[1]?.workerData);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

// Linux names an open, already-deleted file "<path> (deleted)" in /proc/self/fd.
// SQLite names its temp files "etilqs_*" and, without TMPDIR, puts them in
// /var/tmp while os.tmpdir() is /tmp, so match the name, not the directory.
const openDeletedTempFiles = () =>
  NodeFS.readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      return target.includes("/etilqs_") && target.endsWith(" (deleted)") ? [target] : [];
    } catch {
      return [];
    }
  });

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "keeps a write transaction's statement journal off the temp directory",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-temp-"));
    const persistence = SqlitePersistence.layerFromPath(
      NodePath.join(tempDir, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE journal_probe(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`;
      for (let id = 0; id < 64; id++) {
        yield* sql`INSERT INTO journal_probe VALUES (${id}, ${"x".repeat(4096)})`;
      }
      const before = new Set(openDeletedTempFiles());
      const opened = yield* sql.withTransaction(
        Effect.gen(function* () {
          // A multi-row update can fail halfway, so SQLite journals every page
          // it changes, here well past the 64 KiB it holds in memory by default.
          yield* sql`UPDATE journal_probe SET payload = payload || 'y'`;
          return openDeletedTempFiles().filter((target) => !before.has(target));
        }),
      );
      assert.deepEqual(opened, []);
    }).pipe(
      Effect.provide(persistence),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);

it.effect("drops planner statistics a database already has", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-stats-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  const persistence = () =>
    SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE walk_probe(node_id TEXT PRIMARY KEY, parent_node_id TEXT)`;
      yield* sql`INSERT INTO walk_probe VALUES ('node-1', NULL), ('node-2', 'node-1')`;
      yield* sql`ANALYZE walk_probe`;
    }).pipe(Effect.provide(persistence()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stats = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_stat1
      `;
      assert.equal(stats[0]?.count, 0);
      // A connection still using the old stats scans the table at each step.
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT 'node-2'
          UNION
          SELECT parent.parent_node_id FROM walk_probe AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
        )
        SELECT node_id FROM retained
      `;
      assert.include(
        plan.map((row) => row.detail),
        "SEARCH parent USING INDEX sqlite_autoindex_walk_probe_1 (node_id=?)",
      );
    }).pipe(Effect.provide(persistence()));

    // A subsequent startup with an already-empty sqlite_stat1 must not rewrite sqlite_stat1 or ANALYZE.
    const dbBefore = NodeFS.statSync(dbPath);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const executed: Array<string> = [];
      const spy = new Proxy(sql, {
        apply(target, thisArg, args) {
          const strings = args[0] as TemplateStringsArray | undefined;
          if (Array.isArray(strings)) executed.push(strings.join("?"));
          return Reflect.apply(target, thisArg, args);
        },
      });
      yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerSetup),
        Effect.provideService(SqlClient.SqlClient, spy),
      );
      assert.isFalse(executed.some((stmt) => stmt.includes("DELETE FROM sqlite_stat1")));
      assert.isFalse(executed.some((stmt) => stmt.includes("ANALYZE sqlite_schema")));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    assert.isAtLeast(dbBefore.size, 0);
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 0 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`PRAGMA journal_size_limit`, [
        { journal_size_limit: SqlitePersistence.WAL_SIZE_LIMIT_BYTES },
      ]);
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.deepInclude(workerData.slice(startedBefore), {
      filename: dbPath,
      readOnly: false,
      requireWal: false,
      allowExtension: false,
      prepareCacheSize: 200,
      settings: [],
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it.effect("names a database file that is not SQLite", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-notadb-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");
  NodeFS.writeFileSync(dbPath, "not a db\n");

  return Effect.gen(function* () {
    const opened = yield* Effect.void.pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
      Effect.result,
    );

    assert.equal(opened._tag, "Failure");
    if (opened._tag === "Failure") {
      assert.isTrue(SqlError.isSqlError(opened.failure));
      assert.include(opened.failure.message, dbPath);
    }
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

it("provides the per-run SQLite template path from global setup", () => {
  const templatePath = inject(SqliteTemplateGlobalSetup.SQLITE_TEMPLATE_PATH_PROVIDE_KEY);
  assert.isString(templatePath);
  assert.isTrue(NodeFS.existsSync(templatePath));
});

const snapshotSqliteState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const schema = yield* sql<{
    readonly type: string;
    readonly name: string;
    readonly tbl_name: string;
    readonly sql: string | null;
  }>`
    SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name, tbl_name
  `;
  const migrations = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
  const [userVersion] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
  const [foreignKeys] = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
  const [autoVacuum] = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  const [busyTimeout] = yield* sql<{ readonly timeout: number }>`PRAGMA busy_timeout`;
  const [tempStore] = yield* sql<{ readonly temp_store: number }>`PRAGMA temp_store`;
  const [journalMode] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
  const [journalSizeLimit] = yield* sql<{
    readonly journal_size_limit: number;
  }>`PRAGMA journal_size_limit`;
  const [synchronous] = yield* sql<{ readonly synchronous: number }>`PRAGMA synchronous`;
  const [checkpointFullfsync] = yield* sql<{
    readonly checkpoint_fullfsync: number;
  }>`PRAGMA checkpoint_fullfsync`;
  const [pageSize] = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  const [encoding] = yield* sql<{ readonly encoding: string }>`PRAGMA encoding`;
  const tableRowCounts: Record<string, number> = {};
  for (const entry of schema) {
    if (entry.type !== "table") continue;
    const escaped = entry.name.replaceAll('"', '""');
    const [row] = yield* sql.unsafe<{ readonly count: number }>(
      `SELECT COUNT(*) AS count FROM "${escaped}"`,
    );
    tableRowCounts[entry.name] = row?.count ?? 0;
  }
  return {
    schema,
    migrations,
    tableRowCounts,
    pragmas: {
      user_version: userVersion?.user_version,
      foreign_keys: foreignKeys?.foreign_keys,
      auto_vacuum: autoVacuum?.auto_vacuum,
      busy_timeout: busyTimeout?.timeout,
      temp_store: tempStore?.temp_store,
      journal_mode: journalMode?.journal_mode,
      journal_size_limit: journalSizeLimit?.journal_size_limit,
      synchronous: synchronous?.synchronous,
      checkpoint_fullfsync: checkpointFullfsync?.checkpoint_fullfsync,
      page_size: pageSize?.page_size,
      encoding: encoding?.encoding,
    },
  };
});

it.effect("pre-migrated memory template matches fresh migrations for schema and pragmas", () =>
  Effect.gen(function* () {
    const fromTemplate = yield* snapshotSqliteState.pipe(Effect.provide(SqliteTestkit.layerMemory));
    const fromMigrations = yield* snapshotSqliteState.pipe(
      Effect.provide(SqliteTestkit.layerMemoryFreshMigrations),
    );

    assert.deepStrictEqual(fromTemplate, fromMigrations);
    assert.deepStrictEqual(
      fromTemplate.migrations,
      migrationManifest.map(([id, name]) => ({ migration_id: id, name })),
    );
    assert.isAbove(fromTemplate.schema.length, 0);
  }),
);

it.effect("global setup writes the template file and removes its directory on teardown", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let providedPath: string | undefined;
      yield* Effect.promise(() =>
        SqliteTemplateGlobalSetup.setup({
          provide: (key, value) => {
            assert.equal(key, SqliteTemplateGlobalSetup.SQLITE_TEMPLATE_PATH_PROVIDE_KEY);
            providedPath = value as string;
          },
        }),
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => SqliteTemplateGlobalSetup.teardown()));

      assert.isString(providedPath);
      if (providedPath === undefined)
        return assert.fail("global setup must provide a template path");
      const directory = NodePath.dirname(providedPath);
      assert.equal(NodePath.basename(providedPath), "template.sqlite");
      assert.isTrue(NodePath.basename(directory).startsWith("hobotnica-sqlite-template-"));
      assert.isTrue(NodeFS.existsSync(providedPath));
      assert.isAbove(NodeFS.statSync(providedPath).size, 0);

      yield* Effect.promise(() => SqliteTemplateGlobalSetup.teardown());
      assert.isFalse(NodeFS.existsSync(directory));
    }),
  ),
);

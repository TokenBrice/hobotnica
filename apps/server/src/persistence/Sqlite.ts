import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import {
  assertNoStockSqliteHardlink,
  assertNotStockT3Home,
  type StockT3HomeForbiddenError,
} from "@hobotnica/shared/devHome";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";

import { runMigrations } from "./Migrations.ts";
import * as ServerConfig from "../config.ts";

export const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const isDamagedDatabase = (error: SqlError.SqlError): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff)) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
};

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The Hobotnica database at ${dbPath} is damaged or is not a SQLite database, so Hobotnica cannot start. To recover, quit Hobotnica, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. Hobotnica creates a new database on the next start.`,
    }),
  });

export const layerSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
    const tables = yield* sql<{
      readonly count: number;
    }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
    if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    // FULL fsyncs every event commit; NORMAL syncs only at WAL checkpoints.
    // App crashes lose nothing; OS crashes or power loss can roll back post-checkpoint commits without corruption.
    yield* sql`PRAGMA synchronous = NORMAL;`;
    // macOS fsync misses drive caches; F_FULLFSYNC flushes them at checkpoints and is ignored elsewhere.
    yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
    // Keep statement journals and sort spills off the disk.
    // Large statements and open savepoints can increase peak memory use.
    yield* sql`PRAGMA temp_store = MEMORY;`;
    // PASSIVE checkpoints retain peak WAL size until the last connection closes.
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
    yield* runMigrations();
    // Collecting stats scans every page, and stale small-table stats cause scans after growth; use indexes by default.
    // Connections cache stats; reload after deleting them.
    const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
    if (statTables.length > 0) {
      const statRows = yield* sql`SELECT 1 FROM sqlite_stat1 LIMIT 1`;
      if (statRows.length > 0) {
        yield* sql`DELETE FROM sqlite_stat1;`;
        yield* sql`ANALYZE sqlite_schema;`;
      }
    }
  }).pipe(Effect.withSpan("Sqlite.setup")),
);

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const forbiddenStockDatabaseError = (cause: StockT3HomeForbiddenError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: cause.message,
    }),
  });

const guardSqliteDatabasePath = Effect.fn("SqlitePersistence.guardSqliteDatabasePath")(function* (
  dbPath: string,
) {
  if (dbPath === ":memory:") return;
  yield* Effect.gen(function* () {
    yield* assertNotStockT3Home(dbPath);
    yield* assertNotStockT3Home(`${dbPath}-wal`);
    yield* assertNotStockT3Home(`${dbPath}-shm`);
    yield* assertNoStockSqliteHardlink(dbPath);
  }).pipe(Effect.mapError(forbiddenStockDatabaseError));
});

const makeLayerFromPath = <E, R>(makeSetup: (dbPath: string) => Layer.Layer<never, E, R>) =>
  Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
    yield* guardSqliteDatabasePath(dbPath);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (dbPath !== ":memory:") {
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
    }

    return Layer.provideMerge(
      makeSetup(dbPath),
      NodeSqliteClient.layer({
        filename: dbPath,
        readerWorker: true,
        // A slow disk then delays writes instead of freezing every client.
        writerWorker: true,
        spanAttributes: {
          "db.name": path.basename(dbPath),
          "service.name": "hobotnica-server",
        },
      }),
    ).pipe(
      Layer.catchTag("SqlError", (error) =>
        Layer.effect(
          SqlClient.SqlClient,
          Effect.fail(
            SqlError.isSqlError(error) && isDamagedDatabase(error)
              ? damagedDatabaseError(dbPath, error)
              : error,
          ),
        ),
      ),
    );
  }, Layer.unwrap);

export const layerFromPath = makeLayerFromPath(() => layerSetup);

export const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* guardSqliteDatabasePath(dbPath);
    if (dbPath !== ":memory:") {
      const path = yield* Path.Path;
      yield* assertNotStockT3Home(path.join(path.dirname(dbPath), "state.sqlite")).pipe(
        Effect.mapError(forbiddenStockDatabaseError),
      );
    }
    return layerFromPath(dbPath);
  }),
);

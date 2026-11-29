import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@hobotnica/shared/nodeSqliteClient";
import { runSqliteState } from "./hobotnica-sqlite-state.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";

const createFixtureDatabase = Effect.fn("createSqliteStateFixtureDatabase")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.sqlite");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE fixtures (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`;
    yield* sql`INSERT INTO fixtures (id, label) VALUES (1, 'existing')`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
});

it.layer(NodeServices.layer)("hobotnica-sqlite-state", (it) => {
  it.effect("enables checkpoint_fullfsync on its direct connection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "hobotnica-sqlite-state-fsync-",
      });
      yield* createFixtureDatabase(baseDir);

      const result = yield* runSqliteState({
        operation: "query",
        baseDir,
        sql: "PRAGMA checkpoint_fullfsync",
      });

      assert.equal(result.operation, "query");
      if (result.operation === "query") {
        assert.deepStrictEqual(result.rows, [{ checkpoint_fullfsync: 1 }]);
      }
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "backs up isolated state before writes and refuses the shared home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "hobotnica-sqlite-state-exec-",
        });
        yield* createFixtureDatabase(baseDir);

        const mutation = yield* runSqliteState({
          operation: "exec",
          baseDir,
          sql: "INSERT INTO fixtures (id, label) VALUES (2, 'seeded')",
        });
        assert.equal(mutation.operation, "exec");
        if (mutation.operation === "exec" && (yield* HostProcess.Platform) !== "win32") {
          assert.equal((yield* fs.stat(mutation.backup)).mode & 0o777, 0o600);
        }

        const error = yield* runSqliteState(
          {
            operation: "exec",
            baseDir,
            sql: "DELETE FROM fixtures",
          },
          { sharedHome: baseDir },
        ).pipe(Effect.flip);
        assert.equal(error._tag, "SqliteStateSharedHomeMutationError");

        const aliasParent = yield* fs.makeTempDirectoryScoped({
          prefix: "hobotnica-sqlite-state-alias-",
        });
        const aliasBaseDir = path.join(aliasParent, "shared-home-alias");
        yield* fs.symlink(baseDir, aliasBaseDir);
        const aliasError = yield* runSqliteState(
          {
            operation: "exec",
            baseDir: aliasBaseDir,
            sql: "DELETE FROM fixtures",
          },
          { sharedHome: baseDir },
        ).pipe(Effect.flip);
        assert.equal(aliasError._tag, "SqliteStateSharedHomeMutationError");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects any stock ~/.t3 path (direct, nested, or symlink) for both query and exec before I/O",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-sqlite-state-stock-" });
        const fakeHome = path.join(root, "home");
        const stockT3 = path.join(fakeHome, ".t3");
        yield* fs.makeDirectory(fakeHome, { recursive: true });

        const symlinkToStock = path.join(root, "link-to-stock");
        yield* fs.symlink(stockT3, symlinkToStock);

        for (const baseDir of [stockT3, path.join(stockT3, "nested"), symlinkToStock]) {
          for (const operation of ["query", "exec"] as const) {
            const error = yield* runSqliteState({
              operation,
              baseDir,
              sql: "SELECT 1",
            }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
            assert.equal(error._tag, "StockT3HomeForbiddenError", `${operation}:${baseDir}`);
          }
        }
        assert.isFalse(yield* fs.exists(stockT3));
      }),
  );

  it.effect(
    "rejects a database or WAL sidecar hardlinked to stock ~/.t3 before opening SQLite",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "hobotnica-sqlite-state-hardlink-",
        });
        const fakeHome = path.join(root, "home");
        const stockDir = path.join(fakeHome, ".t3", "userdata");
        const stockDb = path.join(stockDir, "statev2.sqlite");
        const stockWal = `${stockDb}-wal`;
        yield* fs.makeDirectory(stockDir, { recursive: true });
        yield* fs.writeFileString(stockDb, "stock-db");
        yield* fs.writeFileString(stockWal, "stock-wal");

        const baseDirDbLink = path.join(root, "db-link");
        yield* fs.makeDirectory(path.join(baseDirDbLink, "userdata"), { recursive: true });
        yield* fs.link(stockDb, path.join(baseDirDbLink, "userdata", "statev2.sqlite"));

        const dbLinkError = yield* runSqliteState({
          operation: "query",
          baseDir: baseDirDbLink,
          sql: "SELECT 1",
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
        assert.equal(dbLinkError._tag, "StockT3HomeForbiddenError");

        const baseDirWalLink = path.join(root, "wal-link");
        yield* createFixtureDatabase(baseDirWalLink);
        yield* fs.link(stockWal, path.join(baseDirWalLink, "userdata", "statev2.sqlite-wal"));

        const walLinkError = yield* runSqliteState({
          operation: "exec",
          baseDir: baseDirWalLink,
          sql: "DELETE FROM fixtures",
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome), Effect.flip);
        assert.equal(walLinkError._tag, "StockT3HomeForbiddenError");
      }),
  );
});

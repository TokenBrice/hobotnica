import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";
import * as SqliteTestkit from "./Sqlite.testkit.ts";
import { configTest } from "../testUtils/layers.ts";

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

const storageLayer = <E>(
  config: Layer.Layer<ServerConfig.ServerConfig, E, FileSystem.FileSystem | Path.Path>,
  storage = DatabaseStorage.layer,
) =>
  storage.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provideMerge(SqliteTestkit.layerMemoryFreshMigrations),
    Layer.provideMerge(config),
    Layer.provide(NodeServices.layer),
  );

const testConfig = configTest("database-storage-");

it.effect("a new database returns freed pages online without losing data", () => {
  const pagesPerPass = 256;
  return Effect.gen(function* () {
    assert.equal(DatabaseStorage.RECLAIM_PAGES_PER_PASS, 8192);
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    // Exceed the per-pass budget so two passes verify the cap and full drain.
    yield* sql`INSERT INTO discarded VALUES (zeroblob(${(pagesPerPass + 64) * 4096}))`;
    yield* sql`DROP TABLE discarded`;
    const before = yield* freePages;
    assert.isAbove(before, pagesPerPass);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    yield* storage.reclaim.pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    assert.equal(before - (yield* freePages), pagesPerPass);
    assert.lengthOf(spans, 1);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), pagesPerPass);
    yield* storage.reclaim;
    assert.equal(yield* freePages, 0);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(
    Effect.provide(storageLayer(testConfig, DatabaseStorage.layerWithPagesPerPass(pagesPerPass))),
  );
});

it.effect(
  "adapts batches to writer time, releasing the writer between them and stopping on budget",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* sql`CREATE TABLE discarded (value BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (zeroblob(4194304))`;
      yield* sql`DROP TABLE discarded`;
      let remaining = yield* freePages;
      let nanos = 0n;
      const batches: Array<number> = [];
      const rests: Array<number> = [];
      const measure = sql<{ freelist_count: number }>`PRAGMA freelist_count`;
      yield* storage.reclaim.pipe(
        Effect.provideService(Clock.Clock, {
          ...(yield* Clock.Clock),
          monotonicTimeNanos: Effect.sync(() => {
            nanos += batches.length < 5 ? 1_000_000n : 8_000_000n;
            return nanos;
          }),
          // This also needs the writer, so it cannot complete if reclaim still holds the lock.
          sleep: (duration) =>
            measure.pipe(
              Effect.map(([row]) => {
                batches.push(remaining - row!.freelist_count);
                remaining = row!.freelist_count;
                rests.push(Duration.toMillis(duration));
                nanos += Duration.toNanosUnsafe(duration);
              }),
              Effect.orDie,
            ),
        }),
      );
      assert.deepEqual(batches.slice(0, 11), [4, 8, 16, 32, 64, 64, 32, 16, 8, 4, 4]);
      assert.deepEqual(rests.slice(0, 6), [3, 3, 3, 3, 3, 24]);
      assert.isAbove(yield* freePages, 0);
      yield* storage.reclaim;
      assert.equal(yield* freePages, 0);
    }).pipe(Effect.provide(storageLayer(testConfig))),
);

it.effect("pauses while WAL frames exceed the journal limit and resumes when released", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let walBytes = Sqlite.WAL_SIZE_LIMIT_BYTES + 1;
    const pinned = FileSystem.FileSystem.of({
      ...fs,
      stat: (target) =>
        fs
          .stat(target)
          .pipe(
            Effect.map((info) =>
              target.endsWith("-wal") ? { ...info, size: ByteSize.bytes(walBytes) } : info,
            ),
          ),
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* sql`CREATE TABLE discarded (value BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (zeroblob(1048576))`;
      yield* sql`DROP TABLE discarded`;
      const before = yield* freePages;
      yield* storage.reclaim;
      assert.equal(before - (yield* freePages), 4);
      walBytes = Sqlite.WAL_SIZE_LIMIT_BYTES;
      yield* storage.reclaim;
      assert.equal(yield* freePages, 0);
    }).pipe(
      Effect.provide(
        DatabaseStorage.layer.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, pinned)),
          Layer.provide(ProjectionMaintenance.layer),
          Layer.provideMerge(Sqlite.layerConfig),
          Layer.provideMerge(testConfig),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const compactionLayer = (
  pruneEventStore: ProjectionMaintenance.ProjectionMaintenanceV2["Service"]["pruneEventStore"],
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(
      Layer.succeed(ProjectionMaintenance.ProjectionMaintenanceV2, {
        pruneEventStore,
        purgeDeletedThread: () => Effect.succeed(0),
      }),
    ),
    Layer.provide(SqliteTestkit.layerMemoryFreshMigrations),
  );

const minute = 60_000;
const startupTime = Date.UTC(2026, 9, 19);
const emptyCompaction = {
  deletedEventCount: 0,
  deletedReceiptCount: 0,
  purgedRowCount: 0,
  reclaimableBytes: 0,
};

it.effect("remembers completion only after the paced pass finishes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const timestampPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
    const betweenPagesReached = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const timestampWritten = yield* Deferred.make<void>();
    const compact = (betweenPages: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        yield* Effect.sleep(30);
        yield* Deferred.succeed(betweenPagesReached, undefined);
        yield* betweenPages;
        yield* Deferred.succeed(completed, undefined);
        return emptyCompaction;
      });
    yield* Effect.gen(function* () {
      yield* TestClock.adjust(minute);
      yield* TestClock.adjust(30);
      yield* Deferred.await(betweenPagesReached);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(269);
      assert.isFalse(yield* Deferred.isDone(completed));
      assert.isFalse(yield* fs.exists(timestampPath));
      yield* TestClock.adjust(1);
      yield* Deferred.await(timestampWritten);
      assert.isTrue(yield* Deferred.isDone(completed));
      assert.equal(Number(yield* fs.readFileString(timestampPath)), startupTime + minute + 300);
    }).pipe(
      Effect.provide(compactionLayer(compact)),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        writeFileString: (file, content, options) =>
          fs
            .writeFileString(file, content, options)
            .pipe(Effect.ensuring(Deferred.succeed(timestampWritten, undefined))),
      }),
    );
  }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect("runs periodic compaction every 30 minutes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startupTime);
    const fs = yield* FileSystem.FileSystem;
    let runs = 0;
    const compact = () =>
      Effect.sync(() => {
        runs += 1;
        return emptyCompaction;
      });
    yield* Effect.gen(function* () {
      yield* DatabaseStorage.DatabaseStorage;
      yield* TestClock.adjust(minute);
      assert.equal(runs, 1);
      yield* TestClock.adjust(29 * minute);
      assert.equal(runs, 1);
      yield* TestClock.adjust(minute);
      assert.equal(runs, 2);
    }).pipe(
      Effect.provide(compactionLayer(compact)),
      // The next pass is scheduled once the stamp is written; real I/O could land after the clock moves.
      Effect.provideService(FileSystem.FileSystem, { ...fs, writeFileString: () => Effect.void }),
    );
  }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "purges threads deleted before upgrading without waiting for the next six-hour pass",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startupTime);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(path.dirname(config.dbPath), { recursive: true });
      // The previous version compacted a minute ago, but never purged deleted threads.
      yield* fs.writeFileString(
        path.join(path.dirname(config.dbPath), "compacted-at"),
        String(startupTime - minute),
      );
      const contentRows = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages
        WHERE thread_id = 'thread:deleted-before-upgrade'
      `,
      ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = DateTime.formatIso(DateTime.makeUnsafe(startupTime - 2 * minute));
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          'thread:deleted-before-upgrade', 'project:upgrade', 'private title', ${at}, ${at}, ${at}, '{"title":"private title"}'
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'message:deleted-before-upgrade', 'thread:deleted-before-upgrade', 'user', 0,
          ${at}, ${at}, '{"text":"private message"}'
        )
      `;
        assert.equal(yield* contentRows, 1);
        yield* DatabaseStorage.DatabaseStorage;

        yield* TestClock.adjust(5 * minute);

        assert.equal(yield* contentRows, 0);
      }).pipe(
        Effect.provide(
          DatabaseStorage.layer.pipe(
            Layer.provide(ProjectionMaintenance.layer),
            Layer.provideMerge(SqliteTestkit.layerMemoryFreshMigrations),
          ),
        ),
      );
    }).pipe(Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);

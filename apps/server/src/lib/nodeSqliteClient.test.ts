import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as SqliteClient from "./nodeSqliteClient.ts";

const startedWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const workerExits = vi.hoisted(() => new WeakMap<NodeWorkerThreads.Worker, Promise<void>>());
const silentWorkers = vi.hoisted(() => ({ on: false, readyOnTerminate: false }));
const failingWorkers = vi.hoisted(() => ({ message: undefined as string | undefined }));
const checkpointWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
const checkpointWorkerData = vi.hoisted((): Array<unknown> => []);
const checkpointWorkerOverrides = vi.hoisted(() => ({
  frames: undefined as number | undefined,
  maxAgeMs: undefined as number | undefined,
}));
// Armed, it hears from each open-stage worker just before its journal_mode read, or that the
// read it looks for is gone from the worker source.
const journalModeProbe = vi.hoisted(() => ({
  armed: undefined as
    | {
        readonly reached: (contention: { busyTimeout: number; locked: boolean }) => void;
        readonly missed: (error: Error) => void;
      }
    | undefined,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  const journalModeRead = 'next.prepare("PRAGMA journal_mode")';
  const probeMessage = "journalModeProbe";
  // A zero-timeout connection reports whether the lock is held at the read, and the opener's
  // own busy_timeout is what must carry it across that lock.
  const contention = `({
    type: "${probeMessage}",
    busyTimeout: next.prepare("PRAGMA busy_timeout").get().timeout,
    locked: (() => {
      const check = new DatabaseSync(workerData.filename);
      try {
        check.prepare("PRAGMA journal_mode").get();
        return false;
      } catch (error) {
        return /database is locked/.test(String(error && error.message));
      } finally {
        check.close();
      }
    })(),
  })`;
  const probed = (args: ConstructorParameters<typeof actual.Worker>) => {
    const [source, options] = args;
    const armed = journalModeProbe.armed;
    if (armed === undefined || typeof source !== "string") return args;
    if (options?.workerData?.frames !== undefined) return args;
    if (!source.includes(journalModeRead)) {
      armed.missed(new Error(`The worker source no longer contains ${journalModeRead}.`));
      return args;
    }
    // Posted with nothing between it and the read that could yield, so the read runs locked.
    const announced = source.replace(
      journalModeRead,
      `(parentPort.postMessage(${contention}), ${journalModeRead})`,
    );
    return [announced, ...args.slice(1)] as ConstructorParameters<typeof actual.Worker>;
  };
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      // Worker timers run outside the test clock. Shorten the interval and await worker replies.
      const data = args[1]?.workerData;
      if (data?.frames !== undefined) {
        checkpointWorkerData.push({ ...data });
        data.frames = checkpointWorkerOverrides.frames ?? data.frames;
        data.maxAgeMs = checkpointWorkerOverrides.maxAgeMs ?? 25;
      }
      super(
        ...((silentWorkers.on
          ? ["setInterval(() => {}, 1 << 30);", { eval: true }]
          : failingWorkers.message !== undefined
            ? [`throw new Error(${JSON.stringify(failingWorkers.message)});`, { eval: true }]
            : probed(args)) as ConstructorParameters<typeof actual.Worker>),
      );
      startedWorkers.push(this);
      workerExits.set(this, new Promise((resolve) => this.once("exit", () => resolve())));
      if (data?.frames !== undefined) checkpointWorkers.push(this);
    }
    // The client reads any typed message as its startup outcome, so the probe stays here.
    override emit(event: string | symbol, ...args: Array<any>): boolean {
      if (event === "message" && args[0]?.type === probeMessage) {
        journalModeProbe.armed?.reached(args[0]);
        return true;
      }
      return super.emit(event, ...args);
    }
    override terminate() {
      // A "ready" already queued when termination starts reaches the parent before "exit".
      if (silentWorkers.readyOnTerminate) this.emit("message", { type: "ready" });
      return super.terminate();
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const withReaderClient = <A, E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      return yield* use(sql);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const countEntries = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ count: number }>`SELECT COUNT(*) AS count FROM entries`,
    (rows) => rows[0]?.count,
  );

const layer = it.layer(SqliteClient.layer({ filename: ":memory:" }));

layer("NodeSqliteClient", (it) => {
  it.effect("records the writer connection owner on a waiting query", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.withSpan("test.writerHolder"), Effect.forkChild);
      yield* Deferred.await(held);

      const waitingSpan = yield* Deferred.make<Tracer.Span>();
      const observeWaiter: Statement.Transformer = (statement, _sql, _fiber, span) =>
        Deferred.succeed(waitingSpan, span).pipe(Effect.as(statement));
      const waiter = yield* sql`SELECT 1`.pipe(
        Effect.provideService(Statement.CurrentTransformer, observeWaiter),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        (effect) => Effect.forkChild(effect, { startImmediately: true }),
      );
      const span = yield* Deferred.await(waitingSpan);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(waiter);

      assert.equal(span.attributes.get("db.lock_owner_at_start.name"), "test.writerHolder");
      assert.typeOf(span.attributes.get("db.lock_owner_at_start.fiber_id"), "number");
      assert.typeOf(span.attributes.get("db.lock_owner_at_start.trace_id"), "string");
      assert.typeOf(span.attributes.get("db.lock_owner_at_start.span_id"), "string");
    }),
  );

  it.effect("retries preparing a query after the missing schema becomes available", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const select = sql<{ name: string }>`SELECT name FROM created_after_prepare_failure`;
      const error = yield* select.pipe(Effect.flip);
      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");

      yield* sql`CREATE TABLE created_after_prepare_failure(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO created_after_prepare_failure VALUES ('recovered')`;
      assert.deepEqual(yield* select, [{ name: "recovered" }]);
      assert.deepEqual(yield* select.values, [["recovered"]]);
    }),
  );

  it.effect("classifies constraint failures by their SQLite result code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE constrained(name TEXT NOT NULL UNIQUE)`;
      yield* sql`INSERT INTO constrained VALUES ('taken')`;

      const duplicate = yield* sql`INSERT INTO constrained VALUES ('taken')`.pipe(Effect.flip);
      assert(duplicate.reason._tag === "UniqueViolation");
      assert.equal(duplicate.reason.constraint, "constrained.name");

      const missing = yield* sql`INSERT INTO constrained VALUES (NULL)`.pipe(Effect.flip);
      assert.equal(missing.reason._tag, "ConstraintError");
    }),
  );
});

const largeText = "x".repeat(64 * 1024 + 1);

it.effect("a rowid above 2^53 does not leave a transaction open", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT)`;
    yield* sql`INSERT INTO big (id, name) VALUES (246166233861328896, 'first')`;
    // BEGIN reports the connection's last insert rowid; a failure to convert it must not
    // read as a failed BEGIN, or the open transaction is never rolled back.
    yield* sql.withTransaction(sql`INSERT INTO big (name) VALUES ('second')`);
    yield* sql.withTransaction(sql`UPDATE big SET name = 'third' WHERE name = 'second'`);
    const rows = yield* sql<{ name: string }>`SELECT name FROM big ORDER BY id`;
    assert.deepStrictEqual(
      rows.map((row) => row.name),
      ["first", "third"],
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reads integers on the values path as the caller asked, cached or not", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const value of ["small", largeText]) {
      const values = sql`SELECT 1 AS id, length(${value}) AS size`.values;
      assert.deepEqual(yield* values.pipe(Effect.provideService(SqlClient.SafeIntegers, true)), [
        [1n, BigInt(value.length)],
      ]);
      assert.deepEqual(yield* values, [[1, value.length]]);
    }
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([false, true])("drains each incremental vacuum step (worker=%s)", (writerWorker) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const filename = writerWorker ? path.join(directory, "vacuum.sqlite") : ":memory:";
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE discarded (data BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (zeroblob(131072))`;
      yield* sql`DROP TABLE discarded`;
      const free = sql<{ freelist_count: number }>`PRAGMA freelist_count`.pipe(
        Effect.map((rows) => rows[0]!.freelist_count),
      );
      const before = yield* free;
      assert.isAbove(before, 8);
      assert.isBelow(before, 64);
      assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(8)`, 8);
      assert.equal(yield* free, before - 8);
      assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(64)`, before - 8);
      assert.equal(yield* free, 0);
      assert.lengthOf(yield* sql`PRAGMA incremental_vacuum(64)`, 0);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const makeTempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-transaction-" });
  const filename = path.join(directory, "state.sqlite");
  const other = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
    (database) => Effect.sync(() => database.close()),
  );
  yield* Effect.sync(() => {
    other.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE counters(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO counters VALUES (1, 0);
    `);
  });
  return { filename, other };
});

it.effect.each([false, true])("batches worker results without losing rows (reader=%s)", (reader) =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const route = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        reader ? effect.pipe(SqliteClient.readOnly) : effect;
      yield* route(sql`SELECT 1`);
      const worker = startedWorkers
        .filter((candidate) => !checkpointWorkers.includes(candidate))
        .at(-1)!;
      const batches: Array<ReadonlyArray<unknown>> = [];
      const record = (reply: { rows?: ReadonlyArray<unknown> }) => {
        if (Array.isArray(reply.rows) && reply.rows.length > 0) batches.push(reply.rows);
      };
      worker.prependListener("message", record);
      yield* Effect.gen(function* () {
        const text = "x".repeat(16 * 1024);
        const query = sql<{ n: number; text: string }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 300
          ) SELECT n, ${text} AS text FROM sequence
        `;
        const rows = yield* reader ? route(query.values) : query;
        assert.equal(rows.length, 300);
        for (const [index, row] of rows.entries()) {
          assert.deepEqual(row, reader ? [index + 1, text] : { n: index + 1, text });
        }
        assert.isAbove(batches.length, 1);
        for (const batch of batches) {
          assert.isAtMost(batch.length, 16_384);
          assert.isAtMost(batch.length * text.length * 2, 8 * 1024 * 1024);
        }
        batches.length = 0;
        const narrow = sql<{ n: number }>`
          WITH RECURSIVE sequence(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 10000
          ) SELECT n FROM sequence
        `;
        const narrowRows = yield* reader ? route(narrow.values) : narrow;
        assert.equal(narrowRows.length, 10_000);
        assert.deepEqual(narrowRows.at(-1), reader ? [10_000] : { n: 10_000 });
        assert.equal(batches.length, 1);
      }).pipe(Effect.ensuring(Effect.sync(() => worker.off("message", record))));
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, writerWorker: true, readerWorker: true })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("stops an interrupted scan and skips a canceled read queued behind it", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const query = (limit: number) => sql`
        WITH RECURSIVE sequence(n) AS (
          SELECT 1 FROM entries WHERE name = 'first'
          UNION ALL SELECT n + 1 FROM sequence WHERE n < ${limit}
        ) SELECT n FROM sequence
      `;
      const reads = Effect.gen(function* () {
        const worker = startedWorkers.at(-1)!;
        const scan = yield* Effect.forkChild(query(65_536), { startImmediately: true });
        // SQLite raises integer overflow if it takes even the first step of this read.
        const queued = yield* Effect.forkChild(sql`SELECT abs(-9223372036854775808)`, {
          startImmediately: true,
        });
        const batches: Array<number | "error"> = [];
        const interrupt = (reply: { rows?: ReadonlyArray<unknown>; more?: boolean }) => {
          batches.push(reply.rows?.length ?? "error");
          if (reply.more) {
            scan.interruptUnsafe();
            queued.interruptUnsafe();
          }
        };
        // One transaction keeps all three reads on this worker. Cancel before the first acknowledgment.
        worker.prependListener("message", interrupt);
        const count = yield* countEntries(sql).pipe(
          Effect.ensuring(Effect.sync(() => worker.off("message", interrupt))),
        );
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(scan)));
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(queued)));
        assert.deepEqual(batches.slice(1), [0, 0, 1]);
        assert.equal(count, 1);
      });
      yield* sql.withTransaction(reads).pipe(SqliteClient.readOnly);
      yield* sql`INSERT INTO entries VALUES ('second')`;
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 2);
      assert.deepEqual(yield* query(2).pipe(SqliteClient.readOnly), [{ n: 1 }, { n: 2 }]);
    }),
  ),
);

it.effect("runs a writer request to the end even with its cancel flag set", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = writerWorkers().at(-1)!;
      const post = worker.postMessage.bind(worker);
      const flags: Array<Int32Array> = [];
      using _post = vi.spyOn(worker, "postMessage").mockImplementation((message) => {
        flags.push(message.received);
        Atomics.store(message.received, 1, 1);
        post(message);
      });
      // Enough rows for two batches, so the check between batches is covered too.
      const rows = yield* sql<{ id: number }>`
        WITH RECURSIVE sequence(n) AS (
          SELECT 2 UNION ALL SELECT n + 1 FROM sequence WHERE n < 20001
        ) INSERT INTO counters SELECT n, n FROM sequence RETURNING id
      `;
      assert.equal(rows.length, 20_000);
      assert.deepEqual(yield* sql`SELECT COUNT(*) FROM counters`.values, [[20_001]]);
      assert.deepEqual(
        flags.map((flag) => Atomics.load(flag, 1)),
        [1, 1],
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("never flags an interrupted writer request as canceled", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = writerWorkers().at(-1)!;
      using messages = vi.spyOn(worker, "postMessage");
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = 5 WHERE id = 1 RETURNING value`,
        { startImmediately: true },
      );
      // Interrupt while the reply is still undelivered, so the request is in flight.
      worker.prependOnceListener("message", () => write.interruptUnsafe());
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(write)));
      assert.equal(messages.mock.calls.length, 1);
      const posted: unknown = messages.mock.calls[0]?.[0];
      assert.isTrue(
        typeof posted === "object" &&
          posted !== null &&
          "received" in posted &&
          posted.received instanceof Int32Array,
      );
      if (
        typeof posted === "object" &&
        posted !== null &&
        "received" in posted &&
        posted.received instanceof Int32Array
      ) {
        assert.equal(Atomics.load(posted.received, 1), 0);
      }
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[5]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("gives readers a 16 MiB page cache and leaves the writer's default", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cacheSize = sql`PRAGMA cache_size`.values;
      const writerDefault = yield* cacheSize;
      assert.notDeepEqual(writerDefault, [[-16_384]]);
      assert.deepEqual(yield* cacheSize.pipe(SqliteClient.readOnly), [[-16_384]]);
      assert.deepEqual(yield* cacheSize, writerDefault);
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, writerWorker: true, readerWorker: true })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps row and rowless results apart when cached worker statements repeat", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const id of [2, 3, 4]) {
        assert.deepEqual(yield* sql`INSERT INTO counters VALUES (${id}, 0)`, []);
        assert.deepEqual(
          yield* sql`UPDATE counters SET value = ${id} WHERE id = ${id} RETURNING value`,
          [{ value: id }],
        );
        assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = ${id}`.values, [[id]]);
        assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = ${-id}`, []);
      }
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("coalesces savepoints with queries and preserves nested rollback", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = startedWorkers.filter((entry) => !checkpointWorkers.includes(entry)).at(-1)!;
      using messages = vi.spyOn(worker, "postMessage");
      yield* sql.withTransaction(
        Effect.forEach(Array.from({ length: 53 }), () => sql.withTransaction(Effect.void)),
      );
      assert.equal(messages.mock.calls.length, 2);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE counters SET value = 1 WHERE id = 1`;
          const failure = yield* sql
            .withTransaction(
              sql`UPDATE counters SET value = 2 WHERE id = 1`.pipe(
                Effect.andThen(Effect.fail("bad update")),
              ),
            )
            .pipe(Effect.flip);
          assert.equal(failure, "bad update");
          const sent = messages.mock.calls.length;
          assert.equal(
            yield* sql.withTransaction(Effect.fail("empty update")).pipe(Effect.flip),
            "empty update",
          );
          assert.equal(messages.mock.calls.length, sent);
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);
          assert.deepEqual(messages.mock.calls.at(-1)?.[0].savepoints, []);
          yield* sql.withTransaction(
            sql
              .withTransaction(
                sql`UPDATE counters SET value = 3 WHERE id = 1`.pipe(
                  Effect.andThen(Effect.fail("nested update")),
                ),
              )
              .pipe(Effect.flip),
          );
          assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 1 }]);

          yield* sql.withTransaction(sql`UPDATE counters SET value = 4 WHERE id = 1`);
          yield* sql`UPDATE counters SET value = 5 WHERE id = 1`;
          const unsent = yield* sql
            .withTransaction(sql.unsafe("SELECT ?", [Symbol("uncloneable")]))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(unsent));
        }),
      );
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`, [{ value: 5 }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reuses a worker query after an iterator constraint failure", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE unique_entries(name TEXT UNIQUE)`;
      const insert = (name: string) =>
        sql<{ name: string }>`INSERT INTO unique_entries VALUES (${name}) RETURNING name`;
      yield* insert("first");
      const error = yield* insert("first").pipe(Effect.flip);
      assert.equal(error.reason._tag, "UniqueViolation");
      assert.deepEqual(yield* insert("second"), [{ name: "second" }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Start before the writer opens so its startup reply shares the fake clock. Workers keep real timers.
const fakeCheckpointNotifications = Effect.acquireRelease(
  Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout"] })),
  () => Effect.sync(() => vi.useRealTimers()),
);

it.effect("notifies the checkpoint worker once per 50 ms window, including the trailing one", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* fakeCheckpointNotifications;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      using notifications = vi.spyOn(checkpointWorkers.at(-1)!, "postMessage");
      for (let write = 0; write < 20; write++) {
        yield* sql`UPDATE counters SET value = ${write} WHERE id = 1`;
      }
      // The first reply opened one window, and the other replies share its timer.
      assert.equal(notifications.mock.calls.length, 0);
      vi.advanceTimersByTime(49);
      assert.equal(notifications.mock.calls.length, 0);
      // A reply at 49 ms must not push the deadline out: a debounced timer would fire at 99 ms.
      yield* sql`UPDATE counters SET value = 20 WHERE id = 1`;
      vi.advanceTimersByTime(1);
      assert.equal(notifications.mock.calls.length, 1);
      yield* sql`UPDATE counters SET value = 21 WHERE id = 1`;
      vi.advanceTimersByTime(50);
      assert.equal(notifications.mock.calls.length, 2);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("commits on the worker writer after a returning write timed out on a lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const error = yield* sql`UPDATE counters SET value = 1 WHERE id = 1 RETURNING value`.pipe(
        Effect.flip,
      );
      assert.equal(error.reason._tag, "LockTimeoutError");
      yield* Effect.sync(() => other.exec("COMMIT"));

      yield* sql.withTransaction(sql`UPDATE counters SET value = 2 WHERE id = 1`);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[2]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps another connection from committing between a transaction's read and write", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly value: number }>`
            SELECT value FROM counters WHERE id = 1
          `;
          // Deferred BEGIN permits a competing commit, causing SQLITE_BUSY_SNAPSHOT that no timeout can resolve.
          yield* Effect.sync(() =>
            assert.throws(
              () => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"),
              /database is locked/,
            ),
          );
          yield* sql`UPDATE counters SET value = ${(row?.value ?? 0) + 10} WHERE id = 1`;
        }),
      );
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"));
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("waits for another process's lock while the database opens", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-open-" });
    const filename = path.join(directory, "state.sqlite");
    const seed = new NodeSqlite.DatabaseSync(filename);
    seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE entries(name TEXT NOT NULL)");
    seed.close();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const holder = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
        db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
        process.stdin.once("data", () => {
          db.close();
          process.exit(0);
        });
        console.log("held");`,
        filename,
      ]),
    );
    yield* Stream.runHead(holder.stdout);
    const reached = Promise.withResolvers<{ busyTimeout: number; locked: boolean }>();
    journalModeProbe.armed = { reached: reached.resolve, missed: reached.reject };
    yield* Effect.addFinalizer(() => Effect.sync(() => (journalModeProbe.armed = undefined)));
    // Opening waits on the lock, so the query runs beside the release rather than before it.
    const opened = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT COUNT(*) FROM entries`.values;
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })), Effect.forkChild);
    // A worker that fails, or opens without the probe, ends the test instead of hanging it.
    const contention = yield* Effect.raceFirst(
      Effect.promise(() => reached.promise),
      Fiber.await(opened).pipe(
        Effect.flatMap((exit) =>
          Effect.die(new Error(`The database settled before its journal_mode read: ${exit}`)),
        ),
      ),
    );
    assert.isTrue(contention.locked, "the journal_mode read did not meet the held lock");
    assert.isAbove(contention.busyTimeout, 0, "the opener would fail on the lock, not wait");
    assert.isUndefined(opened.pollUnsafe());
    yield* Stream.make(new TextEncoder().encode("release\n")).pipe(Stream.run(holder.stdin));
    assert.deepEqual(yield* Fiber.join(opened), [[0]]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a transaction blocked by another writer as a lock timeout", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      const read = sql.withTransaction(sql`SELECT value FROM counters WHERE id = 1`.values);

      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const error = yield* read.pipe(Effect.flip);
      assert.equal(error.reason._tag, "LockTimeoutError");

      yield* Effect.sync(() => other.exec("COMMIT"));
      assert.deepEqual(yield* read, [[0]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lets the event loop run while a write waits for another connection's lock", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      // A writer on the event loop sleeps in SQLite's busy handler here, so this commit
      // cannot run until that write has already timed out.
      yield* eventLoopTurn;
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = 10 WHERE id = 1; COMMIT"));
      yield* Fiber.join(write);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finishes a write already sent to the writer before its caller is interrupted", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const write = yield* Effect.forkChild(
        sql`UPDATE counters SET value = value + 1 WHERE id = 1`,
        { startImmediately: true },
      );
      yield* eventLoopTurn;
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(write), {
        startImmediately: true,
      });
      yield* eventLoopTurn;
      // The write is waiting in the worker for the lock, so the interrupt has to wait too.
      assert.isUndefined(interrupted.pollUnsafe());
      yield* Effect.sync(() => other.exec("COMMIT"));
      yield* Fiber.join(interrupted);
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[1]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets the writer commit while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const snapshotTaken = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        Deferred.await(snapshotTaken).pipe(
          Effect.andThen(sql`INSERT INTO entries VALUES ('second')`),
        ),
      );
      const counts = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const before = yield* countEntries(sql);
            yield* Deferred.succeed(snapshotTaken, undefined);
            // Holding the writer lock here would deadlock this join.
            yield* Fiber.join(writer);
            const after = yield* countEntries(sql);
            return { before, after };
          }),
        )
        .pipe(SqliteClient.readOnly);

      assert.deepEqual(counts, { before: 1, after: 1 });
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 2);
    }),
  ),
);

it.effect("serves another read while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const opened = yield* Deferred.make<void>();
      const other = yield* Effect.forkChild(
        Deferred.await(opened).pipe(Effect.andThen(countEntries(sql).pipe(SqliteClient.readOnly))),
      );
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Deferred.succeed(opened, undefined);
            // One shared reader would make this join wait on the transaction forever.
            assert.equal(yield* Fiber.join(other), 1);
          }),
        )
        .pipe(SqliteClient.readOnly);
    }),
  ),
);

it.effect("gives a queued read the first reader that frees up", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const holders = yield* Effect.forEach([0, 1, 2, 3], () =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const fiber = yield* sql
            .withTransaction(
              countEntries(sql).pipe(
                Effect.andThen(Deferred.succeed(held, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
            )
            .pipe(SqliteClient.readOnly, Effect.forkChild);
          yield* Deferred.await(held);
          return { fiber, release };
        }),
      );
      const cancelled = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(sql.withTransaction(countEntries(sql)))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelled);
      const cancelledRead = yield* Effect.uninterruptibleMask((restore) =>
        SqliteClient.readOnly(restore(countEntries(sql))),
      ).pipe((effect) => Effect.forkChild(effect, { startImmediately: true }));
      yield* Fiber.interrupt(cancelledRead);
      const queuedSpan = yield* Deferred.make<Tracer.Span>();
      const observeQueued: Statement.Transformer = (statement, _sql, _fiber, span) =>
        Deferred.succeed(queuedSpan, span).pipe(Effect.as(statement));
      const queued = yield* countEntries(sql).pipe(
        Effect.provideService(Statement.CurrentTransformer, observeQueued),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
        SqliteClient.readOnly,
        (effect) => Effect.forkChild(effect, { startImmediately: true }),
      );
      // Masked read-only work keeps its cancellation pending and still runs once a reader frees up.
      let maskedRan = 0;
      const maskedRuns = yield* Effect.forEach(
        [
          Effect.scoped(
            Effect.flatMap(sql.reserve, (connection) =>
              connection.executeUnprepared("SELECT 1", [], undefined),
            ),
          ).pipe(Effect.asVoid),
          sql.withTransaction(countEntries(sql)).pipe(Effect.asVoid),
        ],
        (effect) =>
          effect.pipe(
            Effect.andThen(Effect.sync(() => maskedRan++)),
            Effect.uninterruptible,
            SqliteClient.readOnly,
            (masked) => Effect.forkChild(masked, { startImmediately: true }),
          ),
      );
      const interrupting = yield* Effect.forEach(maskedRuns, (fiber) =>
        Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(holders[1]!.release, undefined);
      yield* Fiber.join(holders[1]!.fiber);
      // Pinned to the first reader it saw, this read would wait for that reader's transaction.
      assert.equal(yield* Fiber.join(queued), 1);
      assert.equal((yield* Deferred.await(queuedSpan)).attributes.get("db.lock_wait_ms"), 1000);
      for (const { fiber, release } of [holders[0]!, holders[2]!, holders[3]!]) {
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
      }
      yield* Effect.forEach(interrupting, Fiber.join);
      assert.equal(maskedRan, 2);
    }),
  ),
);

// regression: #19226 read-only transactions run on the separate reader connection
it.effect("rejects a write in a read-only transaction", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(sql`INSERT INTO entries VALUES ('blocked')`)
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps the reader read-only even if a statement turns query_only off", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`PRAGMA query_only = OFF`;
            yield* sql`INSERT INTO entries VALUES ('blocked')`;
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps read-only work inside a write transaction on the writer", () =>
  withReaderClient((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO entries VALUES ('uncommitted')`;
        const count = yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
        assert.equal(count, 2);
      }),
    ),
  ),
);

const writerWorkers = () => startedWorkers.filter((entry) => !checkpointWorkers.includes(entry));

const connectionPragmas = (sql: SqlClient.SqlClient) =>
  Effect.forEach(
    [
      "busy_timeout",
      "cache_size",
      "foreign_keys",
      "journal_size_limit",
      "synchronous",
      "temp_store",
      "wal_autocheckpoint",
    ],
    (name) => sql.unsafe(`PRAGMA ${name}`).values,
  );

it.effect("writes again after the writer stops, with the caller's pragmas intact", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Node turns foreign keys on by default, so only OFF shows that the setting was restored.
      yield* sql`PRAGMA foreign_keys(OFF)`;
      yield* sql.withTransaction(sql`PRAGMA foreign_keys = ON`);
      yield* sql`PRAGMA cache_size = -1234`;
      yield* sql`PRAGMA synchronous = NORMAL;`;
      yield* sql`PRAGMA temp_store = MEMORY`;
      yield* sql`PRAGMA journal_size_limit = 4096`;
      // Replaying these out of order would restore the first value.
      yield* sql`PRAGMA main.cache_size = -4321`;
      yield* sql`PRAGMA busy_timeout = 1000`;
      yield* sql`PRAGMA busy_timeout = 2000`;
      yield* sql`PRAGMA user_version = 7`;
      yield* sql`CREATE TABLE after_stop(name TEXT NOT NULL)`;
      const before = yield* connectionPragmas(sql);
      assert.deepEqual(before, [[[2000]], [[-4321]], [[0]], [[4096]], [[1]], [[2]], [[20_000]]]);

      const startedBefore = startedWorkers.length;
      yield* Effect.promise(() => writerWorkers().at(-1)!.terminate());
      yield* sql`INSERT INTO after_stop VALUES ('saved')`;
      assert.equal(startedWorkers.length, startedBefore + 1);
      assert.deepEqual(yield* sql`SELECT name FROM after_stop`, [{ name: "saved" }]);
      assert.deepEqual(yield* connectionPragmas(sql), before);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("restores quoted and commented pragmas on a replacement writer", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`PRAGMA "foreign_keys"=OFF`);
      yield* sql.unsafe("PRAGMA`busy_timeout`(1000)");
      yield* sql.unsafe("-- PRAGMA cache_size = 1\n /* it's * a */ PRAGMA cache_size = -1234");
      yield* sql.unsafe(`PRAGMA "main" . [cache_size] /* KiB */ = -4321`);
      yield* sql.unsafe("PRAGMA/**/'journal_size_limit' -- bytes\n = 4096");
      yield* sql.unsafe("/**/PRAGMA [synchronous] = NORMAL");
      yield* sql.unsafe("/* PRAGMA temp_store = FILE */ PRAGMA temp_store = MEMORY");
      const before = yield* connectionPragmas(sql);
      assert.deepEqual(before, [[[1000]], [[-4321]], [[0]], [[4096]], [[1]], [[2]], [[20_000]]]);
      // A long comment run before another statement must not stall the matcher.
      yield* sql.unsafe(`${"/* - */ -- *\n".repeat(200)}CREATE TABLE commented(id INTEGER)`);

      yield* Effect.promise(() => writerWorkers().at(-1)!.terminate());
      assert.deepEqual(yield* connectionPragmas(sql), before);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("runs writes queued behind a write that stopped the writer on its replacement", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE after_stop(name TEXT NOT NULL)`;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(release);
            yield* Effect.promise(() => writerWorkers().at(-1)!.terminate());
            yield* sql`INSERT INTO after_stop VALUES ('lost')`;
          }),
        )
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(held);
      const insert = (name: string) => sql`INSERT INTO after_stop VALUES (${name})`;
      const queued = yield* Effect.forEach(
        [insert("statement"), sql.withTransaction(insert("transaction"))],
        (write) => Effect.forkChild(write, { startImmediately: true }),
      );
      // Let each write get as far as the lock while the first writer is still running.
      yield* eventLoopTurn;
      yield* Deferred.succeed(release, undefined);
      assert.include(String(yield* Fiber.join(holder)), "Database writer exited");
      yield* Fiber.joinAll(queued);
      assert.deepEqual(yield* sql`SELECT name FROM after_stop ORDER BY rowid`.values, [
        ["statement"],
        ["transaction"],
      ]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("fails a write transaction whose writer stops, then writes on a new writer", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE after_stop(name TEXT NOT NULL)`;
      // A transaction must not carry on outside itself on the replacement.
      const exit = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO after_stop VALUES ('before the stop')`;
            yield* Effect.promise(() => writerWorkers().at(-1)!.terminate());
            yield* sql`INSERT INTO after_stop VALUES ('after the stop')`;
          }),
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.hasFails(exit), String(exit));
      assert.isFalse(Exit.hasDies(exit), String(exit));
      assert.include(String(exit), "Database writer exited");

      yield* sql.withTransaction(sql`INSERT INTO after_stop VALUES ('next')`);
      assert.deepEqual(yield* sql`SELECT name FROM after_stop`, [{ name: "next" }]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { when: "before COMMIT reaches SQLite", applied: false, names: ["next"] },
  { when: "after COMMIT is applied", applied: true, names: ["uncertain", "next"] },
])("fails without retrying when the writer stops $when", ({ applied, names }) =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE after_stop(name TEXT NOT NULL)`;
      const worker = writerWorkers().at(-1)!;
      const post = worker.postMessage.bind(worker);
      const emit = worker.emit.bind(worker);
      let commitId: number | undefined;
      using _post = vi.spyOn(worker, "postMessage").mockImplementation((message) => {
        if (message.sql !== "COMMIT") return post(message);
        commitId = message.id;
        if (applied) post(message);
        else void worker.terminate();
      });
      // Losing the reply stands in for a writer that dies between the commit and its answer.
      using _emit = vi.spyOn(worker, "emit").mockImplementation((event, ...args: Array<any>) => {
        if (event !== "message" || commitId === undefined || args[0].id !== commitId) {
          return emit(event, ...args);
        }
        void worker.terminate();
        return true;
      });
      const exit = yield* sql
        .withTransaction(sql`INSERT INTO after_stop VALUES ('uncertain')`)
        .pipe(Effect.exit);
      assert.isDefined(commitId);
      assert.isTrue(Exit.hasFails(exit), String(exit));
      assert.isFalse(Exit.hasDies(exit), String(exit));
      assert.include(String(exit), "Database writer exited");

      yield* sql.withTransaction(sql`INSERT INTO after_stop VALUES ('next')`);
      assert.deepEqual(
        yield* sql`SELECT name FROM after_stop ORDER BY rowid`.values,
        names.map((name) => [name]),
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("does not start a writer after the client closes", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    const sql = yield* SqlClient.SqlClient.pipe(
      Effect.provide(SqliteClient.layer({ filename, writerWorker: true })),
    );
    const startedBefore = startedWorkers.length;
    const error = yield* sql`UPDATE counters SET value = 1`.pipe(Effect.flip);
    assert.include(String(error.reason.cause), "Database writer is closed");
    assert.equal(startedWorkers.length, startedBefore);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "clears a transaction whose COMMIT failed before the next one (worker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const { filename } = yield* makeTempDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* sql`CREATE TABLE children(
          parent INTEGER REFERENCES counters(id) DEFERRABLE INITIALLY DEFERRED
        )`;
        const exit = yield* sql
          .withTransaction(sql`INSERT INTO children VALUES (99)`)
          .pipe(Effect.exit);
        assert.isTrue(Exit.hasFails(exit), String(exit));
        assert.isFalse(Exit.hasDies(exit), String(exit));
        yield* sql.withTransaction(sql`INSERT INTO children VALUES (1)`);
        assert.deepEqual(yield* sql`SELECT parent FROM children`.values, [[1]]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "fails with the statement error when SQLite already rolled the transaction back (worker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const { filename } = yield* makeTempDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // ON CONFLICT ROLLBACK ends the transaction inside SQLite, as SQLITE_FULL and SQLITE_IOERR do.
        yield* sql`CREATE TABLE self_ending(name TEXT UNIQUE ON CONFLICT ROLLBACK)`;
        yield* sql`INSERT INTO self_ending VALUES ('taken')`;
        const duplicate = sql`INSERT INTO self_ending VALUES ('taken')`;
        const exit = yield* sql.withTransaction(duplicate).pipe(Effect.exit);
        assert.isTrue(Exit.hasFails(exit), String(exit));
        assert.isFalse(Exit.hasDies(exit), String(exit));

        // The enclosing transaction is gone too, so a savepoint rollback must not hide that.
        const nested = yield* sql
          .withTransaction(
            sql
              .withTransaction(duplicate)
              .pipe(Effect.ignore, Effect.andThen(sql`INSERT INTO self_ending VALUES ('outside')`)),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.hasDies(nested), String(nested));
        assert.deepEqual(yield* sql`SELECT name FROM self_ending`.values, [["taken"]]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "reports a full database instead of its moot rollback (worker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const { filename } = yield* makeTempDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE blobs(value BLOB)`;
        yield* sql`PRAGMA max_page_count = 20`;
        const exit = yield* sql
          .withTransaction(
            Effect.forEach(
              Array.from({ length: 100 }),
              () => sql`INSERT INTO blobs VALUES (randomblob(4000))`,
            ),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.hasFails(exit), String(exit));
        assert.isFalse(Exit.hasDies(exit), String(exit));
        assert.include(String(exit), "database or disk is full");
        yield* sql.withTransaction(sql`INSERT INTO blobs VALUES (randomblob(1))`);
        assert.deepEqual(yield* sql`SELECT COUNT(*) FROM blobs`.values, [[1]]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "commits nothing after a caught full database ends the outer transaction (worker=%s)",
  (writerWorker) =>
    Effect.gen(function* () {
      const { filename } = yield* makeTempDatabase;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE blobs(value BLOB)`;
        yield* sql`PRAGMA max_page_count = 20`;
        const job = (bytes: number) =>
          sql.withTransaction(sql`INSERT INTO blobs VALUES (randomblob(${bytes}))`);
        const jobs: Array<Exit.Exit<unknown, unknown>> = [];
        const outer = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              for (const bytes of [100, 200_000, 150]) {
                jobs.push(yield* job(bytes).pipe(Effect.exit));
              }
              // Outside a savepoint, and one that never reaches SQLite, are refused alike.
              jobs.push(yield* sql`SELECT 1`.pipe(Effect.exit));
              jobs.push(yield* sql.withTransaction(Effect.void).pipe(Effect.exit));
            }),
          )
          .pipe(Effect.exit);
        assert.deepEqual(jobs.map(Exit.isSuccess), [true, false, false, false, false]);
        for (const exit of [...jobs.slice(1), outer]) {
          assert.include(
            String(exit),
            "SQLite already rolled back this transaction: database or disk is full",
          );
        }
        assert.isTrue(Exit.hasFails(outer), String(outer));
        assert.isFalse(Exit.hasDies(outer), String(outer));
        assert.deepEqual(yield* sql`SELECT length(value) FROM blobs`.values, []);

        yield* sql.withTransaction(Effect.andThen(job(100), job(150)));
        assert.deepEqual(yield* sql`SELECT length(value) FROM blobs`.values, [[100], [150]]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a statement queued on the worker before the transaction ended", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE blobs(value BLOB)`;
      yield* sql`PRAGMA max_page_count = 20`;
      const outer = yield* sql
        .withTransaction(
          Effect.forEach(
            [200_000, 150],
            (bytes) => sql`INSERT INTO blobs VALUES (randomblob(${bytes}))`.pipe(Effect.exit),
            { concurrency: "unbounded" },
          ),
        )
        .pipe(Effect.exit);
      assert.isTrue(Exit.hasFails(outer), String(outer));
      assert.deepEqual(yield* sql`SELECT length(value) FROM blobs`.values, []);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("fails a read-only transaction whose reader stops, then starts a new reader", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const startedBefore = startedWorkers.length;
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
            return yield* countEntries(sql);
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "Database reader exited");
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 2);
    }),
  ),
);

const withFileClient = <A, E>(
  setup: (
    sql: SqlClient.SqlClient,
    filename: string,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-off-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      return yield* setup(yield* SqlClient.SqlClient, filename);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("uses the writer when the reader cannot open the database", () =>
  withFileClient((sql, filename) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      yield* (yield* FileSystem.FileSystem).remove(filename);
      const startedBefore = startedWorkers.length;

      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);

      // A read beside an open read transaction must not start a worker on the next slot.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          countEntries(sql).pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(SqliteClient.readOnly, Effect.forkChild);
      yield* Deferred.await(held);
      const other = yield* countEntries(sql).pipe(SqliteClient.readOnly, (effect) =>
        Effect.forkChild(effect, { startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      assert.equal(yield* Fiber.join(other), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);
    }),
  ),
);

const withLogLines = <A, E, R>(
  use: (lines: Queue.Queue<ReadonlyArray<unknown>>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const lines = yield* Queue.unbounded<ReadonlyArray<unknown>>();
    const logger = Logger.make(({ logLevel, message }) => {
      Queue.offerUnsafe(lines, [logLevel, ...(message as ReadonlyArray<unknown>)]);
    });
    return yield* use(lines).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  });

const readConnection = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const spans: Array<Tracer.Span> = [];
    const observe: Statement.Transformer = (statement, _sql, _fiber, span) =>
      Effect.sync(() => {
        spans.push(span);
        return statement;
      });
    const count = yield* countEntries(sql).pipe(
      SqliteClient.readOnly,
      Effect.provideService(Statement.CurrentTransformer, observe),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
    return { count, connection: spans.map((span) => span.attributes.get("db.connection")) };
  });

const withWorkers = <A, E, R>(
  mode: { readonly failWith?: string; readonly silent?: boolean },
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      failingWorkers.message = mode.failWith;
      silentWorkers.on = mode.silent ?? false;
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        failingWorkers.message = undefined;
        silentWorkers.on = false;
      }),
  );

const unavailableWarning = "SQLite reader worker unavailable; reads use the writer";

const notWal = "database uses journal_mode delete, not wal";

it.effect.each([
  {
    failure: "a crash",
    workers: { failWith: "reader start failed" },
    startup: Duration.zero,
    reason: "Database reader failed: reader start failed",
  },
  {
    failure: "a startup timeout",
    workers: { silent: true },
    startup: Duration.seconds(10),
    reason: "Database reader did not open the database within 10000 ms",
  },
])(
  "reads on the writer after $failure until a retry starts the reader again",
  ({ workers, startup, reason }) =>
    withLogLines((lines) =>
      withReaderClient((sql) =>
        Effect.gen(function* () {
          const failed = yield* withWorkers(
            workers,
            Effect.gen(function* () {
              const read = yield* Effect.forkChild(readConnection(sql), {
                startImmediately: true,
              });
              yield* TestClock.adjust(startup);
              return yield* Fiber.join(read);
            }),
          );
          assert.deepEqual(failed, { count: 1, connection: ["writer"] });
          const startedBefore = startedWorkers.length;
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["writer"] });
          assert.equal(startedWorkers.length, startedBefore);
          assert.deepEqual(yield* Queue.take(lines), ["Warn", unavailableWarning, { reason }]);

          yield* TestClock.adjust("1 second");
          assert.equal(startedWorkers.length, startedBefore + 1);
          assert.deepEqual(yield* Queue.take(lines), [
            "Info",
            "SQLite reader worker available again; reads use the reader workers",
          ]);
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["reader"] });
          assert.equal(Queue.sizeUnsafe(lines), 0);
        }),
      ),
    ),
);

it.effect("backs off a reader that never starts without logging each retry", () =>
  withLogLines((lines) =>
    withReaderClient((sql) =>
      withWorkers(
        { silent: true },
        Effect.gen(function* () {
          const read = yield* Effect.forkChild(readConnection(sql), { startImmediately: true });
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Fiber.join(read), { count: 1, connection: ["writer"] });

          const startedBefore = startedWorkers.length;
          // Each retry waits 10 s for startup; the gaps between them double from 1 s up to a minute.
          yield* TestClock.adjust("10 minutes");
          assert.equal(startedWorkers.length - startedBefore, 12);
          assert.equal(Queue.sizeUnsafe(lines), 1);
        }),
      ),
    ),
  ),
);

it.effect.each([
  { phase: "the retry waits", beforeClose: Duration.zero, retries: 0 },
  { phase: "a retried reader starts", beforeClose: Duration.seconds(1), retries: 1 },
])("stops retrying the reader when the client closes while $phase", ({ beforeClose, retries }) =>
  withWorkers(
    { silent: true },
    Effect.gen(function* () {
      const startedAtClose = yield* withReaderClient((sql) =>
        Effect.gen(function* () {
          const read = yield* Effect.forkChild(readConnection(sql), { startImmediately: true });
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Fiber.join(read), { count: 1, connection: ["writer"] });

          const startedBefore = startedWorkers.length;
          yield* TestClock.adjust(beforeClose);
          assert.equal(startedWorkers.length - startedBefore, retries);
          return startedWorkers.length;
        }),
      );
      yield* TestClock.adjust("10 minutes");
      assert.equal(startedWorkers.length, startedAtClose);
    }),
  ),
);

it.effect.each([
  {
    when: "the database is not in WAL mode",
    journalMode: "DELETE",
    workers: {},
    starts: 1,
    logged: [["Warn", unavailableWarning, { reason: notWal }]],
  },
  {
    when: "a retry finds the database out of WAL mode",
    journalMode: "WAL",
    workers: { failWith: "reader start failed" },
    starts: 2,
    logged: [
      ["Warn", unavailableWarning, { reason: "Database reader failed: reader start failed" }],
      [
        "Info",
        "SQLite reader worker retries stopped permanently; reads use the writer",
        { reason: notWal },
      ],
    ],
  },
])(
  "keeps readers off without further retries when $when",
  ({ journalMode, workers, starts, logged }) =>
    withLogLines((lines) =>
      withFileClient((sql) =>
        Effect.gen(function* () {
          yield* sql.unsafe(`PRAGMA journal_mode = ${journalMode}`);
          yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO entries VALUES ('kept')`;
          const startedBefore = startedWorkers.length;

          const failed = yield* withWorkers(workers, readConnection(sql));
          assert.deepEqual(failed, { count: 1, connection: ["writer"] });
          yield* sql`PRAGMA journal_mode = DELETE`;
          yield* TestClock.adjust("1 second");
          yield* Effect.promise(() => workerExits.get(startedWorkers.at(-1)!)!);
          yield* TestClock.adjust("1 hour");
          assert.deepEqual(yield* readConnection(sql), { count: 1, connection: ["writer"] });
          assert.equal(startedWorkers.length, startedBefore + starts);
          assert.deepEqual(yield* Queue.clear(lines), logged);
        }),
      ),
    ),
);

it.effect("fails with a typed SqlError when the database file is not SQLite", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-notadb-" });
    const filename = path.join(directory, "state.sqlite");
    yield* fs.writeFileString(filename, "not a db\n");

    const exit = yield* Layer.build(SqliteClient.layer({ filename, writerWorker: true })).pipe(
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) assert.isTrue(SqlError.isSqlError(Cause.squash(exit.cause)));
    if (Exit.isFailure(exit)) assert.isFalse(Cause.hasDies(exit.cause));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finishes masked database cleanup after its caller is interrupted", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE cleanup_writes(value INTEGER PRIMARY KEY)`;
    const entered = yield* Deferred.make<void>();
    const work = yield* Effect.forkChild(
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO cleanup_writes VALUES (1)`;
            yield* sql.withTransaction(sql`INSERT INTO cleanup_writes VALUES (2)`);
          }),
        ),
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(work);
    assert.deepEqual(yield* sql`SELECT value FROM cleanup_writes ORDER BY value`.values, [
      [1],
      [2],
    ]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

// oxlint-disable-next-line hobotnica/no-real-time-wait-in-tests -- a zero-delay macrotask boundary that lets the worker's queued messages land, not a wait for time
const eventLoopTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

it.effect.each([
  { reservation: false, masked: false },
  { reservation: false, masked: true },
  { reservation: true, masked: false },
  { reservation: true, masked: true },
])(
  "preserves caller cancellation while waiting (reservation=$reservation, masked=$masked)",
  ({ reservation, masked }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE entries(value INTEGER)`;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(held);
      const entered = yield* Deferred.make<void>();
      const body = sql`INSERT INTO entries VALUES (1)`.pipe(
        Effect.andThen(Deferred.succeed(entered, undefined)),
      );
      const acquire = reservation
        ? Effect.scoped(
            Effect.gen(function* () {
              const connection = yield* sql.reserve;
              yield* connection.executeUnprepared("INSERT INTO entries VALUES (1)", [], undefined);
              yield* Deferred.succeed(entered, undefined);
            }),
          )
        : sql.withTransaction(body);
      const waiter = yield* Effect.forkChild(masked ? Effect.uninterruptible(acquire) : acquire, {
        startImmediately: true,
      });
      const cancelled = yield* Effect.forkChild(Fiber.interrupt(waiter), {
        startImmediately: true,
      });
      yield* Effect.gen(function* () {
        yield* eventLoopTurn;
        assert.equal(cancelled.pollUnsafe() !== undefined, !masked);
        assert.isFalse(yield* Deferred.isDone(entered));
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(holder);
      yield* Fiber.join(cancelled);
      assert.equal(yield* Deferred.isDone(entered), masked);
      yield* sql.withTransaction(sql`INSERT INTO entries VALUES (2)`);
      assert.deepEqual(
        yield* sql`SELECT value FROM entries ORDER BY value`.values,
        masked ? [[1], [2]] : [[2]],
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("batches checkpoints to 4000 frames or 30 s, with the writer as a late backstop", () =>
  Effect.gen(function* () {
    const { filename } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(checkpointWorkerData.at(-1), { filename, frames: 4_000, maxAgeMs: 30_000 });
      assert.deepEqual(yield* sql`PRAGMA wal_autocheckpoint`.values, [[20_000]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

interface CheckpointState {
  readonly log: number;
  readonly checkpointed: number;
}

// Queues every frame count the checkpoint worker reports until the scope closes.
const checkpointStates = Effect.gen(function* () {
  const worker = checkpointWorkers.at(-1)!;
  const states = yield* Queue.unbounded<CheckpointState>();
  const onMessage = ({ type, log, checkpointed }: CheckpointState & { type: string }) => {
    if (type === "checked") Queue.offerUnsafe(states, { log, checkpointed });
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => worker.on("message", onMessage)),
    () => Effect.sync(() => worker.off("message", onMessage)),
  );
  return states;
});

it.effect("drains a small WAL after a reader releases frame zero without another write", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    other.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN; SELECT * FROM counters");
    yield* fakeCheckpointNotifications;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const states = yield* checkpointStates;
      yield* sql`UPDATE counters SET value = 1`;
      // Release one writer notification. Only the worker's own timer can produce later replies.
      vi.advanceTimersByTime(50);
      assert.deepEqual(yield* Queue.take(states), { log: 1, checkpointed: 0 });
      assert.deepEqual(yield* Queue.take(states), { log: 1, checkpointed: 0 });
      other.exec("COMMIT");
      let state = yield* Queue.take(states);
      while (state.checkpointed === 0) state = yield* Queue.take(states);
      assert.deepEqual(state, { log: 1, checkpointed: 1 });
    }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("checkpoints at the frame threshold without spinning after a pinned attempt", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    other.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    yield* fakeCheckpointNotifications;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        checkpointWorkerOverrides.frames = 4;
        checkpointWorkerOverrides.maxAgeMs = 60_000;
      }),
      () =>
        Effect.sync(() => {
          checkpointWorkerOverrides.frames = undefined;
          checkpointWorkerOverrides.maxAgeMs = undefined;
        }),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const states = yield* checkpointStates;
      const writeThenCheck = (...values: ReadonlyArray<number>) =>
        Effect.gen(function* () {
          for (const value of values) yield* sql`UPDATE counters SET value = ${value}`;
          vi.advanceTimersByTime(50);
          return yield* Queue.take(states);
        });
      for (const value of [1, 2, 3]) {
        assert.deepEqual(yield* writeThenCheck(value), { log: value, checkpointed: 0 });
      }
      assert.deepEqual(yield* writeThenCheck(4), { log: 4, checkpointed: 4 });

      // The pinned attempt at 4 frames makes no progress.
      other.exec("BEGIN; SELECT * FROM counters");
      assert.deepEqual(yield* writeThenCheck(5, 6, 7, 8), { log: 4, checkpointed: 0 });
      // The reader is gone, so any attempt would now succeed: these writes did not make one.
      other.exec("COMMIT");
      assert.deepEqual(yield* writeThenCheck(9, 10, 11), { log: 7, checkpointed: 0 });
      assert.deepEqual(yield* writeThenCheck(12), { log: 8, checkpointed: 8 });
    }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps writes moving while an outside reader pins the WAL, then trims the WAL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-pinned-wal-" });
    const filename = path.join(directory, "state.sqlite");
    // Stands in for `sqlite3 statev2.sqlite` or a backup script reading the database.
    const outside = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
      (db) =>
        Effect.sync(() => {
          if (db.isTransaction) db.exec("COMMIT");
          db.close();
        }),
    );
    outside.exec("PRAGMA journal_mode = WAL; CREATE TABLE blobs(data BLOB NOT NULL)");
    const walSize = fs.stat(`${filename}-wal`).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orDie,
    );
    const limit = 8 * 1024 * 1024;
    const payload = new Uint8Array(1024 * 1024).fill(7);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${limit}`);
      yield* sql`INSERT INTO blobs VALUES (${payload})`;
      outside.exec("BEGIN");
      outside.prepare("SELECT COUNT(*) FROM blobs").get();
      for (let write = 0; write < 24; write++) yield* sql`INSERT INTO blobs VALUES (${payload})`;
      assert.isAbove(yield* walSize, limit);
      outside.exec("COMMIT");
      const checkpointer = checkpointWorkers.at(-1)!;
      const caughtUp = Effect.callback<void>((resume) => {
        const onMessage = (message: { type?: unknown; log?: unknown; checkpointed?: unknown }) => {
          if (
            message?.type === "checked" &&
            typeof message.log === "number" &&
            message.log > 0 &&
            message.log === message.checkpointed
          ) {
            resume(Effect.void);
          }
        };
        checkpointer.on("message", onMessage);
        checkpointer.ref();
        return Effect.sync(() => {
          checkpointer.off("message", onMessage);
          checkpointer.unref();
        });
      });
      // The worker checkpoints the released frames; the next write restarts the WAL at the limit.
      yield* Effect.all([caughtUp, sql`DELETE FROM blobs WHERE rowid = 1`], { concurrency: 2 });
      yield* sql`DELETE FROM blobs WHERE rowid = 2`;
      assert.isAtMost(yield* walSize, limit);
      assert.deepEqual(yield* sql`SELECT COUNT(*) FROM blobs`.values, [[23]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, writerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const serializeTemplate = (create: (db: NodeSqlite.DatabaseSync) => void): Uint8Array => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  try {
    create(db);
    return db.serialize();
  } finally {
    db.close();
  }
};

it.effect("restores a serialized in-memory database and reuses prepared statements", () =>
  Effect.gen(function* () {
    const initialBytes = serializeTemplate((db) => {
      db.exec("CREATE TABLE items(value TEXT NOT NULL); INSERT INTO items VALUES ('template')");
    });

    const program = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`SELECT value FROM items`, [{ value: "template" }]);
      assert.deepEqual(yield* sql`SELECT value FROM items`, [{ value: "template" }]);
      yield* sql`INSERT INTO items VALUES ('written')`;
      assert.deepEqual(yield* sql`SELECT value FROM items ORDER BY rowid`, [
        { value: "template" },
        { value: "written" },
      ]);
      yield* sql.withTransaction(sql`INSERT INTO items VALUES ('transaction')`);
      assert.deepEqual(yield* sql`SELECT COUNT(*) AS count FROM items`, [{ count: 3 }]);
    });

    yield* program.pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:", initialBytes })));
    yield* program.pipe(
      Effect.provide(
        SqliteClient.layer({
          filename: ":memory:",
          initialBytes,
          readerWorker: true,
          writerWorker: true,
        }),
      ),
    );
    const workersBefore = startedWorkers.length;
    const readonlyExit = yield* Layer.build(
      SqliteClient.layer({ filename: ":memory:", initialBytes, readonly: true }),
    ).pipe(Effect.scoped, Effect.exit);
    assert.isTrue(Exit.isFailure(readonlyExit));
    if (Exit.isFailure(readonlyExit)) {
      const error = Cause.squash(readonlyExit.cause);
      assert.isTrue(SqlError.isSqlError(error));
      if (SqlError.isSqlError(error)) assert.include(error.message, "readonly");
      assert.isFalse(Cause.hasDies(readonlyExit.cause));
    }
    assert.equal(startedWorkers.length, workersBefore);
  }),
);

it.effect("rejects initialBytes for a file-backed database (including worker mode)", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const cases = [
      { filename: path.join(dir, "direct.sqlite") },
      { filename: path.join(dir, "worker.sqlite"), writerWorker: true, readerWorker: true },
    ] as const;

    for (const config of cases) {
      const workersBefore = startedWorkers.length;
      const exit = yield* Layer.build(
        SqliteClient.layer({ ...config, initialBytes: new Uint8Array([1, 2, 3]) }),
      ).pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        assert.isTrue(SqlError.isSqlError(error));
        if (SqlError.isSqlError(error)) assert.include(error.message, "initialBytes");
        assert.isFalse(Cause.hasDies(exit.cause));
      }
      assert.equal(startedWorkers.length, workersBefore);
      assert.isFalse(yield* fs.exists(config.filename));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

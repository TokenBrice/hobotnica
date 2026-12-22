import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { forkParked } from "../serverActivation.ts";

// Reclaim ~32 MiB/pass on 4 KiB pages while yielding between ~1 MiB transactions.
const RECLAIM_PAGES_PER_PASS = 8192;
const RECLAIM_PAGES_PER_TRANSACTION = 256;
const COMPACTION_INTERVAL = Duration.minutes(30);

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Return free pages to the filesystem on databases with incremental auto_vacuum. */
    readonly reclaim: Effect.Effect<void>;
  }
>()("hobotnica/persistence/DatabaseStorage") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // Only VACUUM changes this, and doctor refuses to VACUUM while a server has the database open.
  let incrementalVacuum: boolean | undefined;
  const readIncrementalVacuum = Effect.suspend(() =>
    incrementalVacuum !== undefined
      ? Effect.succeed(incrementalVacuum)
      : Effect.gen(function* () {
          const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
          incrementalVacuum = (mode[0]?.auto_vacuum ?? 0) === 2;
          return incrementalVacuum;
        }),
  ).pipe(NodeSqliteClient.readOnly);
  const reclaim = Effect.suspend(() => {
    let page = 0;
    // The driver steps once per statement and incremental_vacuum frees one page per step, so a
    // transaction is what spares each page its own commit.
    const reclaimBatch = Effect.gen(function* () {
      const free = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
      const pages = Math.min(
        free[0]?.freelist_count ?? 0,
        RECLAIM_PAGES_PER_TRANSACTION,
        RECLAIM_PAGES_PER_PASS - page,
      );
      for (let step = 0; step < pages; step++) yield* sql`PRAGMA incremental_vacuum(1)`;
      return pages;
    });
    return Effect.gen(function* () {
      if (!(yield* readIncrementalVacuum)) return;
      while (page < RECLAIM_PAGES_PER_PASS) {
        const pages = yield* sql.withTransaction(reclaimBatch);
        if (pages === 0) break;
        page += pages;
        // Other writers take the connection between batches.
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.ensuring(Effect.suspend(() => Effect.annotateCurrentSpan("db.reclaimed_pages", page))),
      Effect.catch((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
      // The pass owns the span; tracing each page's two PRAGMAs floods the server trace.
      Effect.withTracerEnabled(false),
      Effect.withSpan("DatabaseStorage.reclaim"),
    );
  });

  // Even a pass that deletes nothing scans the event store. Persist completion
  // so restarting does not trigger another scan before the compaction interval.
  // Versioned: a stamp from before passes purged deleted threads must not delay the first purge.
  const compactedAtPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
  const compact = Effect.gen(function* () {
    let sliceStarted = yield* Clock.monotonicTimeNanos;
    const betweenPages = Effect.gen(function* () {
      const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
      if (elapsed < 25_000_000n) return;
      // Keep background maintenance at 10% duty, including pages that exceed the budget.
      yield* Effect.sleep((Number(elapsed) / 1_000_000) * 9);
      sliceStarted = yield* Clock.monotonicTimeNanos;
    });
    const result = yield* maintenance.pruneEventStore(betweenPages);
    const completedAt = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(compactedAtPath, String(completedAt)).pipe(Effect.ignore);
    if (
      result.deletedEventCount > 0 ||
      result.deletedReceiptCount > 0 ||
      result.purgedRowCount > 0 ||
      (result.compactedRowCount ?? 0) > 0
    ) {
      yield* Effect.logInfo("Compacted orchestration history", result);
    }
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Orchestration history compaction failed", { cause }),
    ),
  );
  const lastCompactedAt = yield* fs.readFileString(compactedAtPath).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => Number.NaN),
  );
  const intervalMs = Duration.toMillis(COMPACTION_INTERVAL);
  const untilDueMs = Number.isFinite(lastCompactedAt)
    ? lastCompactedAt + intervalMs - (yield* Clock.currentTimeMillis)
    : 0;
  const firstCompactionDelay = Duration.millis(
    Math.min(intervalMs, Math.max(Duration.toMillis(Duration.minutes(1)), untilDueMs)),
  );

  yield* forkParked(
    Effect.sleep(firstCompactionDelay).pipe(
      Effect.andThen(compact.pipe(Effect.repeat(Schedule.spaced(COMPACTION_INTERVAL)))),
    ),
  );
  yield* forkParked(
    Effect.sleep("1 minute").pipe(
      Effect.andThen(reclaim.pipe(Effect.repeat(Schedule.spaced("1 minute")))),
    ),
  );

  return DatabaseStorage.of({ reclaim });
});

export const layer = Layer.effect(DatabaseStorage, make);

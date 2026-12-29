import { DATABASE_COMPACTION_RECOMMENDED_BYTES } from "@hobotnica/contracts";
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
import { WAL_SIZE_LIMIT_BYTES } from "./Sqlite.ts";

// Routine passes cap at ~32 MiB on 4 KiB pages. Large backlogs drain until caught up.
export const RECLAIM_PAGES_PER_PASS = 8192;
const RECLAIM_MIN_BATCH_SIZE = 4;
const RECLAIM_MAX_BATCH_SIZE = 64;
const RECLAIM_BATCH_TARGET_MS = 4;
const RECLAIM_PASS_BUDGET_NANOS = 1_000_000_000n;
const RECLAIM_MAX_INTERVAL_MINUTES = 4;
const COMPACTION_INTERVAL = Duration.minutes(30);

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Return free pages to the filesystem on databases with incremental auto_vacuum. */
    readonly reclaim: Effect.Effect<void>;
  }
>()("hobotnica/persistence/DatabaseStorage") {}

const make = Effect.fnUntraced(function* (reclaimPagesPerPass: number) {
  const sql = yield* SqlClient.SqlClient;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // Only VACUUM changes this, and doctor refuses to VACUUM while a server has the database open.
  let layout: { readonly incremental: boolean; readonly pageSize: number } | undefined;
  const readLayout = Effect.gen(function* () {
    if (layout !== undefined) return layout;
    const mode = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
    const size = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
    layout = { incremental: mode[0]?.auto_vacuum === 2, pageSize: size[0]?.page_size ?? 0 };
    return layout;
  }).pipe(NodeSqliteClient.readOnly);
  // SQLite puts the WAL beside the resolved file, even when the configured path is a symlink.
  const databasePath = yield* Effect.cached(
    fs.realPath(config.dbPath).pipe(Effect.orElseSucceed(() => config.dbPath)),
  );
  const walOverLimit = databasePath.pipe(
    Effect.flatMap((file) => fs.stat(`${file}-wal`)),
    Effect.map((wal) => Number(wal.size) > WAL_SIZE_LIMIT_BYTES),
    Effect.orElseSucceed(() => false),
  );

  const reclaimPass = Effect.suspend(() => {
    let reclaimed = 0;
    let heldMs = 0;
    let batchSize = RECLAIM_MIN_BATCH_SIZE;
    // Exclude queueing time from the measurement. Release the writer before resting.
    const reclaimBatch = Effect.fnUntraced(function* (pages: number) {
      const writer = yield* sql.reserve;
      const startedAt = yield* Clock.monotonicTimeNanos;
      const freed = yield* writer
        .execute(`PRAGMA incremental_vacuum(${pages})`, [], undefined)
        .pipe(
          Effect.map((rows) => rows.length),
          Effect.uninterruptible,
        );
      heldMs = Number((yield* Clock.monotonicTimeNanos) - startedAt) / 1_000_000;
      return freed;
    }, Effect.scoped);
    return Effect.gen(function* () {
      const { incremental, pageSize } = yield* readLayout;
      if (!incremental) return false;
      const pages = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
      const free = pages[0]?.freelist_count ?? 0;
      const backlog = free * pageSize >= DATABASE_COMPACTION_RECOMMENDED_BYTES;
      const limit = backlog ? free : Math.min(free, reclaimPagesPerPass);
      const startedAt = yield* Clock.monotonicTimeNanos;
      let walCheckedAt: bigint | undefined;
      while (reclaimed < limit) {
        if (reclaimed > 0) {
          // Leave about three quarters of the writer's time to foreground work.
          yield* heldMs === 0 ? Effect.yieldNow : Effect.sleep(Math.max(2, heldMs * 3));
        }
        const now = yield* Clock.monotonicTimeNanos;
        if (!backlog && now - startedAt >= RECLAIM_PASS_BUDGET_NANOS) break;
        // A zero count would drain the entire freelist. Foreground writes can reuse pages mid-pass.
        const batch = Math.min(batchSize, limit - reclaimed);
        const freed = yield* reclaimBatch(batch);
        reclaimed += freed;
        if (freed < batch) break;
        // Keep backlogs slow enough for the checkpoint worker to catch up.
        if (!backlog && heldMs < RECLAIM_BATCH_TARGET_MS / 2) {
          batchSize = Math.min(RECLAIM_MAX_BATCH_SIZE, batchSize * 2);
        } else if (heldMs > RECLAIM_BATCH_TARGET_MS) {
          batchSize = Math.max(RECLAIM_MIN_BATCH_SIZE, batchSize / 2);
        }
        // A snapshot can pin WAL frames. Allow a commit first so SQLite can restart a released WAL.
        if (walCheckedAt === undefined || now - walCheckedAt >= 1_000_000_000n) {
          walCheckedAt = now;
          if (yield* walOverLimit) break;
        }
      }
      return !backlog && reclaimed >= reclaimPagesPerPass;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => Effect.annotateCurrentSpan("db.reclaimed_pages", reclaimed)),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Database space reclamation failed", { cause }).pipe(Effect.as(false)),
      ),
      // The pass owns the span; tracing each batch floods the server trace.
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
    Effect.gen(function* () {
      let intervalMinutes = 1;
      while (true) {
        yield* Effect.sleep(Duration.minutes(intervalMinutes));
        // Repeatedly hitting the cap suggests churn that new writes could reuse.
        intervalMinutes = (yield* reclaimPass)
          ? Math.min(RECLAIM_MAX_INTERVAL_MINUTES, intervalMinutes * 2)
          : 1;
      }
    }),
  );

  return DatabaseStorage.of({ reclaim: Effect.asVoid(reclaimPass) });
});

/** Tests lower the routine pass cap so they need not free 32 MiB to reach it. */
export const layerWithPagesPerPass = (reclaimPagesPerPass: number) =>
  Layer.effect(DatabaseStorage, make(reclaimPagesPerPass));

export const layer = layerWithPagesPerPass(RECLAIM_PAGES_PER_PASS);

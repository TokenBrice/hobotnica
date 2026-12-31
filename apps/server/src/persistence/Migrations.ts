import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import Migration0001 from "./Migrations/001_HobotnicaInitial.ts";
import Migration0002 from "./Migrations/002_ActiveShellIndexDelegatedAndWorkflowStep.ts";
import Migration0003 from "./Migrations/003_PerformanceHotQueryIndexes.ts";

import Migration0004 from "./Migrations/004_Waves.ts";

import Migration0005 from "./Migrations/005_RunLedger.ts";

import Migration0006 from "./Migrations/006_DrainState.ts";
import Migration0007 from "./Migrations/007_WaveSynthesis.ts";

import Migration0008 from "./Migrations/008_TurnCheckpoints.ts";

import Migration0009 from "./Migrations/009_VerificationLogs.ts";
import Migration0010 from "./Migrations/010_TaskFolderReservations.ts";

import Migration0011 from "./Migrations/011_ExtendedSearchIndex.ts";

import Migration0012 from "./Migrations/012_WakeGroupsAndTimeouts.ts";
import Migration0013 from "./Migrations/013_DelegatedHistoryMetadata.ts";

import Migration0014 from "./Migrations/014_WorktreeCleanupRequests.ts";
import Migration0015 from "./Migrations/015_RetireTurnCheckpoints.ts";
import Migration0016 from "./Migrations/016_DropRetiredStorage.ts";
import Migration0017 from "./Migrations/017_HotQueryOutboxAndRecoveryIndexes.ts";
import Migration0018 from "./Migrations/018_EventAndSessionIndexes.ts";
import Migration0019 from "./Migrations/019_LiveWindowIndexes.ts";
import Migration0020 from "./Migrations/020_ChiefOfStaffAndThreadWatches.ts";

const DATABASE_MIGRATIONS_STARTED_MESSAGE = "Running database migrations";
const DATABASE_MIGRATION_PROGRESS_MESSAGE = "Upgrading database";
const DATABASE_MIGRATIONS_FINISHED_MESSAGE = "Migrations ran successfully";

const migrationEntries = [
  [1, "HobotnicaInitial", Migration0001],
  [2, "ActiveShellIndexDelegatedAndWorkflowStep", Migration0002],
  [3, "PerformanceHotQueryIndexes", Migration0003],
  [4, "Waves", Migration0004],
  [5, "RunLedger", Migration0005],
  [6, "DrainState", Migration0006],
  [7, "WaveSynthesis", Migration0007],
  [8, "TurnCheckpoints", Migration0008],
  [9, "VerificationLogs", Migration0009],
  [10, "TaskFolderReservations", Migration0010],
  [11, "ExtendedSearchIndex", Migration0011],
  [12, "WakeGroupsAndTimeouts", Migration0012],
  [13, "DelegatedHistoryMetadata", Migration0013],
  [14, "WorktreeCleanupRequests", Migration0014],
  [15, "RetireTurnCheckpoints", Migration0015],
  [16, "DropRetiredStorage", Migration0016],
  [17, "HotQueryOutboxAndRecoveryIndexes", Migration0017],
  [18, "EventAndSessionIndexes", Migration0018],
  [19, "LiveWindowIndexes", Migration0019],
  [20, "ChiefOfStaffAndThreadWatches", Migration0020],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

export const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));

const readMigrationLedger = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return null;
  return yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
});

const verifyRecordedHistory = (
  recorded: ReadonlyArray<{ readonly migration_id: number; readonly name: string }>,
) => {
  const divergent = recorded.flatMap((row, index) => {
    const expected = migrationManifest[index];
    if (expected === undefined) {
      return [`${row.migration_id}:${row.name} (unknown to this build)`];
    }
    if (expected[0] !== row.migration_id) {
      return [`${row.migration_id}:${row.name} (expected migration ${expected[0]})`];
    }
    return expected[1] === row.name
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected[1]})`];
  });
  return divergent.length > 0
    ? Effect.fail(
        new Migrator.MigrationError({
          kind: "BadState",
          message: `Database migration history diverges from Hobotnica's clean-break schema (${divergent.join(", ")}). Refusing to open an incompatible or legacy database; use a fresh Hobotnica database directory instead.`,
        }),
      )
    : Effect.void;
};

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const recorded = yield* readMigrationLedger();
  const latestRecordedId = recorded?.at(-1)?.migration_id ?? 0;
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (recorded === null || latestRecordedId < latestMigrationId) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  if (recorded !== null) {
    yield* verifyRecordedHistory(recorded);
  }

  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, { current: index + 1, total: pending.length });
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(
          `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of ${pending.length})`,
        ).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  if (executedMigrations.length > 0) {
    const updated = yield* readMigrationLedger();
    if (updated !== null) {
      yield* verifyRecordedHistory(updated);
    }
  }
  return executedMigrations;
});

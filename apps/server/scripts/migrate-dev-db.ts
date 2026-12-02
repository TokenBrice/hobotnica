#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import {
  assertNoStockSqliteHardlink,
  assertNotStockT3Home,
  resolveWorktreeHobotnicaHome,
} from "@hobotnica/shared/devHome";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag } from "effect/cli";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { rebuildExtendedSearch } from "../src/orchestration-v2/extendedSearchIndex.ts";
import { rebuildMessageSearch } from "../src/orchestration-v2/messageSearchIndex.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import { holdServerOwnershipLock } from "../src/serverOwnership.ts";
import { ownershipLockPath } from "../src/serverOwnershipLock.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NodeSqliteClient from "@hobotnica/shared/nodeSqliteClient";

export class MigrateDevDbNotInWorktreeError extends Schema.TaggedError<MigrateDevDbNotInWorktreeError>()(
  "MigrateDevDbNotInWorktreeError",
  {},
) {
  override get message(): string {
    return "Not inside a linked git worktree. Pass --base-dir to target an isolated .hobotnica/dev directory.";
  }
}

export class MigrateDevDbSourceRequiredError extends Schema.TaggedError<MigrateDevDbSourceRequiredError>()(
  "MigrateDevDbSourceRequiredError",
  {},
) {
  override get message(): string {
    return "Pass --source <path> to specify a source database outside ~/.t3.";
  }
}

export class MigrateDevDbSharedHomeError extends Schema.TaggedError<MigrateDevDbSharedHomeError>()(
  "MigrateDevDbSharedHomeError",
  {},
) {
  override get message(): string {
    return "Refusing to modify the shared home database. Use an isolated --base-dir.";
  }
}

class MigrateDevDbAccountHomeUnavailableError extends Schema.TaggedError<MigrateDevDbAccountHomeUnavailableError>()(
  "MigrateDevDbAccountHomeUnavailableError",
  {},
) {
  override get message(): string {
    return "Could not resolve the OS account home. The database was left untouched.";
  }
}

class MigrateDevDbUnsafeDestinationError extends Schema.TaggedError<MigrateDevDbUnsafeDestinationError>()(
  "MigrateDevDbUnsafeDestinationError",
  { path: Schema.String },
) {
  override get message(): string {
    return `Refusing to use '${this.path}' for the dev database migration. Use an isolated --base-dir with regular, unlinked database files.`;
  }
}

export class MigrateDevDbSourceMissingError extends Schema.TaggedError<MigrateDevDbSourceMissingError>()(
  "MigrateDevDbSourceMissingError",
  {
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Source database does not exist at '${this.sourcePath}'.`;
  }
}

export class MigrateDevDbSourceIsDestinationError extends Schema.TaggedError<MigrateDevDbSourceIsDestinationError>()(
  "MigrateDevDbSourceIsDestinationError",
  {
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Source database '${this.sourcePath}' resolves to a path this command rewrites. Pick a different --source or --base-dir.`;
  }
}

export class MigrateDevDbLegacySourceError extends Schema.TaggedError<MigrateDevDbLegacySourceError>()(
  "MigrateDevDbLegacySourceError",
  {
    sourcePath: Schema.String,
    legacyThreads: Schema.Number,
  },
) {
  override get message(): string {
    return `Source database '${this.sourcePath}' holds ${this.legacyThreads} legacy V1 threads that are incompatible with Hobotnica's clean-break golden schema (001_HobotnicaInitial). Pass a Hobotnica V2 userdata/statev2.sqlite database as --source instead.`;
  }
}

export class MigrateDevDbServerRunningError extends Schema.TaggedError<MigrateDevDbServerRunningError>()(
  "MigrateDevDbServerRunningError",
  {
    databasePath: Schema.String,
    pid: Schema.Number,
  },
) {
  override get message(): string {
    return `Dev database at '${this.databasePath}' is open by a running server (pid ${this.pid} per server-runtime.json). Stop that server first; if that pid is not actually a Hobotnica server (stale descriptor, reused pid), delete the server-runtime.json next to the database and retry.`;
  }
}

export class MigrateDevDbDestinationBusyError extends Schema.TaggedError<MigrateDevDbDestinationBusyError>()(
  "MigrateDevDbDestinationBusyError",
  {
    databasePath: Schema.String,
    reason: Schema.Literals(["write-locked", "wal-held"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const detail =
      this.reason === "write-locked"
        ? "the database is write-locked"
        : "another connection is holding its WAL";
    return `Dev database at '${this.databasePath}' looks in use (${detail}). Close all connections to it, then retry.`;
  }
}

export class MigrateDevDbPhaseError extends Schema.TaggedError<MigrateDevDbPhaseError>()(
  "MigrateDevDbPhaseError",
  {
    phase: Schema.Literals(["snapshot", "prune", "compact", "migrate"]),
    databasePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `migrate-dev-db failed during ${this.phase} on '${this.databasePath}'.`;
  }
}

export interface RunMigrateDevDbInput {
  readonly baseDir?: string | undefined;
  readonly source: string;
  readonly projects: number;
  readonly threadsPerProject: number;
}

export interface RunMigrateDevDbOptions {
  /** Test override for the directory writes must never target. */
  readonly sharedHome?: string | undefined;
}

interface KeptProject {
  readonly title: string;
  readonly threads: number;
}

const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;
const sqlitePaths = (databasePath: string) => [
  databasePath,
  ...SQLITE_SIDECARS.map((suffix) => `${databasePath}${suffix}`),
];

const reserveTemporaryDatabase = Effect.fn("reserveTemporaryDatabase")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.acquireRelease(fs.open(file, { flag: "wx", mode: 0o600 }).pipe(Effect.scoped), () =>
    Effect.forEach(sqlitePaths(file), (entry) =>
      fs.remove(entry, { force: true }).pipe(Effect.ignore({ log: true })),
    ),
  );
});

const ServerRuntimeState = Schema.fromJsonString(Schema.Struct({ pid: Schema.Number }));
const decodeServerRuntimeState = Schema.decodeEffect(ServerRuntimeState);

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const ensureServerStopped = Effect.fn("ensureDevDbServerStopped")(function* (databasePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const runtimeStatePath = path.join(path.dirname(databasePath), "server-runtime.json");
  const runtimeState = yield* fs
    .readFileString(runtimeStatePath)
    .pipe(Effect.flatMap(decodeServerRuntimeState), Effect.option);
  if (Option.isSome(runtimeState) && isProcessAlive(runtimeState.value.pid)) {
    return yield* new MigrateDevDbServerRunningError({
      databasePath,
      pid: runtimeState.value.pid,
    });
  }
});

const checkpointDatabase = Effect.fn("checkpointDevDb")(
  function* (databasePath: string, replacing: boolean) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 0").unprepared;
    yield* sql.unsafe("BEGIN IMMEDIATE").unprepared;
    yield* sql.unsafe("ROLLBACK").unprepared;
    if (replacing) {
      // A busy checkpoint can still write pages. First get exclusive access without checkpointing.
      yield* sql.unsafe("PRAGMA locking_mode = EXCLUSIVE").unprepared;
      yield* sql
        .unsafe("BEGIN EXCLUSIVE")
        .unprepared.pipe(
          Effect.mapError(
            (cause) =>
              new MigrateDevDbDestinationBusyError({ databasePath, reason: "wal-held", cause }),
          ),
        );
      yield* sql.unsafe("ROLLBACK").unprepared;
    }
    const [checkpoint] = yield* sql.unsafe<{ busy: number; log: number }>(
      "PRAGMA wal_checkpoint(TRUNCATE)",
    ).unprepared;
    if (checkpoint?.busy !== 0) {
      return yield* new MigrateDevDbDestinationBusyError({ databasePath, reason: "wal-held" });
    }
    return checkpoint.log >= 0;
  },
  (effect, databasePath) =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(
            new MigrateDevDbDestinationBusyError({ databasePath, reason: "write-locked", cause }),
          ),
      }),
    ),
);

// Every kind startup recovery resumes, so a copied family never starts work by itself. The record
// fails typecheck when a kind is added and not listed here.
const RECOVERY_KIND_SET = {
  "queued-runs": true,
  "queued-pause-wakes": true,
  runtime: true,
  "restart-continuations": true,
  "subagent-results": true,
  "delegated-completions": true,
  "unread-steers": true,
} satisfies Record<ProjectionStore.ProjectionRecoveryKind, true>;
const RECOVERY_KINDS = Object.keys(
  RECOVERY_KIND_SET,
) as ReadonlyArray<ProjectionStore.ProjectionRecoveryKind>;

const CLEARED_TABLES: ReadonlyArray<string> = [
  "orchestration_v2_effect_outbox",
  "orchestration_command_receipts",
  "provider_session_runtime",
];

const PROVIDER_SESSIONS_TABLE = "orchestration_v2_projection_provider_sessions";
const FTS5_SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"];

// Settled threads stay: they are most of real history, and the UI shows them.
const rootIsVisible = (sql: SqlClient.SqlClient) => sql`
  root.deleted_at IS NULL
  AND json_extract(root.payload_json, '$.deletedAt') IS NULL
  AND json_extract(root.payload_json, '$.archivedAt') IS NULL`;

// One read transaction keeps the copy and its legacy-V1 guard consistent with concurrent writes.
// Hobotnica uses the clean-break golden V2 schema and rejects databases with unmigrated V1 rows.
const copySourceSlice = Effect.fn("copyDevDbSourceSlice")(function* (sourcePath: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ATTACH DATABASE ${`${NodeURL.pathToFileURL(sourcePath).href}?mode=ro`} AS src`;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const schema = yield* sql<{ type: string; name: string; sql: string }>`
        SELECT type, name, sql FROM src.sqlite_master
        WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'`;
      const threadColumns = yield* sql<{ name: string; notnull: number }>`
        SELECT m.name, c."notnull" FROM src.sqlite_master m, pragma_table_info(m.name, 'src') c
        WHERE m.type = 'table' AND c.name = 'thread_id'`;
      const threadIdNullable = new Map(threadColumns.map((row) => [row.name, row.notnull === 0]));
      // FTS5 makes its own shadow tables and contentless rows cannot be copied:
      // create the virtual table, skip its shadow tables and rows, and rebuild the
      // index once the messages and triggers are in.
      const virtualTables = schema
        .filter((entry) => entry.type === "table" && /^CREATE VIRTUAL TABLE/i.test(entry.sql))
        .map((entry) => entry.name);
      const isShadowTable = (name: string) =>
        virtualTables.some((virtual) =>
          FTS5_SHADOW_SUFFIXES.some((suffix) => name === `${virtual}${suffix}`),
        );
      const tables = schema.filter((entry) => entry.type === "table" && !isShadowTable(entry.name));
      const filtered = tables.some((table) => table.name === "orchestration_v2_projection_threads");
      // A row that points into a cleared table cannot be copied, so whatever references one is
      // cleared with it, however far down the chain a newer migration added it.
      const references = yield* sql<{ name: string; parent: string }>`
        SELECT m.name, f."table" AS parent FROM src.sqlite_master m, pragma_foreign_key_list(m.name, 'src') f
        WHERE m.type = 'table'`;
      const cleared = new Set(CLEARED_TABLES);
      for (let grew = true; grew;) {
        grew = false;
        for (const { name, parent } of references) {
          if (cleared.has(parent) && !cleared.has(name)) {
            cleared.add(name);
            grew = true;
          }
        }
      }

      if (tables.some((table) => table.name === "projection_threads")) {
        // The V2 tables, application_event_version, and the partial index arrive in
        // the same migration. Without the hint SQLite scans each thread's stream.
        const [pending] = filtered
          ? yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM src.projection_threads AS thread
              WHERE NOT EXISTS (
                SELECT 1
                FROM src.orchestration_events AS event INDEXED BY orchestration_events_v2_created_threads_idx
                WHERE event.application_event_version = 2
                  AND event.aggregate_kind = 'thread'
                  AND event.stream_id = thread.thread_id
                  AND event.event_type = 'thread.created'
              )`
          : yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM src.projection_threads`;
        const legacyThreads = Number(pending?.count ?? 0);
        if (legacyThreads > 0) {
          return yield* new MigrateDevDbLegacySourceError({ sourcePath, legacyThreads });
        }
      }

      for (const table of tables) yield* sql.unsafe(table.sql).unprepared;
      if (filtered) {
        yield* sql`CREATE TEMP TABLE copied_threads (thread_id TEXT PRIMARY KEY)`;
        yield* sql`INSERT OR IGNORE INTO copied_threads
          SELECT family.thread_id FROM src.orchestration_v2_projection_threads family
          JOIN src.orchestration_v2_projection_threads root ON root.thread_id =
            COALESCE(json_extract(family.payload_json, '$.lineage.rootThreadId'), family.thread_id)
          WHERE ${rootIsVisible(sql)}`;
      }
      const tableColumns = yield* sql<{ table_name: string; column_name: string }>`
        SELECT m.name AS table_name, c.name AS column_name
        FROM src.sqlite_master m, pragma_table_info(m.name, 'src') c
        WHERE m.type = 'table'
        ORDER BY m.name, c.cid`;
      const columnsByTable = new Map<string, Array<string>>();
      for (const row of tableColumns) {
        const list = columnsByTable.get(row.table_name) ?? [];
        list.push(row.column_name);
        columnsByTable.set(row.table_name, list);
      }
      for (const { name } of tables) {
        if (cleared.has(name) || virtualTables.includes(name)) continue;
        const nullable = threadIdNullable.get(name);
        const filter = !filtered
          ? ""
          : name === "orchestration_events"
            ? // Two ranges let SQLite seek the (aggregate_kind, stream_id) index instead of scanning.
              `WHERE (aggregate_kind = 'thread' AND stream_id IN (SELECT thread_id FROM copied_threads))
                OR aggregate_kind < 'thread' OR aggregate_kind > 'thread'`
            : nullable === undefined || name === PROVIDER_SESSIONS_TABLE
              ? ""
              : `WHERE thread_id IN (SELECT thread_id FROM copied_threads)${nullable ? " OR thread_id IS NULL" : ""}`;
        const cols = (columnsByTable.get(name) ?? [])
          .map((column) => `"${column.replaceAll('"', '""')}"`)
          .join(", ");
        yield* sql.unsafe(
          cols.length > 0
            ? `INSERT INTO main."${name}" (${cols}) SELECT ${cols} FROM src."${name}" ${filter}`
            : `INSERT INTO main."${name}" SELECT * FROM src."${name}" ${filter}`,
        ).unprepared;
      }
      const hasSequences = yield* sql`
        SELECT 1 FROM src.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'
      `;
      if (hasSequences.length > 0) {
        yield* sql`DELETE FROM main.sqlite_sequence`;
        yield* sql`INSERT INTO main.sqlite_sequence SELECT name, seq FROM src.sqlite_sequence`;
      }
      for (const entry of schema) {
        if (entry.type !== "table") yield* sql.unsafe(entry.sql).unprepared;
      }
      yield* rebuildMessageSearch(sql);
      yield* rebuildExtendedSearch(sql);
    }),
  );
  yield* sql`DETACH DATABASE src`;
});

/**
 * Threads a server started on this database would resume by itself: every startup recovery kind,
 * plus latest-run failures and recovery choices, which usage-limit recovery can resume.
 */
export const resumableThreadIds = Effect.fn("resumableDevDbThreadIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const recovery = yield* Effect.forEach(RECOVERY_KINDS, (kind) =>
    projections.getRecoveryThreadIds(kind),
  );
  const failedOrRecovering = yield* sql<{ thread_id: string }>`
    SELECT r.thread_id FROM orchestration_v2_projection_runs r
    WHERE r.status = 'failed' AND r.ordinal = (
      SELECT MAX(latest.ordinal) FROM orchestration_v2_projection_runs latest
      WHERE latest.thread_id = r.thread_id)
    UNION
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.limitRecovery') IS NOT NULL`;
  return [
    ...new Set<string>([...recovery.flat(), ...failedOrRecovering.map((row) => row.thread_id)]),
  ];
});

export class MigrateDevDbResumableWorkError extends Schema.TaggedError<MigrateDevDbResumableWorkError>()(
  "MigrateDevDbResumableWorkError",
  { databasePath: Schema.String, threads: Schema.Number },
) {
  override get message() {
    return `${this.databasePath} still holds ${this.threads} threads a server would resume.`;
  }
}

const isSameOrInside = (
  path: Path.Path,
  candidate: string,
  root: string,
  platform: NodeJS.Platform,
): boolean => {
  const normalizedCandidate = platform === "linux" ? candidate : candidate.toLowerCase();
  const normalizedRoot = platform === "linux" ? root : root.toLowerCase();
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith("../") &&
      !path.isAbsolute(rel))
  );
};

const fileIdentity = (info: FileSystem.File.Info) =>
  Option.map(info.ino, (ino) => `${info.dev}:${ino}`);

const statIfPresent = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );

const makeDestinationGuard = Effect.fn("makeDevDbDestinationGuard")(function* (
  options: RunMigrateDevDbOptions,
  source?: { path: string; canonicalPath: string; identity: string | undefined },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const accountHome = yield* Effect.try({
    try: () => NodeOS.userInfo().homedir,
    catch: () => new MigrateDevDbAccountHomeUnavailableError(),
  });
  if (!path.isAbsolute(accountHome)) return yield* new MigrateDevDbAccountHomeUnavailableError();
  const sharedHomes = new Set(
    [homeDir, accountHome]
      .filter((home) => path.isAbsolute(home))
      .map((home) => path.join(home, ".local", "share", "hobotnica")),
  );
  if (options.sharedHome !== undefined) sharedHomes.add(path.resolve(options.sharedHome));

  const protectedPaths = new Set<string>();
  const protectedIdentities = new Set<string>();
  for (const sharedHome of sharedHomes) {
    const canonicalHome = yield* assertNotStockT3Home(sharedHome);
    protectedPaths.add(sharedHome);
    protectedPaths.add(canonicalHome);
    for (const name of ["userdata", "dev"]) {
      const dir = path.join(canonicalHome, name);
      for (const file of [
        dir,
        ...sqlitePaths(path.join(dir, "statev2.sqlite")),
        ...sqlitePaths(ownershipLockPath(dir)),
      ]) {
        const info = yield* statIfPresent(fs, file);
        if (info === undefined) continue;
        const identity = Option.getOrUndefined(fileIdentity(info));
        if (identity !== undefined) protectedIdentities.add(identity);
      }
    }
  }

  return Effect.fn("checkDevDbDestination")(function* (
    file: string,
    type: "directory" | "database" | "temporary",
  ) {
    const resolved = yield* assertNotStockT3Home(file);
    const info = yield* statIfPresent(fs, resolved);
    const identity = info === undefined ? undefined : Option.getOrUndefined(fileIdentity(info));
    if (
      [...protectedPaths].some(
        (home) =>
          isSameOrInside(path, file, home, platform) ||
          isSameOrInside(path, resolved, home, platform),
      ) ||
      (identity !== undefined && protectedIdentities.has(identity))
    ) {
      return yield* new MigrateDevDbSharedHomeError();
    }
    if (type === "directory") return;
    yield* assertNoStockSqliteHardlink(resolved);
    if (
      source !== undefined &&
      (isSameOrInside(path, resolved, source.canonicalPath, platform) ||
        (identity !== undefined && identity === source.identity))
    ) {
      return yield* new MigrateDevDbSourceIsDestinationError({ sourcePath: source.path });
    }
    // SQLite derives sidecar names from its resolved database path. Reject aliases and unknown hard links.
    if (
      resolved !== file ||
      (info !== undefined &&
        (type === "temporary" ||
          info.type !== "File" ||
          Option.getOrElse(info.nlink, () => 0n) > 1n))
    ) {
      return yield* new MigrateDevDbUnsafeDestinationError({ path: file });
    }
  });
});

/**
 * Drops, in place, every thread family a server started on `databasePath` would resume, and fails
 * if any remain. A database seeded by an older checkout can miss a recovery kind added since.
 */
export const dropResumableFamilies = Effect.fn("dropResumableDevDbFamilies")(function* (
  databasePath: string,
  options: RunMigrateDevDbOptions = {},
) {
  const path = yield* Path.Path;
  const requested = yield* assertNotStockT3Home(databasePath);
  const requestedStateDir = path.dirname(path.resolve(databasePath));
  const stateDir = yield* assertNotStockT3Home(requestedStateDir);
  const target = path.join(stateDir, path.basename(path.resolve(databasePath)));
  const checkDestination = yield* makeDestinationGuard(options);
  yield* checkDestination(requestedStateDir, "directory");
  for (const file of [...sqlitePaths(ownershipLockPath(stateDir)), ...sqlitePaths(target)]) {
    yield* checkDestination(file, "database");
  }
  if (requested !== target) return yield* new MigrateDevDbUnsafeDestinationError({ path: target });
  yield* ensureServerStopped(target);
  yield* holdServerOwnershipLock(path.join(stateDir, "server-runtime.json"));
  for (const file of sqlitePaths(target)) yield* checkDestination(file, "database");
  return yield* Effect.gen(function* () {
    yield* checkpointDatabase(target, false);
    const sql = yield* SqlClient.SqlClient;
    const resumable = yield* resumableThreadIds();
    if (resumable.length > 0) {
      yield* sql`CREATE TEMP TABLE resumable_families (thread_id TEXT PRIMARY KEY)`;
      yield* sql`INSERT OR IGNORE INTO resumable_families
        SELECT family.thread_id FROM orchestration_v2_projection_threads family
        WHERE COALESCE(json_extract(family.payload_json, '$.lineage.rootThreadId'), family.thread_id) IN (
          SELECT COALESCE(json_extract(payload_json, '$.lineage.rootThreadId'), thread_id)
          FROM orchestration_v2_projection_threads WHERE thread_id IN ${sql.in(resumable)})`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const { name } of yield* sql<{ name: string }>`
            SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c
            WHERE m.type = 'table' AND c.name = 'thread_id'
              AND m.name <> ${PROVIDER_SESSIONS_TABLE}`) {
            yield* sql`DELETE FROM ${sql(name)}
              WHERE thread_id IN (SELECT thread_id FROM resumable_families)`;
          }
          // A session a kept thread still binds stays, as pruning keeps it.
          yield* sql`DELETE FROM ${sql(PROVIDER_SESSIONS_TABLE)}
            WHERE thread_id IN (SELECT thread_id FROM resumable_families)
              AND provider_session_id NOT IN (
                SELECT provider_session_id FROM orchestration_v2_projection_provider_session_bindings
                WHERE thread_id NOT IN (SELECT thread_id FROM resumable_families)
              )`;
          yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
            WHERE source_thread_id IN (SELECT thread_id FROM resumable_families)
               OR target_thread_id IN (SELECT thread_id FROM resumable_families)`;
          yield* sql`DELETE FROM orchestration_events WHERE aggregate_kind = 'thread'
            AND stream_id IN (SELECT thread_id FROM resumable_families)`;
        }),
      );
    }
    const left = yield* resumableThreadIds();
    if (left.length > 0) {
      return yield* new MigrateDevDbResumableWorkError({ databasePath, threads: left.length });
    }
    return resumable.length;
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: target }))),
    ),
  );
}, Effect.scoped);

const pruneSnapshot = Effect.fn("pruneDevDbSnapshot")(function* (input: RunMigrateDevDbInput) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TEMP TABLE live_threads (thread_id TEXT PRIMARY KEY)`;
  for (const threadId of yield* resumableThreadIds()) {
    yield* sql`INSERT INTO live_threads (thread_id) VALUES (${threadId})`;
  }

  // Clone or drop whole thread families to preserve fork and subagent lineage reads.
  yield* sql`CREATE TEMP TABLE thread_families AS
    SELECT thread_id, updated_at,
      COALESCE(json_extract(payload_json, '$.lineage.rootThreadId'), thread_id) AS root_id
    FROM orchestration_v2_projection_threads`;

  yield* sql`CREATE TEMP TABLE stopped_families AS
    SELECT f.root_id, root.project_id, MAX(f.updated_at) AS updated_at, COUNT(*) AS size
    FROM thread_families f
    JOIN orchestration_v2_projection_threads root ON root.thread_id = f.root_id
    WHERE ${rootIsVisible(sql)}
    GROUP BY f.root_id, root.project_id
    HAVING SUM(f.thread_id IN (SELECT thread_id FROM live_threads)) = 0`;

  yield* sql`CREATE TEMP TABLE kept_projects AS
    SELECT p.project_id
    FROM projection_projects p
    LEFT JOIN (
      SELECT project_id, MAX(updated_at) AS last_stopped_at
      FROM stopped_families
      GROUP BY project_id
    ) q ON q.project_id = p.project_id
    WHERE p.deleted_at IS NULL
    ORDER BY (q.last_stopped_at IS NULL) ASC,
      COALESCE(q.last_stopped_at, p.updated_at) DESC
    LIMIT ${input.projects}`;

  yield* sql`CREATE TEMP TABLE kept_threads AS
    SELECT f.thread_id FROM thread_families f
    WHERE f.root_id IN (
      SELECT root_id FROM (
        SELECT
          sf.root_id,
          ROW_NUMBER() OVER (
            PARTITION BY sf.project_id
            ORDER BY sf.updated_at DESC
          ) AS recency_rank
        FROM stopped_families sf
        JOIN kept_projects kp ON kp.project_id = sf.project_id
        -- One orchestrator family can hold hundreds of subagents and most of
        -- the database, so a family larger than the limit is skipped.
        WHERE sf.size <= ${input.threadsPerProject}
      )
      WHERE recency_rank <= ${input.threadsPerProject}
    )`;

  const threadTables = yield* sql<{ name: string }>`
    SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c
    WHERE m.type = 'table' AND c.name = 'thread_id'
      AND m.name <> ${PROVIDER_SESSIONS_TABLE}`;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM projection_projects
        WHERE project_id NOT IN (SELECT project_id FROM kept_projects)`;
      yield* sql`DELETE FROM ${sql(PROVIDER_SESSIONS_TABLE)}
        WHERE COALESCE(thread_id, '') NOT IN (SELECT thread_id FROM kept_threads)
          AND provider_session_id NOT IN (
            SELECT provider_session_id FROM orchestration_v2_projection_provider_session_bindings
            WHERE thread_id IN (SELECT thread_id FROM kept_threads)
          )`;
      for (const { name } of threadTables) {
        yield* sql.unsafe(
          `DELETE FROM "${name}" WHERE thread_id NOT IN (SELECT thread_id FROM kept_threads)`,
        ).unprepared;
      }
      yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
        WHERE source_thread_id NOT IN (SELECT thread_id FROM kept_threads)
           OR target_thread_id NOT IN (SELECT thread_id FROM kept_threads)`;
      yield* sql`DELETE FROM orchestration_events
        WHERE (aggregate_kind = 'thread'
            AND stream_id NOT IN (SELECT thread_id FROM kept_threads))
           OR (aggregate_kind = 'project'
            AND stream_id NOT IN (SELECT project_id FROM kept_projects))`;
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.pullRequests', json((
          SELECT json_group_array(json_remove(link.value, '$.watch') ORDER BY link.key)
          FROM json_each(payload_json, '$.pullRequests') AS link)))
        WHERE EXISTS (
          SELECT 1 FROM json_each(payload_json, '$.pullRequests') AS link
          WHERE json_extract(link.value, '$.watch') IS NOT NULL)`;
      // Copied threads keep their real worktree paths, where a settle script would run.
      yield* sql`UPDATE projection_projects
        SET scripts_json = (
          SELECT json_group_array(json_remove(script.value, '$.runOnSettle') ORDER BY script.key)
          FROM json_each(scripts_json) AS script)
        WHERE EXISTS (
          SELECT 1 FROM json_each(scripts_json) AS script
          WHERE json_extract(script.value, '$.runOnSettle') IS NOT NULL)`;
      for (const table of CLEARED_TABLES) {
        yield* sql`DELETE FROM ${sql(table)}`;
      }
    }),
  );

  const keptProjects = yield* sql<{ title: string; threads: number }>`
    SELECT
      p.title,
      (SELECT COUNT(*) FROM orchestration_v2_projection_threads t
        WHERE t.project_id = p.project_id) AS threads
    FROM projection_projects p
    ORDER BY p.updated_at DESC`;
  const [events] = yield* sql<{ count: number }>`
    SELECT COUNT(*) AS count FROM orchestration_events`;

  return {
    projects: keptProjects as ReadonlyArray<KeptProject>,
    eventCount: events?.count ?? 0,
  };
});

export const runMigrateDevDb = Effect.fn("runMigrateDevDb")(
  function* (input: RunMigrateDevDbInput, options: RunMigrateDevDbOptions = {}) {
    // Negative SQLite LIMITs mean unlimited; validate direct callers as well as CLI flags.
    if (input.projects < 1 || input.threadsPerProject < 0) {
      return yield* Effect.die("projects must be >= 1 and threadsPerProject >= 0");
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;

    const rawSource = input.source.trim();
    if (rawSource.length === 0) {
      return yield* new MigrateDevDbSourceRequiredError();
    }
    yield* assertNotStockT3Home(rawSource);
    const sourcePath = path.resolve(rawSource);
    yield* assertNotStockT3Home(sourcePath);

    if (input.baseDir !== undefined) {
      yield* assertNotStockT3Home(input.baseDir);
    }
    const baseDir =
      input.baseDir !== undefined
        ? path.resolve(input.baseDir)
        : yield* resolveWorktreeHobotnicaHome(yield* HostProcess.WorkingDirectory);
    if (baseDir === undefined) {
      return yield* new MigrateDevDbNotInWorktreeError();
    }
    const canonicalBaseDir = yield* assertNotStockT3Home(baseDir);
    const requestedStateDir = path.join(baseDir, "userdata");
    const stateDir = yield* assertNotStockT3Home(requestedStateDir);
    const databasePath = path.join(stateDir, "statev2.sqlite");
    const lockPath = ownershipLockPath(stateDir);
    const runtimeStatePath = path.join(stateDir, "server-runtime.json");
    const runId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const snapshotPath = `${databasePath}.migrate-${runId}.snapshot`;
    const compactedPath = `${databasePath}.migrate-${runId}.compacted`;
    const source = yield* statIfPresent(fs, sourcePath);
    if (source === undefined) {
      return yield* new MigrateDevDbSourceMissingError({ sourcePath });
    }
    const canonicalSourcePath = yield* assertNotStockT3Home(sourcePath);
    yield* assertNoStockSqliteHardlink(canonicalSourcePath);
    const checkDestination = yield* makeDestinationGuard(options, {
      path: sourcePath,
      canonicalPath: canonicalSourcePath,
      identity: Option.getOrUndefined(fileIdentity(source)),
    });

    yield* checkDestination(baseDir, "directory");
    yield* checkDestination(requestedStateDir, "directory");
    if (!isSameOrInside(path, stateDir, canonicalBaseDir, platform)) {
      return yield* new MigrateDevDbUnsafeDestinationError({ path: requestedStateDir });
    }
    for (const file of [...sqlitePaths(lockPath), ...sqlitePaths(databasePath)]) {
      yield* checkDestination(file, "database");
    }
    for (const file of [...sqlitePaths(snapshotPath), ...sqlitePaths(compactedPath)]) {
      yield* checkDestination(file, "temporary");
    }

    const wrapPhase =
      (phase: MigrateDevDbPhaseError["phase"], phaseDatabasePath: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new MigrateDevDbPhaseError({ phase, databasePath: phaseDatabasePath, cause }),
          ),
        );

    yield* ensureServerStopped(databasePath);
    yield* holdServerOwnershipLock(runtimeStatePath);
    const sourceFiles = new Set([...sqlitePaths(sourcePath), ...sqlitePaths(canonicalSourcePath)]);
    for (const entry of yield* fs.readDirectory(stateDir)) {
      const file = path.join(stateDir, entry);
      if (
        /^statev2\.sqlite\.migrate-.+\.(snapshot|compacted)(-wal|-shm|-journal)?$/.test(entry) &&
        !entry.startsWith(`statev2.sqlite.migrate-${runId}.`) &&
        !sourceFiles.has(file)
      ) {
        yield* fs.remove(file, { force: true });
      }
    }
    yield* reserveTemporaryDatabase(snapshotPath).pipe(wrapPhase("snapshot", snapshotPath));

    yield* Console.log(`Copying visible threads from ${sourcePath} (read-only)...`);
    yield* copySourceSlice(sourcePath).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: snapshotPath })),
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(
            new MigrateDevDbPhaseError({ phase: "snapshot", databasePath: sourcePath, cause }),
          ),
      }),
    );
    // Migrate first so prune queries can use columns missing from older sources.
    yield* Console.log("Running migrations on the snapshot...");
    const executedMigrations = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
      return yield* runMigrations();
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: snapshotPath })),
      wrapPhase("migrate", snapshotPath),
    );

    yield* Console.log(
      `Pruning to ${input.projects} projects, ${input.threadsPerProject} stopped threads each...`,
    );
    const pruned = yield* pruneSnapshot(input).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: snapshotPath })),
        ),
      ),
      wrapPhase("prune", snapshotPath),
    );

    yield* Console.log(`Compacting the snapshot for ${databasePath}...`);
    yield* reserveTemporaryDatabase(compactedPath).pipe(wrapPhase("compact", compactedPath));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${compactedPath}`;
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: snapshotPath })),
      wrapPhase("compact", compactedPath),
    );

    // VACUUM INTO loses WAL mode; restore the server boot setting.
    const [mode] = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ journal_mode: string }>`PRAGMA journal_mode = WAL`,
    ).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: compactedPath })),
      wrapPhase("compact", compactedPath),
    );
    if (mode?.journal_mode !== "wal") {
      return yield* new MigrateDevDbPhaseError({
        phase: "compact",
        databasePath: compactedPath,
        cause: new Error("Could not enable WAL on the compacted database."),
      });
    }
    const integrity = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ integrity_check: string }>`PRAGMA integrity_check`,
    ).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: compactedPath, readonly: true })),
      wrapPhase("compact", compactedPath),
    );
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      return yield* new MigrateDevDbPhaseError({
        phase: "compact",
        databasePath: compactedPath,
        cause: new Error(integrity.map((row) => row.integrity_check).join("\n")),
      });
    }
    const size = yield* Effect.gen(function* () {
      yield* fs.chmod(compactedPath, 0o600);
      const file = yield* fs.open(compactedPath, { flag: "r" });
      yield* file.sync;
      return (yield* file.stat).size;
    }).pipe(Effect.scoped, wrapPhase("compact", compactedPath));

    for (const file of sqlitePaths(databasePath)) {
      yield* checkDestination(file, "database");
    }
    yield* ensureServerStopped(databasePath);
    const syncDirectory =
      platform === "win32"
        ? Effect.void
        : fs.open(stateDir, { flag: "r" }).pipe(
            Effect.flatMap((directory) => directory.sync),
            Effect.scoped,
            Effect.catchIf(
              (error) => {
                const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
                return (
                  error.reason._tag === "PermissionDenied" ||
                  code === "EINVAL" ||
                  code === "ENOTSUP" ||
                  code === "ENOSYS"
                );
              },
              (error) => Effect.logWarning(error),
            ),
            wrapPhase("compact", databasePath),
          );
    const removeOldSidecars = Effect.forEach(SQLITE_SIDECARS, (suffix) =>
      fs.remove(`${databasePath}${suffix}`, { force: true }),
    ).pipe(Effect.andThen(syncDirectory), wrapPhase("compact", databasePath));
    const rename = fs.rename(compactedPath, databasePath).pipe(wrapPhase("compact", databasePath));
    yield* Effect.gen(function* () {
      if (!(yield* fs.exists(databasePath))) {
        return yield* removeOldSidecars.pipe(Effect.andThen(rename));
      }
      const oldDatabase = NodeSqliteClient.layer({ filename: databasePath });
      if (platform === "win32") {
        // Windows can reject renaming an open database. Let SQLite remove its own sidecars.
        yield* checkpointDatabase(databasePath, true).pipe(Effect.provide(oldDatabase));
        for (const suffix of SQLITE_SIDECARS) {
          if (yield* fs.exists(`${databasePath}${suffix}`)) {
            return yield* new MigrateDevDbDestinationBusyError({
              databasePath,
              reason: "wal-held",
            });
          }
        }
        return yield* rename;
      }
      yield* Effect.gen(function* () {
        const wasWal = yield* checkpointDatabase(databasePath, true);
        const sql = yield* SqlClient.SqlClient;
        // Closing the old handle must not unlink a sidecar opened by the replacement.
        const [mode] = yield* sql
          .unsafe<{ journal_mode: string }>("PRAGMA journal_mode=MEMORY")
          .unprepared.pipe(wrapPhase("compact", databasePath));
        if (mode?.journal_mode !== "memory") {
          return yield* new MigrateDevDbDestinationBusyError({ databasePath, reason: "wal-held" });
        }
        yield* removeOldSidecars.pipe(
          Effect.andThen(rename),
          Effect.onError(() =>
            wasWal
              ? sql.unsafe("PRAGMA journal_mode=WAL").unprepared.pipe(Effect.ignore({ log: true }))
              : Effect.void,
          ),
        );
      }).pipe(Effect.provide(oldDatabase));
    }).pipe(Effect.andThen(syncDirectory), Effect.uninterruptible);
    return {
      databasePath,
      sizeBytes: Number(size),
      projects: pruned.projects,
      eventCount: pruned.eventCount,
      executedMigrations: executedMigrations.map(([id, name]) => `${id}_${name}`),
    };
  },
  Effect.scoped,
  Effect.provide(SecureRandom.layerWebCrypto),
);

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(0)} KB`;

export const migrateDevDbCommand = Command.make(
  "migrate-dev-db",
  {
    projects: Flag.Int("projects").pipe(
      Flag.withDefault(5),
      Flag.withDescription("How many recently updated projects to keep."),
    ),
    threadsPerProject: Flag.Int("threads-per-project").pipe(
      Flag.withDefault(10),
      Flag.withDescription(
        "How many recent stopped threads, with their forks and subagents, to keep per project. A family with more threads than this is skipped.",
      ),
    ),
    baseDir: Flag.String("base-dir").pipe(
      Flag.optional,
      Flag.withDescription(
        "Isolated Hobotnica data directory (outside ~/.t3). Defaults to the current worktree's .hobotnica/dev.",
      ),
    ),
    source: Flag.String("source").pipe(
      Flag.optional,
      Flag.withDescription(
        "Required source database path (outside ~/.t3; omitted only with --drop-resumable).",
      ),
    ),
    dropResumable: Flag.String("drop-resumable").pipe(
      Flag.optional,
      Flag.withDescription(
        "Only drop, in place, the thread families a server started on this database would resume, and fail if any remain. Copies only; never the live database or ~/.t3.",
      ),
    ),
  },
  ({ projects, threadsPerProject, baseDir, source, dropResumable }) =>
    Effect.gen(function* () {
      if (Option.isSome(dropResumable)) {
        const dropped = yield* dropResumableFamilies(dropResumable.value);
        yield* Console.log(`Dropped ${dropped} resumable threads.`);
        return;
      }
      if (Option.isNone(source) || source.value.trim().length === 0) {
        return yield* new MigrateDevDbSourceRequiredError();
      }
      const result = yield* runMigrateDevDb({
        projects,
        threadsPerProject,
        baseDir: Option.getOrUndefined(baseDir),
        source: source.value,
      });
      yield* Console.log("");
      yield* Console.log(
        `Dev database ready: ${result.databasePath} (${formatSize(result.sizeBytes)})`,
      );
      for (const project of result.projects) {
        yield* Console.log(`  ${project.title}: ${project.threads} threads`);
      }
      yield* Console.log(`  ${result.eventCount} orchestration events kept`);
      yield* Console.log(
        result.executedMigrations.length === 0
          ? "  Migrations: already current (no new migrations in this checkout)"
          : `  Migrations applied: ${result.executedMigrations.join(", ")}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Rebuild the worktree dev database from a pruned snapshot of an explicit source database (outside ~/.t3), then run migrations.",
  ),
);

if (import.meta.main) {
  Command.run(migrateDevDbCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

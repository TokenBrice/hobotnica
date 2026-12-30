// @effect-diagnostics nodeBuiltinImport:off -- Release swaps need native SQLite backup and worker thread operations.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as NodeWorkerThreads from "node:worker_threads";
import {
  assertNoStockSqliteHardlinkSync,
  assertNotStockT3HomeSync,
} from "@hobotnica/shared/devHome";
import * as Effect from "effect/Effect";

import type * as ServerConfig from "../../config.ts";
import {
  type Activation,
  type Metadata,
  activationPath,
  handoffMarker,
  io,
  pointer,
  privateDirectory,
  promised,
  pruneUnstampedBaselines,
  readActivation,
  releaseMetadata,
  removeEach,
  removeHandoffMarker,
  safePath,
  setPointer,
  writeActivation,
} from "./releaseStore.ts";

export const databasePath = (config: ServerConfig.ServerConfig["Service"]) => {
  const base = assertNotStockT3HomeSync(config.baseDir);
  const db = safePath(base, NodePath.relative(config.baseDir, config.dbPath));
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    safePath(base, NodePath.relative(base, db + suffix));
  }
  assertNoStockSqliteHardlinkSync(db);
  return db;
};

export const checkpoint = (db: NodeSqlite.DatabaseSync) => {
  db.exec("PRAGMA busy_timeout = 5000");
  const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (result?.busy !== 0) throw new Error("Could not checkpoint the state database.");
};

const appliedMigration = (db: NodeSqlite.DatabaseSync) => {
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name = 'effect_sql_migrations' AND type = 'table'",
      )
      .get() === undefined
  ) {
    return 0;
  }
  return Number(
    db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get()?.id ?? 0,
  );
};

const MAX_RETAINED_BACKUPS = 3;
const PRE_MIGRATION_BACKUP_PATTERN = /^pre-migration-(\d+)-to-(\d+)\.sqlite$/;

const backupPath = (config: ServerConfig.ServerConfig["Service"], from: number, to: number) => {
  const dir = safePath(assertNotStockT3HomeSync(config.baseDir), "backups");
  const backup = safePath(dir, `pre-migration-${from}-to-${to}.sqlite`);
  assertNoStockSqliteHardlinkSync(backup);
  return backup;
};

const prunePreMigrationBackups = (config: ServerConfig.ServerConfig["Service"], dir: string) => {
  const backupsDir = safePath(assertNotStockT3HomeSync(config.baseDir), "backups");
  if (!NodeFS.existsSync(backupsDir)) return;
  const active = readActivation(dir)?.backup;
  const protectedName =
    active === undefined ? undefined : `pre-migration-${active.from}-to-${active.to}.sqlite`;
  const entries = NodeFS.readdirSync(backupsDir, { withFileTypes: true })
    .flatMap((entry) => {
      if (!entry.isFile()) return [];
      const match = PRE_MIGRATION_BACKUP_PATTERN.exec(entry.name);
      if (match === null) return [];
      const fullPath = safePath(backupsDir, entry.name);
      return [
        {
          name: entry.name,
          fullPath,
          from: Number(match[1]),
          to: Number(match[2]),
          mtimeMs: NodeFS.statSync(fullPath).mtimeMs,
        },
      ];
    })
    .sort(
      (left, right) =>
        Number(right.name === protectedName) - Number(left.name === protectedName) ||
        right.mtimeMs - left.mtimeMs ||
        right.to - left.to ||
        right.from - left.from,
    );
  removeEach(
    entries.slice(MAX_RETAINED_BACKUPS).map(({ fullPath }) => fullPath),
    (file) => NodeFS.rmSync(file, { force: true }),
  );
};

const DIAGNOSTIC_MARKER = ".hobotnica-update-diagnostic";
const databaseFiles = (dbPath: string) =>
  ["", "-wal", "-shm", "-journal"].map((suffix) => dbPath + suffix);

const createDiagnosticDirectory = (dbPath: string) => {
  const directory = NodeFS.mkdtempSync(`${dbPath}.failed-`);
  NodeFS.writeFileSync(
    NodePath.join(directory, DIAGNOSTIC_MARKER),
    NodePath.basename(directory) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  return directory;
};

// The marker names its own directory, so a renamed or copied diagnostic belongs to the operator,
// as does one holding any file the updater did not write.
const isUpdaterDiagnostic = (directory: string, dbPath: string) => {
  try {
    const expected = new Set([
      DIAGNOSTIC_MARKER,
      ...databaseFiles(dbPath).map((file) => NodePath.basename(file)),
    ]);
    return (
      NodeFS.readdirSync(directory, { withFileTypes: true }).every(
        (entry) => entry.isFile() && expected.has(entry.name),
      ) &&
      NodeFS.readFileSync(NodePath.join(directory, DIAGNOSTIC_MARKER), "utf8") ===
        NodePath.basename(directory) + "\n"
    );
  } catch {
    return false;
  }
};

const pruneFailedDatabaseCopies = (dbPath: string) => {
  const parentDir = NodePath.dirname(dbPath);
  if (!NodeFS.existsSync(parentDir)) return;
  const prefix = `${NodePath.basename(dbPath)}.failed-`;
  const entries = NodeFS.readdirSync(parentDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => safePath(parentDir, entry.name))
    .filter((directory) => isUpdaterDiagnostic(directory, dbPath))
    .map((directory) => ({ directory, mtimeMs: NodeFS.lstatSync(directory).mtimeMs }))
    .sort(
      (left, right) =>
        right.mtimeMs - left.mtimeMs || right.directory.localeCompare(left.directory),
    );
  removeEach(
    entries.slice(MAX_RETAINED_BACKUPS).map(({ directory }) => directory),
    (directory) => NodeFS.rmSync(directory, { recursive: true, force: true }),
  );
};

/**
 * Applies the retention limits. Call it only once the selected release is ready: until then a failed
 * restart can reinstate an earlier activation and need its backup. Failures wait for the next update.
 */
export const pruneRetained = Effect.fn("ReleaseUpdate.pruneRetained")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
) {
  const steps = [
    ["pre-migration backups", () => prunePreMigrationBackups(config, dir)],
    ["failed database copies", () => pruneFailedDatabaseCopies(databasePath(config))],
    ["unstamped baselines", () => pruneUnstampedBaselines(dir)],
  ] as const;
  for (const [label, prune] of steps) {
    yield* io(prune).pipe(
      Effect.catch((error) => Effect.logWarning(`Could not prune ${label}: ${error.message}`)),
    );
  }
});

export const prepareActivation = Effect.fn("ReleaseUpdate.prepareActivation")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  to: string,
  pending: "cli" | "handoff",
) {
  return yield* promised(async () => {
    const metadata = releaseMetadata(dir, to);
    const from = pointer(dir, "current");
    const dbPath = databasePath(config);
    const noDatabase = !NodeFS.existsSync(dbPath);
    let backup: Activation["backup"];
    if (!noDatabase) {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        checkpoint(db);
        const version = appliedMigration(db);
        if (version > metadata.schemaVersion) {
          throw new Error(
            `Release ${to} supports migration ${metadata.schemaVersion}, but the database is at ${version}. Use update rollback to restore the matching backup.`,
          );
        }
        if (version < metadata.schemaVersion) {
          const file = backupPath(config, version, metadata.schemaVersion);
          privateDirectory(NodePath.dirname(file));
          const temporary = `${file}.${NodeCrypto.randomUUID()}.tmp`;
          try {
            NodeFS.closeSync(NodeFS.openSync(temporary, "wx", 0o600));
            await NodeSqlite.backup(db, temporary);
            NodeFS.renameSync(temporary, file);
            backup = { from: version, to: metadata.schemaVersion };
          } finally {
            NodeFS.rmSync(temporary, { force: true });
          }
        }
      } finally {
        db.close();
      }
    }
    const existing = readActivation(dir);
    if (
      pending === "handoff" &&
      existing?.pending !== "ready" &&
      NodeFS.existsSync(handoffMarker(dir))
    ) {
      throw new Error("An unresolved handoff marker already exists.");
    }
    const activation: Activation = {
      from,
      to,
      pending,
      ...(backup === undefined ? {} : { backup }),
      ...(noDatabase ? { noDatabase: true } : {}),
    };
    if (pending === "handoff" && existing?.pending === "ready") removeHandoffMarker(dir);
    writeActivation(dir, activation);
    setPointer(dir, "previousRelease", from);
    if (pending === "handoff")
      NodeFS.writeFileSync(handoffMarker(dir), "", { mode: 0o600, flag: "wx" });
    setPointer(dir, "current", to);
    const staged = pointer(dir, "staged");
    if (staged === to || staged === from) setPointer(dir, "staged", null);
    return { activation, metadata };
  });
});

// Keep PRAGMA integrity_check off the main thread so proper-lockfile lease heartbeats never stall.
const verifyBackupInWorker = (backup: string, expectedFrom: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const url = NodeURL.pathToFileURL(backup);
    url.searchParams.set("immutable", "1");
    const worker = new NodeWorkerThreads.Worker(
      `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const db = new DatabaseSync(workerData.url, { readOnly: true });
try {
  const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE name = 'effect_sql_migrations' AND type = 'table'")
    .get();
  const migration = hasTable === undefined
    ? 0
    : Number(db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get()?.id ?? 0);
  parentPort.postMessage({ ok: integrity === "ok" && migration === workerData.expectedFrom });
} finally {
  db.close();
}
`,
      { eval: true, workerData: { url: url.href, expectedFrom } },
    );
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onAbort = () => {
      void worker.terminate();
      finish(new Error("Backup integrity check was cancelled."));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (result: { readonly ok?: boolean }) => {
      if (result.ok === true) finish();
      else finish(new Error(`The pre-migration backup is invalid: ${backup}.`));
    });
    worker.once("error", (error) =>
      finish(error instanceof Error ? error : new Error(String(error))),
    );
    worker.once("exit", (code) => {
      if (!settled) {
        finish(new Error(`Backup integrity check failed with exit code ${code}: ${backup}.`));
      }
    });
  });

export type RestorableValidation = {
  readonly previous: Metadata | null;
  readonly backup: string | undefined;
};

export const validateRestorable = Effect.fn("ReleaseUpdate.validateRestorable")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  activation: Activation,
) {
  const { previous, backup, expectedFrom } = yield* io(() => {
    const { from, to } = activation;
    const previous = from === null ? null : releaseMetadata(dir, from);
    const selected = pointer(dir, "current");
    if (selected !== to) {
      if (selected !== from || activation.pending === "ready") {
        throw new Error("The active release differs from the recorded activation.");
      }
      return { previous, backup: undefined, expectedFrom: undefined };
    }
    const backup =
      activation.backup === undefined
        ? undefined
        : backupPath(config, activation.backup.from, activation.backup.to);
    if (backup !== undefined) {
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sidecar = safePath(NodePath.dirname(backup), NodePath.basename(backup) + suffix);
        if (NodeFS.existsSync(sidecar)) throw new Error(`Unexpected backup sidecar: ${sidecar}.`);
      }
    }
    return { previous, backup, expectedFrom: activation.backup?.from };
  });
  if (backup !== undefined && expectedFrom !== undefined) {
    yield* promised((signal) => verifyBackupInWorker(backup, expectedFrom, signal));
  }
  return { previous, backup };
});

export const prepareRestoration = (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  activation: Activation,
  forceBackup: boolean,
  { previous, backup }: RestorableValidation,
) => {
  const { from, to } = activation;
  const selected = pointer(dir, "current");
  if (selected !== to) {
    if (selected !== from || activation.pending === "ready") {
      throw new Error("The active release differs from the recorded activation.");
    }
    const clearPrevious = pointer(dir, "previousRelease") === from;
    return () => {
      if (clearPrevious) setPointer(dir, "previousRelease", null);
      removeHandoffMarker(dir);
      NodeFS.rmSync(activationPath(dir), { force: true });
      return previous;
    };
  }
  const dbPath = databasePath(config);
  const clearStaged = pointer(dir, "staged") === from;
  const restoreDatabase = backup !== undefined || (activation.noDatabase === true && forceBackup);
  const files = databaseFiles(dbPath);
  if (restoreDatabase) {
    const candidates = files.filter((file) => NodeFS.existsSync(file));
    if (candidates.length !== 0) {
      const diagnostic = createDiagnosticDirectory(dbPath);
      for (const file of candidates) {
        assertNoStockSqliteHardlinkSync(file);
        const copy = NodePath.join(diagnostic, NodePath.basename(file));
        NodeFS.copyFileSync(file, copy, NodeFS.constants.COPYFILE_EXCL);
        NodeFS.chmodSync(copy, 0o600);
      }
    }
  } else if (previous !== null && NodeFS.existsSync(dbPath)) {
    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const schemaVersion = appliedMigration(db);
      if (schemaVersion > previous.schemaVersion)
        throw new Error(`Rollback requires the pre-migration backup for schema ${schemaVersion}.`);
    } finally {
      db.close();
    }
  }
  let stagedDb: string | undefined;
  if (backup !== undefined) {
    const temporary = `${dbPath}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      NodeFS.copyFileSync(backup, temporary, NodeFS.constants.COPYFILE_EXCL);
      NodeFS.chmodSync(temporary, 0o600);
      stagedDb = temporary;
    } catch (error) {
      NodeFS.rmSync(temporary, { force: true });
      throw error;
    }
  }
  return () => {
    try {
      if (stagedDb !== undefined) {
        NodeFS.renameSync(stagedDb, dbPath);
        for (const sidecar of files.slice(1)) NodeFS.rmSync(sidecar, { force: true });
      } else if (restoreDatabase) {
        for (const file of files) NodeFS.rmSync(file, { force: true });
      }
    } finally {
      if (stagedDb !== undefined) NodeFS.rmSync(stagedDb, { force: true });
    }
    setPointer(dir, "current", from);
    setPointer(dir, "previousRelease", null);
    if (clearStaged) setPointer(dir, "staged", null);
    removeHandoffMarker(dir);
    NodeFS.rmSync(activationPath(dir), { force: true });
    return previous;
  };
};

export const restoreActivation = Effect.fn("ReleaseUpdate.restoreActivation")(function* (
  config: ServerConfig.ServerConfig["Service"],
  dir: string,
  activation: Activation,
) {
  const restorable = yield* validateRestorable(config, dir, activation);
  return yield* io(() => prepareRestoration(config, dir, activation, true, restorable)());
});

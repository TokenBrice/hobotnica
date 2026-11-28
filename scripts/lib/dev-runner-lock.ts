// @effect-diagnostics nodeBuiltinImport:off - The supervisor lock is a native SQLite handle held for the runner's lifetime.
import * as NodeSqlite from "node:sqlite";

import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class DevRunnerStateDirInUseError extends Schema.TaggedError<DevRunnerStateDirInUseError>()(
  "DevRunnerStateDirInUseError",
  { stateDir: Schema.String, owner: Schema.String },
) {
  override get message(): string {
    return `Another dev runner already uses ${this.stateDir} (${this.owner}). Stop it, or pass --home-dir to use a separate Hobotnica home.`;
  }
}

export class DevRunnerLockError extends Schema.TaggedError<DevRunnerLockError>()(
  "DevRunnerLockError",
  { stateDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not lock ${this.stateDir} for this dev runner.`;
  }
}

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

/**
 * One dev runner per state directory: its server restarts on every file change,
 * and the server's own ownership lock would hand the directory to whichever
 * runner restarts first. The OS releases this lock when the runner exits.
 */
export const acquireDevRunnerLock = Effect.fn("dev-runner.acquireDevRunnerLock")(function* (
  stateDir: string,
  owner: string,
) {
  const resolvedStateDir = yield* assertNotStockT3Home(stateDir);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rawOwnerPath = path.join(resolvedStateDir, "dev-runner-owner.txt");
  const ownerPath = yield* assertNotStockT3Home(rawOwnerPath);
  const rawLockPath = path.join(resolvedStateDir, "dev-runner.sqlite");
  const lockPath = yield* assertNotStockT3Home(rawLockPath);
  for (const suffix of ["-journal", "-wal", "-shm"] as const) {
    yield* assertNotStockT3Home(`${rawLockPath}${suffix}`);
    if (lockPath !== rawLockPath) {
      yield* assertNotStockT3Home(`${lockPath}${suffix}`);
    }
  }
  yield* fs
    .makeDirectory(resolvedStateDir, { recursive: true })
    .pipe(
      Effect.mapError((cause) => new DevRunnerLockError({ stateDir: resolvedStateDir, cause })),
    );
  const opened = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(lockPath);
        try {
          db.exec("BEGIN EXCLUSIVE;");
          return { db, busy: false };
        } catch (cause) {
          db.close();
          if (isSqliteBusy(cause)) return { db: undefined, busy: true };
          throw cause;
        }
      },
      catch: (cause) => new DevRunnerLockError({ stateDir: resolvedStateDir, cause }),
    }),
    ({ db }) => Effect.sync(() => db?.close()),
  );
  if (opened.busy) {
    const recorded = yield* fs.readFileString(ownerPath).pipe(Effect.orElseSucceed(() => ""));
    return yield* new DevRunnerStateDirInUseError({
      stateDir: resolvedStateDir,
      owner: recorded.trim() || "owner unknown",
    });
  }
  yield* fs
    .writeFileString(ownerPath, owner)
    .pipe(
      Effect.mapError((cause) => new DevRunnerLockError({ stateDir: resolvedStateDir, cause })),
    );
});

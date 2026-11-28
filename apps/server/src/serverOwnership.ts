// @effect-diagnostics nodeBuiltinImport:off - The ownership lock is a native SQLite handle held for the server's lifetime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@hobotnica/contracts";
import {
  assertNoStockSqliteHardlinkSync,
  assertNotStockT3Home,
  assertNotStockT3HomeSync,
  StockT3HomeForbiddenError,
} from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";
import * as ProcessRunner from "./processRunner.ts";
import {
  clearPersistedServerRuntimeState,
  isProcessAlive,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
  type PersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

export class ServerAlreadyRunningError extends Schema.TaggedError<ServerAlreadyRunningError>()(
  "ServerAlreadyRunningError",
  { stateDir: Schema.String },
) {
  // Distinct exit codes let supervisors stop restarting an already-owned server.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return `A Hobotnica server already owns ${this.stateDir}. Stop that server, or use a separate data directory, then retry. No server was stopped. server-owner.sqlite is the ownership lock; do not delete it while a server is running.`;
  }
}

export class ServerOwnershipError extends Schema.TaggedError<ServerOwnershipError>()(
  "ServerOwnershipError",
  { stateDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not acquire server ownership of ${this.stateDir}.`;
  }
}

const isStockT3HomeForbiddenError = Schema.is(StockT3HomeForbiddenError);

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

// Pre-lock servers publish only runtime state; require start-time proof of PID reuse before treating it as stale.
const legacyOwnerIsLive = Effect.fn("legacyOwnerIsLive")(function* (
  state: PersistedServerRuntimeState,
) {
  if (!isProcessAlive(state.pid)) return false;
  const recordedAt = Date.parse(state.startedAt);
  if (!Number.isFinite(recordedAt)) return true;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      ...legacyOwnerStartTimeCommand(state.pid, platform, yield* HostProcess.Environment),
      timeout: Duration.seconds(2),
      maxOutputBytes: 16_384,
    })
    .pipe(Effect.option);
  return legacyOwnerStartedBeforeRecord(
    Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
    recordedAt,
    platform,
  );
});

const ownershipLockPath = (stateDir: string) => NodePath.join(stateDir, "server-owner.sqlite");

/**
 * The lock is an exclusive transaction on `server-owner.sqlite`, which never
 * holds data and must never be unlinked: the OS releases it when the process
 * exits, even on SIGKILL, so a crashed owner never blocks the next start.
 */
const openOwnershipLock = Effect.fn("openOwnershipLock")(function* (
  stateDir: string,
  homeDir: string,
  cwd: string,
) {
  const resolvedStateDir = yield* assertNotStockT3Home(stateDir, { homeDir, cwd });
  const rawLockPath = ownershipLockPath(resolvedStateDir);
  const lockPath = yield* assertNotStockT3Home(rawLockPath, { homeDir, cwd });
  for (const suffix of ["-journal", "-wal", "-shm"] as const) {
    yield* assertNotStockT3Home(`${rawLockPath}${suffix}`, { homeDir, cwd });
    if (lockPath !== rawLockPath) {
      yield* assertNotStockT3Home(`${lockPath}${suffix}`, { homeDir, cwd });
    }
  }
  return yield* Effect.try({
    try: () => {
      const guardedLockPath = assertNotStockT3HomeSync(rawLockPath, { homeDir, cwd });
      assertNoStockSqliteHardlinkSync(guardedLockPath, { homeDir, cwd });
      NodeFS.mkdirSync(resolvedStateDir, { recursive: true });
      let before = NodeFS.statSync(guardedLockPath, { bigint: true, throwIfNoEntry: false });
      if (before === undefined) {
        NodeFS.closeSync(NodeFS.openSync(guardedLockPath, "a", 0o644));
        before = NodeFS.statSync(guardedLockPath, { bigint: true });
      }
      const db = new NodeSqlite.DatabaseSync(guardedLockPath);
      try {
        // An idle service launcher probes this lock for a moment; wait out that probe.
        db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
        const identity = NodeFS.statSync(guardedLockPath, { bigint: true });
        return {
          db,
          lockPath: guardedLockPath,
          identity,
          replacedDuringAcquire: before.dev !== identity.dev || before.ino !== identity.ino,
        };
      } catch (cause) {
        db.close();
        throw cause;
      }
    },
    catch: (cause) =>
      isStockT3HomeForbiddenError(cause)
        ? cause
        : isSqliteBusy(cause)
          ? new ServerAlreadyRunningError({ stateDir: resolvedStateDir })
          : new ServerOwnershipError({ stateDir: resolvedStateDir, cause }),
  });
});

/** Whether a running server holds the ownership lock. Read-only, so it never creates the lock file. */
export const isServerOwnershipHeld = (statePath: string): boolean => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    const lockPath = assertNotStockT3HomeSync(ownershipLockPath(NodePath.dirname(statePath)));
    db = new NodeSqlite.DatabaseSync(lockPath, {
      readOnly: true,
      timeout: 0,
    });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
    return false;
  } catch (cause) {
    return isSqliteBusy(cause);
  } finally {
    db?.close();
  }
};

/** Hold only the ownership lock until the scope closes, without claiming the runtime state. */
export const holdServerOwnershipLock = Effect.fn("holdServerOwnershipLock")(function* (
  statePath: string,
) {
  const homeDir = yield* HostProcess.HomeDirectory;
  const cwd = yield* HostProcess.WorkingDirectory;
  yield* assertNotStockT3Home(statePath, { homeDir, cwd });
  const stateDir = yield* assertNotStockT3Home(NodePath.dirname(statePath), { homeDir, cwd });
  yield* Effect.acquireRelease(openOwnershipLock(stateDir, homeDir, cwd), ({ db }) =>
    Effect.sync(() => db.close()),
  );
});

/** Hold an exclusive lock on the state directory until the scope closes. */
export const acquireServerOwnership = Effect.fn("acquireServerOwnership")(function* (
  statePath: string,
) {
  const homeDir = yield* HostProcess.HomeDirectory;
  const cwd = yield* HostProcess.WorkingDirectory;
  yield* assertNotStockT3Home(statePath, { homeDir, cwd });
  const displayStateDir = NodePath.resolve(cwd, NodePath.dirname(statePath));
  const stateDir = yield* assertNotStockT3Home(NodePath.dirname(statePath), { homeDir, cwd });
  const random = yield* SecureRandom.SecureRandom;
  const ownerId = yield* random
    .uuidV4()
    .pipe(Effect.mapError((cause) => new ServerOwnershipError({ stateDir, cause })));
  const displayLockPath = ownershipLockPath(displayStateDir);
  const lock = yield* Effect.acquireRelease(openOwnershipLock(stateDir, homeDir, cwd), ({ db }) =>
    readPersistedServerRuntimeState(statePath).pipe(
      Effect.flatMap((state) =>
        Option.isSome(state) && state.value.ownerId === ownerId
          ? clearPersistedServerRuntimeState(statePath)
          : Effect.void,
      ),
      Effect.ignore({ log: true }),
      Effect.ensuring(Effect.sync(() => db.close())),
    ),
  );

  const previous = yield* readPersistedServerRuntimeState(statePath).pipe(
    Effect.orElseSucceed(() => Option.none<PersistedServerRuntimeState>()),
  );
  if (
    Option.isSome(previous) &&
    previous.value.ownerId === undefined &&
    (yield* legacyOwnerIsLive(previous.value))
  ) {
    return yield* new ServerAlreadyRunningError({ stateDir });
  }

  yield* Effect.gen(function* () {
    let lost = lock.replacedDuringAcquire;
    let statWarningLogged = false;
    while (!lost) {
      yield* Effect.sleep("5 seconds");
      // Closing another descriptor for this inode releases SQLite's POSIX locks. Stat by path only.
      const current = yield* Effect.sync(() => {
        try {
          return NodeFS.statSync(lock.lockPath, { bigint: true, throwIfNoEntry: false });
        } catch (cause) {
          return cause instanceof Error && "code" in cause ? String(cause.code) : "unknown";
        }
      });
      if (typeof current === "string") {
        if (!statWarningLogged) {
          yield* Effect.logWarning(
            `Cannot check server ownership lock at ${displayLockPath} (${current}).`,
          );
          statWarningLogged = true;
        }
        continue;
      }
      statWarningLogged = false;
      lost =
        current === undefined ||
        current.dev !== lock.identity.dev ||
        current.ino !== lock.identity.ino;
    }
    yield* Effect.logError(
      `Server ownership lock at ${displayLockPath} was deleted or replaced. Another server may now share this Hobotnica home. Stop any other server using this home, then restart this server. Do not delete server-owner.sqlite while a server is running.`,
    );
  }).pipe(Effect.forkScoped);

  return {
    publish: (state: PersistedServerRuntimeState) =>
      persistServerRuntimeState({ path: statePath, state: { ...state, ownerId } }),
  };
});

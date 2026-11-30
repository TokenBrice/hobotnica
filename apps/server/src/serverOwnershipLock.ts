// @effect-diagnostics nodeBuiltinImport:off - Probe the native SQLite lock without creating or writing its file.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import {
  assertNoStockSqliteHardlinkSync,
  assertNotStockT3HomeSync,
} from "@hobotnica/shared/devHome";

export const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

export const ownershipLockPath = (stateDir: string) =>
  NodePath.join(stateDir, "server-owner.sqlite");

/** Whether a running server holds the ownership lock. Read-only, so it never creates the lock file. */
export const isServerOwnershipHeld = (statePath: string): boolean => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    const lockPath = assertNotStockT3HomeSync(ownershipLockPath(NodePath.dirname(statePath)));
    assertNoStockSqliteHardlinkSync(lockPath);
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

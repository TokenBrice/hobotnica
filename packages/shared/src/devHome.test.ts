// @effect-diagnostics nodeBuiltinImport:off - builds real worktree layouts on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import * as HostProcess from "./HostProcess.ts";
import {
  assertNoStockSqliteHardlink,
  assertNoStockSqliteHardlinkSync,
  assertNotStockT3Home,
  assertNotStockT3HomeSync,
  resolveGitWorktreePath,
  resolveWorktreeHobotnicaHome,
  resolveWorktreeT3Home,
} from "./devHome.ts";
import { symlinksSupported } from "./testing/symlinks.ts";

const readOsUserHomeDir = (): string => {
  try {
    return NodeOS.userInfo().homedir.trim();
  } catch {
    return "";
  }
};

const makeRepo = (
  kind:
    | "worktree"
    | "checkout"
    | "bare"
    | "submodule"
    | "unreadable-git-file"
    | "bare-repo-worktree"
    | "custom-common-dir-worktree",
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-devhome-"));
      if (kind === "worktree") {
        NodeFS.writeFileSync(NodePath.join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
      } else if (kind === "bare-repo-worktree") {
        NodeFS.writeFileSync(NodePath.join(root, ".git"), "gitdir: /srv/myrepo.git/worktrees/x\n");
      } else if (kind === "custom-common-dir-worktree") {
        NodeFS.writeFileSync(NodePath.join(root, ".git"), "gitdir: /srv/store/worktrees/x\n");
      } else if (kind === "submodule") {
        NodeFS.writeFileSync(NodePath.join(root, ".git"), "gitdir: ../.git/modules/sub\n");
      } else if (kind === "unreadable-git-file") {
        NodeFS.writeFileSync(NodePath.join(root, ".git"), "not a gitdir pointer\n");
      } else if (kind === "checkout") {
        NodeFS.mkdirSync(NodePath.join(root, ".git"));
      }
      const nested = NodePath.join(root, "apps", "web", "src");
      NodeFS.mkdirSync(nested, { recursive: true });
      return { root, nested };
    }),
    ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  );

describe("resolveGitWorktreePath", () => {
  it.effect("finds a worktree root from a nested directory", () =>
    Effect.gen(function* () {
      const { root, nested } = yield* makeRepo("worktree");
      assert.equal(yield* resolveGitWorktreePath(nested), NodePath.resolve(root));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a main checkout as not a linked worktree", () =>
    Effect.gen(function* () {
      const { nested } = yield* makeRepo("checkout");
      assert.equal(yield* resolveGitWorktreePath(nested), undefined);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a submodule as not a linked worktree", () =>
    Effect.gen(function* () {
      const { nested } = yield* makeRepo("submodule");
      assert.equal(yield* resolveGitWorktreePath(nested), undefined);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finds a worktree of a bare repository", () =>
    Effect.gen(function* () {
      const { root, nested } = yield* makeRepo("bare-repo-worktree");
      assert.equal(yield* resolveGitWorktreePath(nested), NodePath.resolve(root));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("resolveWorktreeHobotnicaHome", () => {
  it.effect("answers with .hobotnica/dev before the dev runner creates it", () =>
    Effect.gen(function* () {
      const { root, nested } = yield* makeRepo("worktree");
      const home = yield* resolveWorktreeHobotnicaHome(nested);
      const compat = yield* resolveWorktreeT3Home(nested);
      const expected = NodePath.join(NodePath.resolve(root), ".hobotnica", "dev");
      assert.equal(home, expected);
      assert.equal(compat, expected);
      assert.isFalse(NodeFS.existsSync(home ?? ""));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("assertNotStockT3Home", () => {
  it.effect("allows Hobotnica prod/dev paths and sibling directories", () =>
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
      );
      const prod = NodePath.join(home, ".local", "share", "hobotnica");
      const sibling = NodePath.join(home, ".t3-backup");
      assert.equal(
        yield* assertNotStockT3Home(prod).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        ),
        prod,
      );
      assert.equal(
        yield* assertNotStockT3Home(sibling).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        ),
        sibling,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("rejects explicit, nested, and relative paths into ~/.t3", () =>
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
      );
      for (const candidate of [
        "~/.t3",
        "~/.t3/userdata",
        NodePath.join(home, ".t3", "dev"),
        ".t3",
      ]) {
        const error = yield* assertNotStockT3Home(candidate).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, home),
          Effect.flip,
        );
        assert.equal(error._tag, "StockT3HomeForbiddenError");
      }
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects direct, nested non-existent, and dangling symlinks into ~/.t3",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-sym-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        const home = NodePath.join(root, "home");
        NodeFS.mkdirSync(home, { recursive: true });
        const stockT3 = NodePath.join(home, ".t3");

        // Dangling symlink before ~/.t3 even exists.
        const dangling = NodePath.join(root, "dangling-t3");
        NodeFS.symlinkSync(stockT3, dangling);
        for (const candidate of [dangling, NodePath.join(dangling, "userdata", "nested")]) {
          const error = yield* assertNotStockT3Home(candidate).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.flip,
          );
          assert.equal(error._tag, "StockT3HomeForbiddenError");
        }

        // Real ~/.t3 target + nested non-existent subpath + symlink/.. traversal.
        NodeFS.mkdirSync(NodePath.join(home, "sub"), { recursive: true });
        NodeFS.mkdirSync(stockT3, { recursive: true });
        const linkToSub = NodePath.join(root, "link-sub");
        NodeFS.symlinkSync(NodePath.join(home, "sub"), linkToSub);
        for (const candidate of [
          dangling,
          NodePath.join(dangling, "new-child"),
          `${linkToSub}/../.t3`,
        ]) {
          const error = yield* assertNotStockT3Home(candidate).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.flip,
          );
          assert.equal(error._tag, "StockT3HomeForbiddenError");
        }
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!symlinksSupported)(
    "returns the canonical resolved path for allowed symlinks",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-canon-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        const home = NodePath.join(root, "home");
        const allowedTarget = NodePath.join(root, "real-hobotnica");
        const allowedLink = NodePath.join(root, "link-hobotnica");
        NodeFS.mkdirSync(home, { recursive: true });
        NodeFS.mkdirSync(allowedTarget, { recursive: true });
        NodeFS.symlinkSync(allowedTarget, allowedLink);

        const resolvedEffect = yield* assertNotStockT3Home(
          NodePath.join(allowedLink, "userdata", "new-leaf"),
        ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        const resolvedSync = assertNotStockT3HomeSync(
          NodePath.join(allowedLink, "userdata", "new-leaf"),
          { homeDir: home },
        );
        const expected = NodePath.join(allowedTarget, "userdata", "new-leaf");
        assert.equal(resolvedEffect, expected);
        assert.equal(resolvedSync, expected);
      }).pipe(Effect.scoped),
  );

  it.effect("fails closed when homeDir is empty or whitespace", () =>
    Effect.gen(function* () {
      const candidate = NodePath.join(NodeOS.tmpdir(), "hobotnica-empty-home-check");
      for (const emptyHome of ["", "   "]) {
        const error = yield* assertNotStockT3Home(candidate).pipe(
          Effect.provideService(HostProcess.HomeDirectory, emptyHome),
          Effect.flip,
        );
        assert.equal(error._tag, "StockT3HomeForbiddenError");
        assert.throws(
          () => assertNotStockT3HomeSync(candidate, { homeDir: emptyHome }),
          /cannot determine home directory/,
        );
        const hardlinkError = yield* assertNoStockSqliteHardlink(
          NodePath.join(candidate, "statev2.sqlite"),
        ).pipe(Effect.provideService(HostProcess.HomeDirectory, emptyHome), Effect.flip);
        assert.equal(hardlinkError._tag, "StockT3HomeForbiddenError");
      }
    }),
  );

  it.effect("always forbids OS userInfo().homedir/.t3 even when homeDir is overridden", () =>
    Effect.gen(function* () {
      const osUserHome = readOsUserHomeDir();
      if (osUserHome.length === 0) return;

      const syntheticHome = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-oshome-"),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(syntheticHome, { recursive: true, force: true })),
      );

      const error = yield* assertNotStockT3Home(NodePath.join(osUserHome, ".t3", "userdata")).pipe(
        Effect.provideService(HostProcess.HomeDirectory, syntheticHome),
        Effect.flip,
      );
      assert.equal(error._tag, "StockT3HomeForbiddenError");
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
    "resolves POSIX symlink filenames containing literal backslashes as a single component",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-backslash-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
        );
        const home = NodePath.join(root, "home");
        const stockT3 = NodePath.join(home, ".t3");
        NodeFS.mkdirSync(stockT3, { recursive: true });

        const backslashLink = NodePath.join(root, "a\\b");
        NodeFS.symlinkSync(stockT3, backslashLink);

        for (const candidate of [backslashLink, NodePath.join(backslashLink, "userdata")]) {
          const error = yield* assertNotStockT3Home(candidate).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.flip,
          );
          assert.equal(error._tag, "StockT3HomeForbiddenError");
        }
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!symlinksSupported)(
    "fails closed on symlink loops and unreadable directory lstat errors",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-fail-"));
        const lockedDir = NodePath.join(root, "locked");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              NodeFS.chmodSync(lockedDir, 0o700);
            } catch {}
            NodeFS.rmSync(root, { recursive: true, force: true });
          }),
        );
        const home = NodePath.join(root, "home");
        NodeFS.mkdirSync(home, { recursive: true });

        const loopA = NodePath.join(root, "loop-a");
        const loopB = NodePath.join(root, "loop-b");
        NodeFS.symlinkSync(loopB, loopA);
        NodeFS.symlinkSync(loopA, loopB);
        const loopError = yield* assertNotStockT3Home(NodePath.join(loopA, "userdata")).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.flip,
        );
        assert.equal(loopError._tag, "StockT3HomeForbiddenError");

        // Root bypasses directory permission checks, so skip EACCES assertion under uid 0.
        if (HostProcess.Platform.defaultValue() !== "win32" && process.getuid?.() !== 0) {
          NodeFS.mkdirSync(lockedDir, { recursive: true });
          NodeFS.chmodSync(lockedDir, 0o000);
          const eaccesError = yield* assertNotStockT3Home(
            NodePath.join(lockedDir, "child", "userdata"),
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, home), Effect.flip);
          assert.equal(eaccesError._tag, "StockT3HomeForbiddenError");
        }
      }).pipe(Effect.scoped),
  );

  it.effect("rejects SQLite database and WAL/SHM hardlinks sharing an inode with stock ~/.t3", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-guard-hardlink-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      const home = NodePath.join(root, "home");
      const stockUserdata = NodePath.join(home, ".t3", "userdata");
      const hobotnicaUserdata = NodePath.join(home, ".local", "share", "hobotnica", "userdata");
      NodeFS.mkdirSync(stockUserdata, { recursive: true });
      NodeFS.mkdirSync(hobotnicaUserdata, { recursive: true });

      const stockDb = NodePath.join(stockUserdata, "statev2.sqlite");
      const stockWal = `${stockDb}-wal`;
      NodeFS.writeFileSync(stockDb, "stock-db-sentinel");
      NodeFS.writeFileSync(stockWal, "stock-wal-sentinel");

      const hobotnicaDb = NodePath.join(hobotnicaUserdata, "statev2.sqlite");
      NodeFS.linkSync(stockDb, hobotnicaDb);
      assert.throws(
        () => assertNoStockSqliteHardlinkSync(hobotnicaDb, home),
        /hardlink shares inode/,
      );
      const dbError = yield* assertNoStockSqliteHardlink(hobotnicaDb).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.flip,
      );
      assert.equal(dbError._tag, "StockT3HomeForbiddenError");

      NodeFS.unlinkSync(hobotnicaDb);
      NodeFS.writeFileSync(hobotnicaDb, "isolated-hobotnica-db");
      NodeFS.linkSync(stockWal, `${hobotnicaDb}-wal`);
      const walError = yield* assertNoStockSqliteHardlink(hobotnicaDb).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.flip,
      );
      assert.equal(walError._tag, "StockT3HomeForbiddenError");
    }).pipe(Effect.scoped),
  );
});

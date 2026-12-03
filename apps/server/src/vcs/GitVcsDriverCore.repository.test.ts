// @effect-diagnostics nodeBuiltinImport:off -- Git fixtures and platform path checks use Node APIs directly.
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  makeLayerTest,
  makeTmpDir,
  writeTextFile,
  git,
  initRepoWithCommit,
} from "./GitVcsDriverCore.testkit.ts";

const layerTest = makeLayerTest();

it.effect.each(["origin", "github"] as const)(
  "recognizes %s as the primary remote after a driver mutation",
  (remoteName) =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-vcs-driver-remote-");
      yield* initRepoWithCommit(cwd);
      yield* git(remote, ["init", "--bare"]);

      assert.equal((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote, false);
      assert.equal((yield* driver.listRefs({ cwd })).hasPrimaryRemote, false);

      yield* driver.ensureRemote({ cwd, preferredName: remoteName, url: remote });

      assert.equal((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote, true);
      assert.equal((yield* driver.listRefs({ cwd })).hasPrimaryRemote, true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "refreshes remote status after external init while refs still cache a non-repository",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.realPath(yield* makeTmpDir());
      assert.isFalse((yield* driver.listRefs({ cwd })).isRepo);
      yield* git(cwd, ["init"]);

      assert.isFalse((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
      yield* driver.ensureRemote({ cwd, preferredName: "origin", url: cwd });
      assert.isTrue((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("marks the default branch of a primary remote that is not named origin", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      const remote = yield* makeTmpDir("git-remote-");
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["branch", "-M", "trunk"]);
      yield* git(cwd, ["remote", "add", "upstream", remote]);
      yield* git(cwd, ["push", "upstream", "trunk"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/upstream/HEAD",
        "refs/remotes/upstream/trunk",
      ]);
      yield* git(cwd, ["checkout", "-b", "other"]);
      // "other" sorts ahead of "trunk" by name when their commit times tie.
      yield* git(cwd, ["commit", "--allow-empty", "-m", "newer"]);
      yield* git(cwd, ["checkout", "-b", "feature", "trunk"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const status = yield* driver.statusDetailsLocal(cwd);
      yield* git(cwd, ["checkout", "trunk"]);
      assert.isTrue((yield* driver.statusDetailsLocal(cwd)).isDefaultBranch);
      yield* git(cwd, ["checkout", "feature"]);
      assert.isFalse(status.isDefaultBranch);

      const refs = (yield* driver.listRefs({ cwd, refresh: true, includeMatchingRemoteRefs: true }))
        .refs;
      assert.isTrue(refs.find((ref) => ref.name === "trunk")?.isDefault);
      assert.isTrue(refs.find((ref) => ref.name === "upstream/trunk")?.isDefault);
      const names = refs.map((ref) => ref.name);
      assert.isBelow(names.indexOf("trunk"), names.indexOf("other"));
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["branch", "detached", "nested", "aliased-root", "aliased-nested"] as const)(
  "discovers only the common directory during worktree creation from %s",
  (location) =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(command);
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        if (location === "detached") yield* git(cwd, ["checkout", "--detach"]);
        const isNested = location === "nested" || location === "aliased-nested";
        const physicalCwd = isNested ? path.join(cwd, "nested") : cwd;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(physicalCwd, { recursive: true });
        const isAliased = location === "aliased-root" || location === "aliased-nested";
        const creationCwd = isAliased
          ? path.join(yield* makeTmpDir("git-alias-"), "link")
          : physicalCwd;
        if (isAliased) NodeFS.symlinkSync(physicalCwd, creationCwd, "junction");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cold");

        yield* driver.createWorktree({
          cwd: creationCwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/cold",
        });

        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 2);
        assert.isFalse(spawnedArgs.some((args) => args.includes("--show-toplevel")));
        assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
        spawnedArgs.length = 0;
        const originalStatus = yield* driver.statusDetailsLocal(creationCwd);
        assert.equal(originalStatus.branch, location === "detached" ? null : initialBranch);
        const originalRefs = yield* driver.listRefs({ cwd: creationCwd });
        assert.equal(originalRefs.isAtRepositoryRoot, !isNested);
        assert.deepStrictEqual(
          originalRefs.refs.filter((ref) => ref.current).map((ref) => ref.name),
          location === "detached" ? [] : [initialBranch],
        );
        assert.equal(spawnedArgs.filter((args) => args.includes("--git-common-dir")).length, 1);
        const refs = yield* driver.listRefs({ cwd: worktreePath });
        assert.isTrue(refs.refs.find((ref) => ref.name === "feature/cold")?.current);
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["bare", "unborn"] as const)(
  "invalidates a %s repository after worktree creation",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* makeTmpDir();
        const cwd = yield* makeTmpDir("git-discovery-fallback-");
        if (state === "bare") {
          yield* initRepoWithCommit(source);
          yield* git(source, ["clone", "--bare", source, cwd]);
        } else {
          yield* git(cwd, ["init"]);
        }
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawnedArgs: Array<ReadonlyArray<string>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
          return delegate.spawn(
            state === "bare" ? ChildProcess.setEnv(command, { GIT_DIR: cwd }) : command,
          );
        });
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const path = yield* Path.Path;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "fallback");
        const result = yield* driver
          .createWorktree({
            cwd,
            path: worktreePath,
            refName: "HEAD",
            newRefName: "feature/fallback",
          })
          .pipe(Effect.result);
        assert.equal(Result.isSuccess(result), state === "bare");
        if (Result.isFailure(result)) {
          assert.equal(result.failure.operation, "GitVcsDriver.createWorktree.createBranch");
          assert.equal(result.failure.detail, "git branch failed");
        }
        assert.equal(
          spawnedArgs.filter((args) => args.includes("--git-common-dir")).length,
          state === "bare" ? 2 : 1,
        );
        assert.isFalse(spawnedArgs.some((args) => args[0] === "symbolic-ref"));
        spawnedArgs.length = 0;
        const refs = yield* driver.listRefs({ cwd });
        assert.isTrue(refs.isRepo);
        if (state === "bare") {
          assert.isTrue(refs.refs.some((ref) => ref.name === "feature/fallback"));
        } else {
          assert.isEmpty(refs.refs);
        }
        assert.equal(
          spawnedArgs.filter((args) => args.includes("--git-common-dir")).length,
          state === "bare" ? 2 : 1,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("reads the project's own repository when the server inherited GIT_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* makeTmpDir();
      const other = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* initRepoWithCommit(other);
      yield* git(other, ["switch", "-c", "other-repository"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      vi.stubEnv("GIT_DIR", path.join(other, ".git"));
      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, initialBranch);
      const refs = yield* driver.listRefs({ cwd });
      assert.isFalse(refs.refs.some((ref) => ref.name === "other-repository"));
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("reads a branch whose name starts with a parenthesis as attached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["switch", "-c", "(topic"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const status = yield* driver.statusDetailsLocal(cwd, { includeDivergence: false });
      assert.equal(status.branch, "(topic");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["an existing", "a new"] as const)(
  "follows a checkout of %s branch made outside the driver after refs were cached",
  (branch) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        if (branch === "an existing") yield* git(cwd, ["branch", "feature/outside"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.listRefs({ cwd });

        yield* git(
          cwd,
          branch === "an existing"
            ? ["switch", "feature/outside"]
            : ["switch", "-c", "feature/outside"],
        );

        const refs = (yield* driver.listRefs({ cwd })).refs;
        const previous = refs.find((ref) => ref.name === initialBranch);
        assert.isTrue(refs.find((ref) => ref.name === "feature/outside")?.current);
        assert.isFalse(previous?.current);
        assert.isNull(previous?.worktreePath ?? null);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("resolves a branch's base once while its refs and branch config are unchanged", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      let failRemoteLookup = false;
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
        spawnedArgs.push(command.args.map(String));
        return failRemoteLookup && command.args.includes("remote")
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "spawn",
              }),
            )
          : delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* writeTextFile(cwd, "feature.txt", "feature\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "feature"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      spawnedArgs.length = 0;

      // Repeated local status reads resolve the base once.
      yield* driver.statusDetailsLocal(cwd);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      // Git for Windows' no-op `fetch --dry-run` touches a refs directory without moving a ref.
      NodeFS.utimesSync(`${cwd}/.git/refs/heads`, 1_893_456_000, 1_893_456_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, ["config", "branch.feature/x.t3-merge-base-ref", "refs/heads/main"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      const includeDir = yield* makeTmpDir();
      const includedConfig = `${includeDir}/included.gitconfig`;
      yield* git(cwd, ["config", "include.path", includedConfig]);
      yield* driver.statusDetailsLocal(cwd);
      lookups();
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "branch.feature/x.t3-merge-base",
        "main",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a branch's base cached while only other refs' commits move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["update-ref", "refs/remotes/origin/develop", "HEAD"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        `refs/remotes/origin/${initialBranch}`,
      ]);
      const other = `${yield* makeTmpDir()}/other`;
      yield* git(cwd, ["worktree", "add", "-b", "other", other]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* git(cwd, ["pack-refs", "--all"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);

      // Another worktree's commits and a fetch moving a packed base ref add or remove no name.
      yield* git(other, ["commit", "--allow-empty", "-m", "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(spawnedArgs.length, 6);
      assert.equal(lookups(), 0);
      yield* git(other, ["commit", "--allow-empty", "-m", "other again"]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* git(cwd, ["branch", "master"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      // Deleting a packed ref rewrites packed-refs without touching a loose file.
      yield* git(cwd, ["update-ref", "-d", "refs/remotes/origin/develop"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* git(cwd, ["config", "branch.feature/x.t3-merge-base", "other"]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("rereads the base after a nested remote's HEAD is retargeted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "team/origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/team/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["update-ref", "refs/remotes/team/origin/develop", "HEAD"]);
      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/team/origin/HEAD",
        `refs/remotes/team/origin/${initialBranch}`,
      ]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);

      yield* git(cwd, [
        "symbolic-ref",
        "refs/remotes/team/origin/HEAD",
        "refs/remotes/team/origin/develop",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the base cached when a remote branch has a HEAD path component", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      yield* git(cwd, ["remote", "add", "origin", cwd]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      // A valid ref whose path has a directory named HEAD under refs/remotes.
      yield* git(cwd, ["update-ref", "refs/remotes/origin/topic/HEAD/child", "HEAD"]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.t3-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps one cached base per branch however often its refs change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      let lookupCount = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        if (
          ChildProcess.isStandardCommand(command) &&
          command.args.map(String).includes("branch.feature/x.t3-merge-base-ref")
        ) {
          lookupCount++;
        }
        return delegate.spawn(command);
      });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const cwd = yield* makeTmpDir();
      const { initialBranch } = yield* initRepoWithCommit(cwd);
      const other = `${yield* makeTmpDir()}/other`;
      yield* git(cwd, ["worktree", "add", "-b", "other", other]);
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* git(cwd, ["commit", "--allow-empty", "-m", "feature 1"]);
      yield* git(cwd, ["branch", "develop"]);
      const read = Effect.fnUntraced(function* () {
        lookupCount = 0;
        const status = yield* driver.statusDetailsLocal(cwd);
        return { lookups: lookupCount, aheadCount: status.aheadCount };
      });
      const useBase = (base: string) =>
        git(cwd, ["config", "branch.feature/x.t3-merge-base", base]);

      yield* useBase(initialBranch);
      assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: 1 });
      for (let round = 1; round <= 4; round++) {
        // Commits here and in another worktree keep every ref name, so the base stays cached.
        yield* git(cwd, ["commit", "--allow-empty", "-m", `feature ${round + 1}`]);
        yield* git(other, ["commit", "--allow-empty", "-m", `other ${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 0, aheadCount: round + 1 });

        yield* useBase("develop");
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round });
        // Returning to an earlier stamp resolves again: the entry under it was overwritten, not kept.
        yield* useBase(initialBranch);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
        yield* git(cwd, ["branch", `scratch-${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
        yield* git(cwd, ["branch", "-D", `scratch-${round}`]);
        assert.deepStrictEqual(yield* read(), { lookups: 1, aheadCount: round + 1 });
      }
    }),
  ).pipe(Effect.provide(layerTest)),
);

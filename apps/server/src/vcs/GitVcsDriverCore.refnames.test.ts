// @effect-diagnostics nodeBuiltinImport:off -- Git fixtures and platform path checks use Node APIs directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { assert, it, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { VcsRef, VcsListRefsResult } from "@hobotnica/contracts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  makeLayerTest,
  makeTmpDir,
  writeTextFile,
  git,
  gitWithStdin,
  initRepoWithCommit,
} from "./GitVcsDriverCore.testkit.ts";

const layerTest = makeLayerTest();

const decodeVcsRef = Schema.decodeUnknownSync(VcsRef);
const decodeVcsListRefsResult = Schema.decodeUnknownSync(VcsListRefsResult);

it.layer(layerTest)("GitVcsDriver core integration", (it) => {
  describe("refName operations", () => {
    it.effect("lists root and upstream metadata and optionally includes matching remote refs", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-vcs-driver-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        yield* git(cwd, ["remote", "add", "team/upstream", remote]);
        yield* git(cwd, ["push", "team/upstream", "HEAD:refs/heads/feature/a"]);
        yield* git(cwd, ["branch", "--track", "feature/a", "team/upstream/feature/a"]);
        yield* git(cwd, ["branch", "--no-track", "local-only"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const deduplicated = yield* driver.listRefs({ cwd });
        assert.equal(
          deduplicated.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          false,
        );

        const worktreePath = yield* makeTmpDir("git-vcs-driver-worktree-");
        yield* git(cwd, ["worktree", "add", worktreePath, "feature/a"]);
        yield* writeTextFile(worktreePath, "packages/app/file.txt", "nested project\n");
        const pathService = yield* Path.Path;
        const nestedCwd = pathService.join(worktreePath, "packages", "app");
        const complete = yield* driver.listRefs({
          cwd: nestedCwd,
          includeMatchingRemoteRefs: true,
        });
        const untracked = complete.refs.find((ref) => ref.name === "local-only");
        assert.ok(untracked);
        assert.equal("upstreamRef" in untracked, false);
        assert.deepEqual(decodeVcsRef(untracked), untracked);
        assert.equal(
          complete.refs.some((ref) => ref.name === initialBranch),
          true,
        );
        assert.equal(
          complete.refs.some((ref) => ref.name === `origin/${initialBranch}`),
          true,
        );

        const remoteOnly = yield* driver.listRefs({
          cwd,
          includeMatchingRemoteRefs: true,
          refKind: "remote",
          limit: 1,
        });
        assert.equal(remoteOnly.refs.length, 1);
        assert.equal(remoteOnly.refs[0]?.name, `origin/${initialBranch}`);
        assert.equal(remoteOnly.refs[0]?.isRemote, true);

        const tracked = complete.refs.find((ref) => ref.name === "feature/a");
        assert.ok(tracked);
        assert.deepEqual(decodeVcsRef(tracked), {
          ...tracked,
          upstreamRef: "refs/remotes/team/upstream/feature/a",
        });
        const aliasCwd = pathService.join(cwd, "worktree-alias");
        NodeFS.symlinkSync(worktreePath, aliasCwd, "junction");
        const aliased = yield* driver.listRefs({ cwd: aliasCwd });
        const expected = [
          { ...complete, isAtRepositoryRoot: false },
          { ...aliased, isAtRepositoryRoot: true },
        ];
        assert.deepEqual([complete, aliased], expected);
        assert.deepEqual(
          [decodeVcsListRefsResult(complete), decodeVcsListRefsResult(aliased)],
          expected,
        );
      }),
    );

    it.effect.each(["trunk", "feature/memo\u3000", "\u00a0release"])(
      "marks the origin default ref %s as default when no local copy exists",
      (defaultBranch) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-vcs-driver-remote-");
          yield* initRepoWithCommit(cwd);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["branch", "-M", defaultBranch]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", defaultBranch]);
          yield* git(cwd, ["remote", "set-head", "origin", defaultBranch]);
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const localStatus = yield* driver.statusDetails(cwd);
          const remoteStatus = yield* driver.statusDetailsRemote(cwd);
          for (const status of [localStatus, remoteStatus]) {
            assert.equal(status.branch, defaultBranch);
            assert.equal(status.upstreamRef, `origin/${defaultBranch}`);
            assert.isTrue(status.isDefaultBranch);
          }

          yield* git(cwd, ["checkout", "-b", "feature/only-local"]);
          yield* git(cwd, ["branch", "-D", defaultBranch]);

          const refs = yield* driver.listRefs({ cwd });
          const remoteDefault = refs.refs.find((ref) => ref.name === `origin/${defaultBranch}`);
          assert.equal(remoteDefault?.isRemote, true);
          assert.equal(remoteDefault?.isDefault, true);
        }),
    );

    it.effect("preserves exact custom names and refuses collisions without a suffix", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "Julius/ABC-123"]);
        const failed = yield* driver
          .renameBranch({
            cwd,
            oldBranch: initialBranch,
            newBranch: "Julius/ABC-123",
            exactName: true,
          })
          .pipe(Effect.exit);
        assert.equal(failed._tag, "Failure");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: initialBranch,
          newBranch: "Julius/ABC-124.v2",
          exactName: true,
        });
        assert.equal(renamed.branch, "Julius/ABC-124.v2");
      }),
    );

    it.effect.each(["t3", "T3"])("flattens a generated name when parent %s blocks it", (parent) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A local `t3` branch is why launches start on the flat `t3-<hex>` temporary branch.
        yield* git(cwd, ["branch", parent]);
        yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
        yield* git(cwd, ["branch", "t3-fix-login"]);

        const renamed = yield* driver.renameBranch({
          cwd,
          oldBranch: "t3-abcd1234",
          newBranch: "t3/fix-login",
        });

        assert.equal(renamed.branch, "t3-fix-login-1");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
      }),
    );

    it.effect.each(["t3-fix-login/child", "T3-Fix-Login/child", "T3-FIX-LOGIN"])(
      "skips a flattened name blocked by %s",
      (occupied) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "t3"]);
          yield* git(cwd, ["checkout", "-b", "t3-abcd1234"]);
          yield* git(cwd, ["branch", occupied]);

          const renamed = yield* driver.renameBranch({
            cwd,
            oldBranch: "t3-abcd1234",
            newBranch: "t3/fix-login",
          });

          assert.equal(renamed.branch, "t3-fix-login-1");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3-fix-login-1");
        }),
    );

    it.effect("refuses exhausted automatic suffixes without changing existing branches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const oid = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* gitWithStdin(
          cwd,
          ["update-ref", "--stdin"],
          Array.from(
            { length: 101 },
            (_, index) => `create refs/heads/${index === 0 ? "topic" : `topic-${index}`} ${oid}\n`,
          ).join(""),
        );
        const result = yield* driver
          .renameBranch({ cwd, oldBranch: initialBranch, newBranch: "topic" })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result))
          assert.include(result.failure.detail, "Could not find an available branch name");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        assert.equal((yield* driver.listLocalBranchNames(cwd)).length, 102);
      }),
    );

    it.effect.each(["rename", "createWorktree"] as const)(
      "preserves a concurrent creator's branch when %s loses the atomic ref operation",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const expected = yield* git(cwd, [
            "commit-tree",
            "HEAD^{tree}",
            "-m",
            "concurrent winner",
          ]);
          const original = yield* GitVcsDriver.GitVcsDriver;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          let claimed = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                !claimed &&
                ChildProcess.isStandardCommand(command) &&
                command.args[0] === "branch" &&
                command.args.includes(operation === "rename" ? "-m" : "--no-track")
              ) {
                claimed = true;
                yield* original
                  .execute({
                    cwd,
                    operation: "test.concurrentCreator",
                    args: ["update-ref", "refs/heads/topic", expected, ""],
                  })
                  .pipe(Effect.orDie);
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const result = yield* (
            operation === "rename"
              ? driver
                  .renameBranch({ cwd, oldBranch: initialBranch, newBranch: "topic" })
                  .pipe(Effect.asVoid)
              : driver
                  .createWorktree({
                    cwd,
                    refName: initialBranch,
                    newRefName: "topic",
                    path: NodePath.join(cwd, "checkout"),
                  })
                  .pipe(Effect.asVoid)
          ).pipe(Effect.result);
          assert.isTrue(claimed);
          assert.isTrue(Result.isFailure(result));
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/topic"]), expected);
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        }),
    );

    it.effect.each(["untracked", "other-remote"] as const)(
      "refuses a remote switch that collides with a local branch (%s)",
      (tracking) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", remote]);
          yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/feature"]);
          yield* git(cwd, ["fetch", "upstream"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", "feature"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Local work"]);
          if (tracking === "other-remote") {
            yield* git(cwd, ["remote", "add", "origin", remote]);
            yield* git(cwd, ["fetch", "origin"]);
            yield* git(cwd, ["branch", "--set-upstream-to=origin/feature", "feature"]);
          }
          const featureHead = yield* git(cwd, ["rev-parse", "feature"]);
          const upstream = yield* git(cwd, [
            "for-each-ref",
            "--format=%(upstream)",
            "refs/heads/feature",
          ]);
          yield* git(cwd, ["checkout", initialBranch]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "README.md", "Uncommitted work\n");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          const result = yield* driver
            .switchRef({ cwd, refName: "upstream/feature" })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(result));
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(cwd, ["rev-parse", "feature"]), featureHead);
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads/feature"]),
            upstream,
          );
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(
              (yield* Path.Path).join(cwd, "README.md"),
            ),
            "Uncommitted work\n",
          );
          // Selecting the existing local branch remains an explicit, attached checkout.
          assert.equal((yield* driver.switchRef({ cwd, refName: "feature" })).refName, "feature");
          assert.equal(yield* git(cwd, ["symbolic-ref", "HEAD"]), "refs/heads/feature");
        }),
    );

    it.effect(
      "tracks the real branch name and refuses local collisions for remotes containing slashes",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const slashedRemote = yield* makeTmpDir("git-remote-slashed-");
          yield* git(slashedRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "team/origin", slashedRemote]);
          yield* git(cwd, ["push", "team/origin", "HEAD:refs/heads/feature/demo"]);
          yield* git(cwd, ["push", "team/origin", "HEAD:refs/heads/conflict"]);
          yield* git(cwd, ["fetch", "team/origin"]);

          const driver = yield* GitVcsDriver.GitVcsDriver;
          const switched = yield* driver.switchRef({ cwd, refName: "team/origin/feature/demo" });

          assert.equal(switched.refName, "feature/demo");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), "feature/demo");
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(upstream)", "refs/heads/feature/demo"]),
            "refs/remotes/team/origin/feature/demo",
          );
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/origin"]),
            "",
          );

          yield* git(cwd, ["checkout", "--no-track", "-b", "conflict"]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "Local conflict work"]);
          yield* git(cwd, ["checkout", initialBranch]);

          const conflicted = yield* driver
            .switchRef({ cwd, refName: "team/origin/conflict" })
            .pipe(Effect.flip);

          assert.equal(conflicted.reason, "branch_already_exists");
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(
            yield* git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads/origin"]),
            "",
          );
        }),
    );

    it.effect("rejects a missing branch without restoring a matching dirty file", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "obsolete-branch", "original\n");
        yield* git(cwd, ["add", "obsolete-branch"]);
        yield* git(cwd, ["commit", "-m", "tracked file"]);
        yield* git(cwd, ["branch", "obsolete-branch"]);
        yield* git(cwd, ["branch", "-D", "obsolete-branch"]);
        yield* writeTextFile(cwd, "obsolete-branch", "uncommitted work\n");

        const result = yield* driver
          .switchRef({ cwd, refName: "obsolete-branch" })
          .pipe(Effect.result);

        assert.equal(result._tag, "Failure");
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        assert.equal(
          yield* fileSystem.readFileString(path.join(cwd, "obsolete-branch")),
          "uncommitted work\n",
        );
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect("explains how to proceed when local changes block a branch switch", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* writeTextFile(cwd, "example.txt", "main\n");
        yield* git(cwd, ["add", "example.txt"]);
        yield* git(cwd, ["commit", "-m", "main example"]);
        yield* git(cwd, ["checkout", "-q", "-b", "feature"]);
        yield* writeTextFile(cwd, "example.txt", "feature\n");
        yield* git(cwd, ["commit", "-am", "feature example"]);
        yield* git(cwd, ["checkout", "-q", initialBranch]);
        yield* writeTextFile(cwd, "example.txt", "uncommitted work\n");

        const error = yield* driver.switchRef({ cwd, refName: "feature" }).pipe(Effect.flip);

        assert.match(error.detail, /local changes/i);
        assert.match(error.detail, /commit|stash|discard/i);
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
      }),
    );

    it.effect("treats ref names that look like options as ref names", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature", "HEAD:refs/heads/-M"]);
        // Git refuses such branch names, but update-ref writes them, here tracking origin/feature.
        yield* git(cwd, ["update-ref", "refs/heads/-f", "HEAD"]);
        yield* git(cwd, ["config", "branch.-f.remote", "origin"]);
        yield* git(cwd, ["config", "branch.-f.merge", "refs/heads/feature"]);
        yield* git(cwd, ["branch", "keep"]);
        yield* writeTextFile(cwd, "README.md", "uncommitted work\n");
        const branches = yield* driver.listLocalBranchNames(cwd);
        const worktrees = yield* makeTmpDir("git-worktrees-");

        yield* driver.switchRef({ cwd, refName: "-f" }).pipe(Effect.flip);
        yield* driver.switchRef({ cwd, refName: "origin/feature" }).pipe(Effect.flip);
        yield* driver.createBranch({ cwd, branch: "--list", startPoint: "HEAD" }).pipe(Effect.flip);
        for (const [refName, newRefName] of [
          ["--detach", undefined],
          ["-M", undefined],
          ["-M", "renamed"],
          ["-D", "keep"],
          ["keep", "-M"],
          ["keep", "-D"],
        ] as const) {
          yield* driver
            .createWorktree({
              cwd,
              path: pathService.join(worktrees, "wt"),
              refName,
              ...(newRefName ? { newRefName } : {}),
            })
            .pipe(Effect.flip);
        }

        assert.equal(
          yield* fileSystem.readFileString(pathService.join(cwd, "README.md")),
          "uncommitted work\n",
        );
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        assert.deepEqual(yield* driver.listLocalBranchNames(cwd), branches);
        assert.isFalse(yield* fileSystem.exists(pathService.join(worktrees, "wt")));

        yield* git(cwd, ["checkout", "-q", "keep"]);
        yield* git(cwd, ["checkout", "-q", initialBranch]);
        assert.equal((yield* driver.switchRef({ cwd, refName: "-" })).refName, "keep");
        const previous = yield* driver.createWorktree({
          cwd,
          path: pathService.join(worktrees, "previous"),
          refName: "-",
        });
        assert.equal(
          yield* git(previous.worktree.path, ["branch", "--show-current"]),
          initialBranch,
        );
        const fromPrevious = yield* driver.createWorktree({
          cwd,
          path: pathService.join(worktrees, "from-previous"),
          refName: "-",
          newRefName: "from-previous",
        });
        assert.equal(
          yield* git(fromPrevious.worktree.path, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", initialBranch]),
        );
      }),
    );
  });

  describe("remote operations", () => {
    it.effect(
      "leaves no untracked branch behind when the config stays locked during a switch",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", remote]);
          yield* git(cwd, ["push", "upstream", `${initialBranch}:refs/heads/feature`]);
          yield* git(cwd, ["fetch", "upstream"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const lockPath = (yield* Path.Path).join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          // The upstream retry waits on the real clock before giving up.
          yield* TestClock.withLive(driver.switchRef({ cwd, refName: "upstream/feature" })).pipe(
            Effect.flip,
          );
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
          assert.equal(yield* git(cwd, ["branch", "--list", "feature"]), "");

          yield* fileSystem.remove(lockPath);
          const switched = yield* driver.switchRef({ cwd, refName: "upstream/feature" });
          assert.equal(switched.refName, "feature");
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
            "upstream/feature",
          );
        }),
    );
  });
});

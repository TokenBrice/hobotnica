import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { GitCommandError } from "@hobotnica/contracts";
import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { makeRetryWhileConfigLocked } from "./GitVcsDriverCore.execute.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  makeLayerTest,
  makeNonRepositoryHandle,
  makeSuccessfulHandle,
  makeDriverReleasingLock,
  makeTmpDir,
  writeTextFile,
  git,
  initRepoWithCommit,
  commitAll,
} from "./GitVcsDriverCore.testkit.ts";

const layerTest = makeLayerTest();

it.effect("exhausts the default config lock retry budget after 11 attempts spaced by 50 ms", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000);
    const attempts = yield* Queue.unbounded<number>();
    const attemptTimes: Array<number> = [];
    const failing = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      attemptTimes.push(now);
      yield* Queue.offer(attempts, now);
      return yield* new GitCommandError({
        operation: "test.config-write",
        command: "git",
        cwd: "/repo",
        reason: "config_locked",
        detail: "config locked",
      });
    });
    const fiber = yield* makeRetryWhileConfigLocked()(failing).pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );

    for (let retry = 0; retry < 10; retry += 1) {
      yield* Queue.take(attempts);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
    }
    assert.equal(yield* Queue.take(attempts), 1_500);
    const error = yield* Fiber.join(fiber);

    assert.equal(error.reason, "config_locked");
    assert.deepEqual(
      attemptTimes,
      [1_000, 1_050, 1_100, 1_150, 1_200, 1_250, 1_300, 1_350, 1_400, 1_450, 1_500],
    );
  }),
);

it.effect.each([
  { label: "another reason", reason: "not_a_repository" as const },
  { label: "no classified reason", reason: undefined },
])("does not retry a config failure with $label", ({ reason }) =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const error = yield* makeRetryWhileConfigLocked()(
      Effect.gen(function* () {
        yield* Ref.update(attempts, (count) => count + 1);
        return yield* new GitCommandError({
          operation: "test.config-write",
          command: "git",
          cwd: "/repo",
          ...(reason === undefined ? {} : { reason }),
          detail: "write failed",
        });
      }),
    ).pipe(Effect.flip);

    assert.equal(yield* Ref.get(attempts), 1);
    assert.equal(error.reason, reason);
  }),
);

it.layer(layerTest)("GitVcsDriver core integration", (it) => {
  describe("remote operations", () => {
    it.effect("ensureRemote reuses a partial clone remote and avoids its name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);
        yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
        yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const reused = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "git@github.com:pingdotgg/t3code.git",
        });
        assert.equal(reused, "origin");
        const added = yield* driver.ensureRemote({
          cwd,
          preferredName: "origin",
          url: "https://github.com/another-owner/t3code.git",
        });
        assert.equal(added, "origin-1");
      }),
    );

    it.effect.each(["\n", "\r\n"])(
      "ensureRemote preserves spaces in fetch URLs and reserves their names (%j)",
      (lineEnding) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fetchUrl = " ../team repos/shared (fetch) [blob:none].git ";
          const pushUrl = "../team repos/push (push).git";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", "origin", fetchUrl]);
          yield* git(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
          yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
          yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);
          const liveDriver = yield* GitVcsDriver.GitVcsDriver;
          const listing = yield* liveDriver.execute({
            cwd,
            args: ["remote", "-v"],
            operation: "test",
          });
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "remote" &&
            command.args[1] === "-v"
              ? Effect.succeed(makeSuccessfulHandle(listing.stdout.replace(/\r?\n/g, lineEnding)))
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: fetchUrl }),
            "origin",
          );
          assert.equal(
            yield* driver.ensureRemote({ cwd, preferredName: "origin", url: pushUrl }),
            "origin-1",
          );
          const fetch = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.url"],
            operation: "test",
          });
          const push = yield* liveDriver.execute({
            cwd,
            args: ["config", "--get", "remote.origin.pushurl"],
            operation: "test",
          });
          assert.equal(fetch.stdout, `${fetchUrl}\n`);
          assert.equal(push.stdout, `${pushUrl}\n`);
          assert.equal(yield* git(cwd, ["config", "--get", "remote.origin-1.url"]), pushUrl);
        }),
    );

    it.effect("ensureRemote returns the remote a parallel call added for the same URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* git(cwd, ["init"]);
        // Hold the first add until both calls have listed remotes, so both decide to add.
        let listings = 0;
        const bothListed = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            if (args[0] === "remote" && args[1] === "-v") {
              listings += 1;
              if (listings === 2) yield* Deferred.succeed(bothListed, undefined);
            }
            if (args[0] === "remote" && args[1] === "add") yield* Deferred.await(bothListed);
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const input = { cwd, preferredName: "fork", url: "https://github.com/fork/t3code.git" };

        const names = yield* Effect.all([driver.ensureRemote(input), driver.ensureRemote(input)], {
          concurrency: "unbounded",
        });

        assert.deepEqual(names, ["fork", "fork"]);
      }),
    );

    it.effect("retries a config write while another process holds the config lock", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lockPath = path.join(cwd, ".git", "config.lock");
        yield* fileSystem.writeFileString(lockPath, "");
        const { driver, failures } = yield* makeDriverReleasingLock(
          (args) => args[1] === "t3.test",
          lockPath,
        );

        // The retry waits on the real clock; the lock is already gone by then.
        yield* TestClock.withLive(
          driver.writeConfigValue({ cwd, key: "t3.test", value: "written" }),
        );

        assert.equal(yield* Ref.get(failures), 1);
        assert.equal(yield* git(cwd, ["config", "t3.test"]), "written");
      }),
    );

    it.effect.each(["createWorktree", "switchRef"] as const)(
      "tracks a remote start point once another process releases the config lock: %s",
      (operation) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const remote = yield* makeTmpDir("git-remote-");
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "origin", `${initialBranch}:refs/heads/feature/tracked`]);
          yield* git(cwd, ["fetch", "origin"]);
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const lockPath = path.join(cwd, ".git", "config.lock");
          yield* fileSystem.writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            (args) => args.some((arg) => arg.startsWith("--set-upstream-to")),
            lockPath,
          );

          // The upstream retry waits on the real clock; the lock is already gone by then.
          if (operation === "createWorktree") {
            yield* TestClock.withLive(
              driver.createWorktree({
                cwd,
                path: path.join(yield* makeTmpDir("git-worktrees-"), "tracked"),
                refName: "origin/feature/tracked",
                newRefName: "feature/tracked",
              }),
            );
          } else {
            const switched = yield* TestClock.withLive(
              driver.switchRef({ cwd, refName: "origin/feature/tracked" }),
            );
            assert.equal(switched.refName, "feature/tracked");
          }

          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature/tracked@{upstream}"]),
            "origin/feature/tracked",
          );
        }),
    );

    it.effect("ensureRemote reuses an existing remote across ssh/https transport variants", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* git(cwd, ["remote", "add", "origin", "https://github.com/pingdotgg/t3code.git"]);

        const reusedForSsh = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "git@github.com:pingdotgg/t3code.git",
        });
        assert.equal(reusedForSsh, "origin");

        const reusedForSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForSshScheme, "origin");

        const reusedForBareSshScheme = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://github.com/pingdotgg/t3code",
        });
        assert.equal(reusedForBareSshScheme, "origin");

        const reusedForSshPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code",
        });
        assert.equal(reusedForSshPort, "origin");

        const reusedForSshWithPort = yield* driver.ensureRemote({
          cwd,
          preferredName: "pingdotgg",
          url: "ssh://git@github.com:22/pingdotgg/t3code.git",
        });
        assert.equal(reusedForSshWithPort, "origin");

        const addedForFork = yield* driver.ensureRemote({
          cwd,
          preferredName: "octocat",
          url: "git@github.com:octocat/t3code.git",
        });
        assert.equal(addedForFork, "octocat");
        assert.equal(yield* git(cwd, ["remote"]), "octocat\norigin");
      }),
    );
  });

  describe("remote operations", () => {
    it.effect.each([false, true])(
      "pushes with upstream setup and skips when already up to date (autoSetupMerge=%s)",
      (autoSetupMerge) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          if (autoSetupMerge) {
            yield* git(cwd, ["config", "branch.autoSetupMerge", "always"]);
          }
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["branch", "feature/push"]);
          yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
            cwd,
            refName: "feature/push",
          });
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add feature");

          const driver = yield* GitVcsDriver.GitVcsDriver;
          if (autoSetupMerge) {
            assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/push.remote"), ".");
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.merge"),
              `refs/heads/${initialBranch}`,
            );
          }

          const pushed = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "feature/push",
            setUpstream: true,
          });
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "origin/feature/push",
          );

          if (autoSetupMerge) {
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.t3-merge-base"),
              initialBranch,
            );
            assert.equal(
              yield* driver.readConfigValue(cwd, "branch.feature/push.t3-merge-base-ref"),
              `refs/heads/${initialBranch}`,
            );
          }

          const skipped = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
          assert.deepInclude(skipped, {
            status: "skipped_up_to_date",
            branch: "feature/push",
          });
        }),
    );

    it.effect("publishes a new branch at the same commit as its local upstream", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", initialBranch]);
        const remoteBase = yield* git(remote, [
          "--git-dir=.",
          "rev-parse",
          `refs/heads/${initialBranch}`,
        ]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "feature.txt"]);
        const { commitSha } = yield* commitAll(cwd, "Add feature");
        yield* git(cwd, ["config", "branch.autoSetupMerge", "always"]);
        yield* git(cwd, ["branch", "feature/push"]);
        yield* driver.switchRef({ cwd, refName: "feature/push" });
        assert.equal(
          yield* git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
          `refs/heads/${initialBranch}`,
        );

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          upstreamBranch: "origin/feature/push",
          setUpstream: true,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          commitSha,
        );
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", `refs/heads/${initialBranch}`]),
          remoteBase,
        );
      }),
    );

    it.effect("republishes a branch whose upstream was deleted", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["branch", "feature/push"]);
        yield* (yield* GitVcsDriver.GitVcsDriver).switchRef({
          cwd,
          refName: "feature/push",
        });
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* commitAll(cwd, "Add feature");

        yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);

        yield* git(cwd, ["push", "origin", "--delete", "feature/push"]);
        yield* writeTextFile(cwd, "followup.txt", "followup\n");
        yield* git(cwd, ["add", "-A"]);
        yield* commitAll(cwd, "Add followup");
        const republished = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.deepInclude(republished, { status: "pushed", branch: "feature/push" });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );

        const fork = yield* makeTmpDir("git-fork-");
        yield* git(fork, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "fork", fork]);
        yield* git(cwd, ["remote", "add", "feature", fork]);
        yield* git(cwd, ["push", "-u", "fork", "feature/push"]);
        yield* git(cwd, ["push", "fork", "--delete", "feature/push"]);
        yield* writeTextFile(cwd, "fork.txt", "fork\n");
        yield* git(cwd, ["add", "-A"]);
        yield* commitAll(cwd, "Add fork change");
        assert.deepInclude(
          yield* (yield* GitVcsDriver.GitVcsDriver).resolvePushTarget(cwd, {
            branch: "feature/push",
            hasUpstream: false,
          }),
          { remoteName: "fork", branchName: "feature/push" },
        );
        const forkRepublished = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(
          cwd,
          null,
        );
        assert.deepInclude(forkRepublished, { upstreamBranch: "fork/feature/push" });
        assert.equal(
          yield* git(fork, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );

        yield* git(cwd, ["config", "branch.feature/push.remote", "."]);
        yield* git(cwd, ["config", "branch.feature/push.merge", "refs/heads/push"]);
        yield* writeTextFile(cwd, "local.txt", "local\n");
        yield* git(cwd, ["add", "-A"]);
        yield* commitAll(cwd, "Add local change");
        const localUpstreamGone = yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(
          cwd,
          null,
        );
        assert.deepInclude(localUpstreamGone, { upstreamBranch: "origin/feature/push" });

        yield* git(cwd, ["push", "fork", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["branch", "-u", "fork/release"]);
        yield* git(cwd, ["push", "fork", "--delete", "release"]);
        yield* writeTextFile(cwd, "release.txt", "release\n");
        yield* git(cwd, ["add", "-A"]);
        yield* commitAll(cwd, "Add release change");
        yield* (yield* GitVcsDriver.GitVcsDriver).pushCurrentBranch(cwd, null);
        assert.equal(
          yield* (yield* GitVcsDriver.GitVcsDriver).readConfigValue(
            cwd,
            "branch.feature/push.t3-merge-base",
          ),
          "release",
        );
      }),
    );

    it.effect("rebases a pushed branch's pulls when branch.autoSetupRebase asks for it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["config", "branch.autoSetupRebase", "always"]);
        yield* git(cwd, ["checkout", "-q", "-b", "feature/rebase"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;

        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), { setUpstream: true });
        assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/rebase.rebase"), "true");
      }),
    );

    it.effect("reports a push whose upstream could not be recorded", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["checkout", "-q", "-b", "feature/locked"]);
        yield* writeTextFile(cwd, ".git/config.lock", "");
        // One real Git attempt classifies the lock; the fallback runs without burning retries.
        const driver = yield* makeGitVcsDriverCore({ configLockRetryTimes: 0 }).pipe(
          Effect.provide(layerServerConfig),
        );
        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, { status: "pushed", setUpstream: false });
        assert.include(
          yield* git(cwd, ["ls-remote", "origin", "refs/heads/feature/locked"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(yield* driver.readConfigValue(cwd, "branch.feature/locked.remote"), null);
      }),
    );

    it.effect.each(["feature/push", "origin/feature/push"])(
      "publishes %s when the configured diff base already contains HEAD",
      (branch) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const originRemote = yield* makeTmpDir("git-origin-remote-");
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(originRemote, ["init", "--bare"]);
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", originRemote]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["push", "origin", "main", "main:refs/heads/feature/push"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", branch]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add feature");
          yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/main"]);
          yield* git(cwd, ["config", `branch.${branch}.gh-merge-base`, "upstream/main"]);

          const status = yield* driver.statusDetails(cwd);
          assert.equal(status.hasUpstream, false);
          assert.equal(status.aheadCount, 0);
          assert.equal(status.behindCount, 0);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          assert.notEqual(
            yield* git(originRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            head,
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(pushed, {
            status: "pushed",
            branch,
            upstreamBranch: "origin/feature/push",
            setUpstream: true,
          });
          assert.equal(
            yield* git(originRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            head,
          );

          yield* git(cwd, ["branch", "--unset-upstream"]);
          const skipped = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(skipped, { status: "skipped_up_to_date", branch });

          yield* writeTextFile(cwd, "remote.txt", "remote update\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Advance publish branch");
          yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature/push"]);
          const publishedHead = yield* git(originRemote, [
            "--git-dir=.",
            "rev-parse",
            "refs/heads/feature/push",
          ]);
          yield* git(cwd, ["reset", "--hard", head]);
          const skippedBehindRemote = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(skippedBehindRemote, { status: "skipped_up_to_date", branch });
          assert.equal(
            yield* git(originRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            publishedHead,
          );

          const pushOnlyRemote = yield* makeTmpDir("git-push-only-remote-");
          yield* git(pushOnlyRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "set-url", "--push", "origin", pushOnlyRemote]);
          const pushedToPushUrl = yield* driver.pushCurrentBranch(cwd, null);
          assert.deepInclude(pushedToPushUrl, { status: "pushed", branch });
          assert.equal(
            yield* git(pushOnlyRemote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            head,
          );
        }),
    );

    it.effect(
      "pushes upstream branches to the remote branch name, not the upstream shorthand",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add upstream update");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "main",
            upstreamBranch: "origin/main",
            setUpstream: false,
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
            "Add upstream update",
          );
          const badBranch = yield* driver.execute({
            operation: "GitVcsDriver.test.showBadRemoteBranch",
            cwd: remote,
            args: ["--git-dir=.", "show-ref", "--verify", "--quiet", "refs/heads/origin/main"],
            allowNonZeroExit: true,
            timeoutMs: 10_000,
          });
          assert.notEqual(badBranch.exitCode, 0);
        }),
    );

    it.effect.each([
      { baseBranch: "dev", local: false, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "feature/base", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "upstream/feature/x", local: true, branch: "feature/x", deleted: false },
      { baseBranch: "dev", local: false, branch: "origin/dev", deleted: true },
    ])(
      "publishes $branch tracking $baseBranch (local=$local, deleted=$deleted) without updating the base",
      ({ baseBranch, local, branch, deleted }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          const upstream = yield* makeTmpDir("git-upstream-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--no-track", "-b", baseBranch]);
          yield* git(cwd, ["push", "-u", "origin", baseBranch]);
          const devSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(upstream, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstream]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream work\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add upstream update");
          yield* git(cwd, ["push", "upstream", baseBranch]);
          const upstreamDevSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, [
            "checkout",
            "--track",
            "-b",
            branch,
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          ]);
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.remote`),
            local ? "." : "upstream",
          );
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add feature");
          if (deleted) {
            yield* git(cwd, ["push", "upstream", "--delete", baseBranch]);
          }
          const publishBranch = branch === "origin/dev" ? "dev" : branch;
          assert.deepInclude(
            yield* driver.resolvePushTarget(cwd, { branch, hasUpstream: !deleted }),
            { remoteName: "origin", branchName: publishBranch },
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch,
            upstreamBranch: `origin/${publishBranch}`,
            setUpstream: true,
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", publishBranch]),
            "Add feature",
          );
          if (publishBranch !== baseBranch) {
            assert.equal(
              yield* git(remote, ["--git-dir=.", "rev-parse", `refs/heads/${baseBranch}`]),
              devSha,
            );
          }
          assert.equal(
            yield* git(upstream, [
              "--git-dir=.",
              "for-each-ref",
              "--format=%(objectname)",
              `refs/heads/${baseBranch}`,
            ]),
            deleted ? "" : upstreamDevSha,
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
            `refs/remotes/origin/${publishBranch}`,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.t3-merge-base`),
            baseBranch,
          );
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`),
            local ? `refs/heads/${baseBranch}` : `refs/remotes/upstream/${baseBranch}`,
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${baseBranch}`]), upstreamDevSha);

          if (deleted) return;

          const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          assert.deepStrictEqual(status.branchChanges, {
            baseRef: local ? `refs/heads/${baseBranch}` : `upstream/${baseBranch}`,
            insertions: 1,
            deletions: 0,
          });
        }),
    );

    it.effect.each([
      { upstreamRef: "refs/remotes/origin/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "gh-merge-base" },
      { upstreamRef: "refs/heads/main", baseKey: "t3-merge-base" },
    ])(
      "keeps a recorded $baseKey when publishing a branch tracking $upstreamRef",
      ({ upstreamRef, baseKey }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const remote = yield* makeTmpDir("git-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* git(remote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["checkout", "--track", "-b", "feature/y", upstreamRef]);
          yield* git(cwd, ["config", `branch.feature/y.${baseKey}`, "release/v2"]);
          yield* git(cwd, [
            "config",
            "branch.feature/y.t3-merge-base-ref",
            "refs/heads/release/v2",
          ]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add feature");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "feature/y",
            upstreamBranch: "origin/feature/y",
            setUpstream: true,
          });
          assert.equal(
            yield* driver.readConfigValue(cwd, `branch.feature/y.${baseKey}`),
            "release/v2",
          );
          assert.equal(yield* driver.readBranchBase(cwd, "feature/y"), "release/v2");
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/y.t3-merge-base-ref"),
            "refs/heads/release/v2",
          );
        }),
    );

    it.effect.each(["main", "feature/base"])(
      "rejects publishing a branch tracking local %s without a git remote",
      (parent) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(cwd, ["branch", "-M", parent]);
          yield* git(cwd, ["checkout", "--track", "-b", "child", `refs/heads/${parent}`]);
          yield* writeTextFile(cwd, "feature.txt", "feature\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add feature");
          const parentSha = yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]);

          const error = yield* driver.pushCurrentBranch(cwd, null).pipe(Effect.flip);

          assert.equal(error._tag, "GitCommandError");
          assert.equal(error.operation, "GitVcsDriver.pushCurrentBranch");
          assert.equal(
            error.detail,
            "Cannot push because no git remote is configured for this repository.",
          );
          assert.equal(yield* git(cwd, ["rev-parse", `refs/heads/${parent}`]), parentSha);
        }),
    );

    it.effect("publishes a local-tracking branch named like a remote ref under its full name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "-u", "origin", "main"]);
        const mainSha = yield* git(cwd, ["rev-parse", "refs/heads/main"]);
        yield* git(cwd, ["checkout", "--track", "-b", "origin/main", "refs/heads/main"]);
        yield* writeTextFile(cwd, "feature.txt", "feature\n");
        yield* git(cwd, ["add", "-A"]);
        yield* commitAll(cwd, "Add feature");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "origin/main",
          upstreamBranch: "origin/origin/main",
        });
        assert.equal(yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/main"]), mainSha);
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "refs/heads/origin/main"]),
          "Add feature",
        );
      }),
    );

    it.effect(
      "publishes a new branch prefixed with another remote's name under its full name",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const origin = yield* makeTmpDir("git-remote-");
          const fork = yield* makeTmpDir("git-fork-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(origin, ["init", "--bare"]);
          yield* git(fork, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "origin", origin]);
          // e.g. the remote T3 adds when checking out a pull request from alice's fork.
          yield* git(cwd, ["remote", "add", "alice", fork]);
          yield* git(cwd, ["checkout", "-b", "alice/fix"]);
          yield* writeTextFile(cwd, "fix.txt", "fix\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add fix");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/alice/fix" });
          assert.equal(
            yield* git(origin, ["--git-dir=.", "rev-parse", "refs/heads/alice/fix"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );

    it.effect("still pushes a git-mangled tracking alias to its upstream head", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "my-org/upstream", remote]);
        yield* git(cwd, ["push", "my-org/upstream", "main:effect-atom"]);
        yield* git(cwd, ["fetch", "my-org/upstream"]);
        yield* git(cwd, ["checkout", "--track", "my-org/upstream/effect-atom"]);
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "upstream/effect-atom",
        );
        yield* writeTextFile(cwd, "alias.txt", "alias\n");
        yield* git(cwd, ["add", "-A"]);
        yield* commitAll(cwd, "Add alias update");

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "upstream/effect-atom",
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: false,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "log", "-1", "--pretty=%s", "effect-atom"]),
          "Add alias update",
        );

        yield* git(cwd, ["push", "my-org/upstream", "--delete", "effect-atom"]);
        assert.deepInclude(
          yield* driver.resolvePushTarget(cwd, {
            branch: "upstream/effect-atom",
            hasUpstream: false,
          }),
          { remoteName: "my-org/upstream", branchName: "effect-atom" },
        );
        assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
          upstreamBranch: "my-org/upstream/effect-atom",
          setUpstream: true,
        });
        assert.equal(
          yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/effect-atom"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(remote, [
            "--git-dir=.",
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads/upstream/",
          ]),
          "",
        );
      }),
    );

    it.effect("runs approved push hooks only while they are the files that were approved", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const remote = yield* makeTmpDir("git-hooked-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        assert.isNull(yield* driver.pushHooks(cwd));

        // Kept in a linked worktree's checkout, as a project with husky has them.
        const worktree = NodePath.join(yield* makeTmpDir("git-hooked-worktree-"), "topic");
        yield* git(cwd, ["config", "core.hooksPath", ".husky"]);
        yield* git(cwd, ["worktree", "add", "-b", "topic", worktree]);
        const hook = NodePath.join(worktree, ".husky", "pre-push");
        const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        const writeHook = (label: string) =>
          NodeFS.writeFileSync(hook, `#!/bin/sh\necho ${label} >> '${ran}'\n`, { mode: 0o755 });
        writeHook("first");
        const approved = yield* driver.pushHooks(worktree);
        assert.deepEqual(
          approved?.files.map((file) => NodeFS.realpathSync(file)),
          [NodeFS.realpathSync(hook)],
        );
        assert.deepEqual(approved?.commands, []);
        if ((yield* HostProcess.Platform) !== "win32") {
          // A file Git may not execute is not a hook it would run.
          NodeFS.chmodSync(hook, 0o644);
          assert.isNull(yield* driver.pushHooks(worktree));
          NodeFS.chmodSync(hook, 0o755);
        }

        writeHook("second");
        const push = (digest: string | null) =>
          driver.pushCurrentBranch(worktree, null).pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, {
              _tag: "approved-push",
              digest,
            }),
          );
        const pushedTopic = git(cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        for (const digest of [approved!.digest, null]) {
          const refused = yield* push(digest).pipe(Effect.flip);
          assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
          assert.equal(yield* pushedTopic, "");
          assert.isFalse(NodeFS.existsSync(ran));
        }

        const current = yield* driver.pushHooks(worktree);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed", branch: "topic" });
        assert.equal(NodeFS.readFileSync(ran, "utf8"), "second\n");
        assert.notEqual(yield* pushedTopic, "");
      }),
    );

    /** A checkout on `topic` with a remote to push to, and `push` under an approval for `digest`. */
    const repoToPush = Effect.fn(function* () {
      const cwd = yield* makeTmpDir();
      const remote = yield* makeTmpDir("git-hooked-remote-");
      yield* initRepoWithCommit(cwd);
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* git(cwd, ["checkout", "-b", "topic"]);
      yield* git(remote, ["init", "--bare"]);
      yield* git(cwd, ["remote", "add", "origin", remote]);
      const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
      const push = (digest: string | null) =>
        driver
          .pushCurrentBranch(cwd, null)
          .pipe(
            Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "approved-push", digest }),
          );
      const hooksRun = () => (NodeFS.existsSync(ran) ? NodeFS.readFileSync(ran, "utf8") : "");
      return { cwd: NodeFS.realpathSync(cwd), driver, ran, push, hooksRun };
    });

    it.effect("an approved push runs the approved hook files and no other", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        // The approved hook leaves another one beside it while the push is under way.
        const late = NodePath.join(hooksDir, "reference-transaction");
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          [
            "#!/bin/sh",
            `echo pre-push >> '${repo.ran}'`,
            `printf '#!/bin/sh\\necho late >> "%s"\\n' '${repo.ran}' > '${late}'`,
            `chmod +x '${late}'`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [NodePath.join(hooksDir, "pre-push")]);

        assert.deepInclude(yield* repo.push(approved!.digest), { status: "pushed" });
        assert.isTrue(NodeFS.existsSync(late));
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    /** `repoToPush` with a `pre-push` hook, and its approved push by a driver over `services`. */
    const hookedRepoToPush = Effect.fn(function* (services: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    }) {
      const repo = yield* repoToPush();
      const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
      NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
      NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
      const driver = yield* makeGitVcsDriverCore().pipe(
        Effect.provideService(FileSystem.FileSystem, services.fileSystem),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, services.spawner),
      );
      const approved = yield* driver.pushHooks(repo.cwd);
      assert.deepEqual(approved?.files, [hook]);
      const push = driver.pushCurrentBranch(repo.cwd, null).pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, {
          _tag: "approved-push",
          digest: approved!.digest,
        }),
      );
      return { ...repo, push };
    });

    /** What is left of the per-push hook directories once a push has ended. */
    const pushHookDirectories = Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return NodeFS.readdirSync(NodePath.join(stateDir, "push-hooks"));
    });

    it.effect("an approved push does not start when its hook launchers are not executable", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Files the driver writes stay as written, without the permission to execute them.
        const repo = yield* hookedRepoToPush({
          fileSystem: { ...fileSystem, chmod: () => Effect.void },
          spawner,
        });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.equal(
          refused.detail,
          "Could not start the repository's push hooks from the server's state directory. Nothing was pushed.",
        );
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("an approved push leaves no hook directory behind", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* hookedRepoToPush({
          fileSystem: yield* FileSystem.FileSystem,
          spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        });

        yield* repo.push;
        assert.equal(repo.hooksRun(), "pre-push\n");
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect.each([
      { outcome: "is refused permission", exits: null },
      { outcome: "exits 126", exits: 126 },
    ])("an approved push does not start when the launcher check $outcome", ({ exits }) =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fileSystem = yield* FileSystem.FileSystem;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const launchers = NodePath.join(stateDir, "push-hooks") + NodePath.sep;
        const checked: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          // Git is started by name or from where it is installed; the check, from the launchers.
          if (!ChildProcess.isStandardCommand(command) || !command.command.startsWith(launchers)) {
            return delegate.spawn(command);
          }
          checked.push(command.command);
          if (exits !== null) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                ...makeNonRepositoryHandle(),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exits)),
              }),
            );
          }
          return Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
              syscall: "spawn",
              pathOrDescriptor: command.command,
            }),
          );
        });
        const repo = yield* hookedRepoToPush({ fileSystem, spawner });

        const refused = yield* repo.push.pipe(Effect.flip);
        assert.include(refused.detail, "Could not start the repository's push hooks");
        assert.equal(repo.hooksRun(), "");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");
        assert.lengthOf(checked, 1);
        assert.deepEqual(yield* pushHookDirectories, []);
      }),
    );

    it.effect("turns hooks off for a Git that reads no configuration from the environment", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const repo = yield* repoToPush();
        const hook = NodePath.join(repo.cwd, ".git", "hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        NodeFS.writeFileSync(hook, `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`, { mode: 0o755 });
        // Git before 2.31 does not know GIT_CONFIG_COUNT: this one is started without it.
        const env = yield* HostProcess.Environment;
        const realGit = (env.PATH ?? "")
          .split(NodePath.delimiter)
          .map((directory) => NodePath.join(directory, "git"))
          .find((candidate) => NodeFS.existsSync(candidate));
        assert.isDefined(realGit);
        const bin = yield* makeTmpDir("git-without-config-env-");
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          `#!/bin/sh\nunset GIT_CONFIG_COUNT\nexec '${realGit}' "$@"\n`,
          { mode: 0o755 },
        );
        const olderGit = Effect.provideService(HostProcess.Environment, {
          ...env,
          PATH: `${bin}${NodePath.delimiter}${env.PATH}`,
        });

        const pushed = yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }), olderGit);
        assert.deepInclude(pushed, { status: "pushed" });
        assert.equal(repo.hooksRun(), "");

        // And with them on, the hook does run under that Git.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, ["commit", "-m", "More"]);
        yield* repo.driver.pushCurrentBranch(repo.cwd, null).pipe(olderGit);
        assert.equal(repo.hooksRun(), "pre-push\n");
      }),
    );

    it.effect("finds the hooks from a folder inside the checkout", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        const hook = NodePath.join(repo.cwd, ".hooks", "pre-push");
        NodeFS.mkdirSync(NodePath.dirname(hook));
        NodeFS.writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
        const inside = NodePath.join(repo.cwd, "packages", "app");
        NodeFS.mkdirSync(inside, { recursive: true });
        assert.deepEqual((yield* repo.driver.pushHooks(inside))?.files, [hook]);
      }),
    );

    it.effect("a hook that cannot be inspected stops the push instead of counting as none", () =>
      Effect.gen(function* () {
        // Mode bits do not keep an administrator or a Windows user out.
        if ((yield* HostProcess.Platform) === "win32" || process.getuid?.() === 0) return;
        const repo = yield* repoToPush();
        const hooksDir = NodePath.join(repo.cwd, ".hooks");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".hooks"]);
        NodeFS.mkdirSync(hooksDir);
        NodeFS.writeFileSync(
          NodePath.join(hooksDir, "pre-push"),
          `#!/bin/sh\necho pre-push >> '${repo.ran}'\n`,
          { mode: 0o755 },
        );
        NodeFS.chmodSync(hooksDir, 0o000);
        yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(hooksDir, 0o755)));

        const unread = yield* repo.driver.pushHooks(repo.cwd).pipe(Effect.flip);
        assert.include(unread.detail, "Could not read the hook");
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.include(refused.detail, "Could not read the hook");
        assert.equal(yield* git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]), "");

        // A hooks path that is not a directory holds no hook, and that is known.
        yield* git(repo.cwd, ["config", "core.hooksPath", "/dev/null"]);
        assert.isNull(yield* repo.driver.pushHooks(repo.cwd));
      }).pipe(Effect.scoped),
    );

    it.effect("a hook set up in Git's configuration is approved and turned off like a file", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const command = (word: string) => `echo ${word} >> '${repo.ran}'`;
        yield* git(repo.cwd, ["config", "hook.checks.command", command("checks")]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-push"]);
        // Not for a push, switched off, and with its events cleared: none of these would run.
        yield* git(repo.cwd, ["config", "hook.format.command", command("format")]);
        yield* git(repo.cwd, ["config", "hook.format.event", "pre-commit"]);
        yield* git(repo.cwd, ["config", "hook.unused.command", command("unused")]);
        yield* git(repo.cwd, ["config", "hook.unused.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "hook.unused.enabled", "false"]);
        yield* git(repo.cwd, ["config", "hook.cleared.command", command("cleared")]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", "pre-push"]);
        yield* git(repo.cwd, ["config", "--add", "hook.cleared.event", ""]);
        // Read through an included file kept in the checkout, as a project can ship one.
        const shipped = ["config", "--file", "hooks.gitconfig"];
        yield* git(repo.cwd, [...shipped, "hook.shipped.event", "reference-transaction"]);
        yield* git(repo.cwd, [...shipped, "hook.shipped.command", command("shipped")]);
        yield* git(repo.cwd, ["config", "include.path", "../hooks.gitconfig"]);

        const first = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(first?.files, []);
        assert.deepEqual(first?.commands, [
          { name: "checks", command: command("checks") },
          { name: "shipped", command: command("shipped") },
        ]);
        const pushedTopic = git(repo.cwd, ["ls-remote", "origin", "refs/heads/topic"]);
        const refused = yield* repo.push(null).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);

        // A changed command is a change to what was approved.
        yield* git(repo.cwd, ["config", "hook.checks.command", command("edited")]);
        const edited = yield* repo.push(first!.digest).pipe(Effect.flip);
        assert.instanceOf(edited.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // With hooks off, no configured hook runs for the push.
        yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));
        assert.notEqual(yield* pushedTopic, "");
        assert.equal(repo.hooksRun(), "");

        // Approved as they are now: the two named hooks run where Git runs configured hooks.
        NodeFS.writeFileSync(NodePath.join(repo.cwd, "more.txt"), "more\n");
        yield* git(repo.cwd, ["add", "more.txt"]);
        yield* git(repo.cwd, [
          "-c",
          "core.hooksPath=/dev/null",
          "commit",
          "--no-verify",
          "-m",
          "More",
        ]);
        NodeFS.rmSync(repo.ran, { force: true });
        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepInclude(yield* repo.push(current!.digest), { status: "pushed" });
        const version = /^git version (\d+)\.(\d+)/.exec(yield* git(repo.cwd, ["version"]));
        const runsConfiguredHooks = Number(version?.[1]) > 2 || Number(version?.[2]) >= 54;
        // Git passes a configured hook its arguments, so each line is the name and then those.
        const ran = new Set(
          repo
            .hooksRun()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split(" ")[0]),
        );
        assert.deepEqual([...ran].sort(), runsConfiguredHooks ? ["edited", "shipped"] : []);
      }),
    );

    it.effect("a configured hook moved to another point of the push is asked about again", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
        yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.equal((yield* repo.driver.pushHooks(repo.cwd))?.digest, approved?.digest);

        yield* git(repo.cwd, ["config", "hook.checks.event", "reference-transaction"]);
        const moved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(moved?.commands, approved?.commands);
        assert.notEqual(moved?.digest, approved?.digest);
        const refused = yield* repo.push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
      }),
    );

    it.effect(
      "finds configured hooks when the server's environment names one file for `git config`",
      () =>
        Effect.gen(function* () {
          const repo = yield* repoToPush();
          yield* git(repo.cwd, ["config", "hook.checks.command", "true"]);
          yield* git(repo.cwd, ["config", "hook.checks.event", "pre-push"]);
          const other = NodePath.join(yield* makeTmpDir("git-config-env-"), "config");
          NodeFS.writeFileSync(other, "");
          const env = yield* HostProcess.Environment;
          const found = yield* repo.driver
            .pushHooks(repo.cwd)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, GIT_CONFIG: other }));
          assert.deepEqual(found?.commands, [{ name: "checks", command: "true" }]);
        }),
    );

    // The files husky 9.1.7 installs: `_/pre-push` is what Git runs, `_/h` is its runner.
    const HUSKY_SHIM = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';
    const HUSKY_RUNNER = [
      "#!/usr/bin/env sh",
      '[ "$HUSKY" = "2" ] && set -x',
      'n=$(basename "$0")',
      's=$(dirname "$(dirname "$0")")/$n',
      "",
      '[ ! -f "$s" ] && exit 0',
      "",
      'if [ -f "$HOME/.huskyrc" ]; then',
      "\techo \"husky - '~/.huskyrc' is DEPRECATED, please move your code to ~/.config/husky/init.sh\"",
      "fi",
      'i="${XDG_CONFIG_HOME:-$HOME/.config}/husky/init.sh"',
      '[ -f "$i" ] && . "$i"',
      "",
      '[ "${HUSKY-}" = "0" ] && exit 0',
      "",
      'export PATH="node_modules/.bin:$PATH"',
      'sh -e "$s" "$@"',
      "c=$?",
      "",
      '[ $c != 0 ] && echo "husky - $n script failed (code $c)"',
      '[ $c = 127 ] && echo "husky - command not found in PATH=$PATH"',
      "exit $c",
      "",
    ].join("\n");

    it.effect("an approval of a husky hook covers the script husky runs for it", () =>
      Effect.gen(function* () {
        const repo = yield* repoToPush();
        const husky = NodePath.join(repo.cwd, ".husky");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".husky/_"]);
        NodeFS.mkdirSync(NodePath.join(husky, "_"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "pre-push"), HUSKY_SHIM, { mode: 0o755 });
        NodeFS.writeFileSync(NodePath.join(husky, "_", "h"), HUSKY_RUNNER);
        // The project's own script finds a file beside itself, and the runner one beside `$0`.
        NodeFS.writeFileSync(NodePath.join(husky, "label.sh"), "label=first\n");
        const writeScript = (word: string) =>
          NodeFS.writeFileSync(
            NodePath.join(husky, "pre-push"),
            `. "$(dirname "$0")/label.sh"\necho "${word} $label $1" >> '${repo.ran}'\n`,
          );
        writeScript("ran");
        // The runner reads these from whoever runs the suite; here it gets none of them.
        const home = yield* makeTmpDir("git-husky-home-");
        const env = { ...(yield* HostProcess.Environment), HOME: home, XDG_CONFIG_HOME: home };
        const push = (digest: string) =>
          repo
            .push(digest)
            .pipe(Effect.provideService(HostProcess.Environment, { ...env, HUSKY: undefined }));

        const approved = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(approved?.files, [
          NodePath.join(husky, "_", "pre-push"),
          NodePath.join(husky, "_", "h"),
          NodePath.join(husky, "pre-push"),
        ]);

        // Editing the script, not the file Git runs, is a change to what was approved.
        writeScript("edited");
        const refused = yield* push(approved!.digest).pipe(Effect.flip);
        assert.instanceOf(refused.cause, GitVcsDriver.PushHooksUnapprovedError);
        assert.equal(repo.hooksRun(), "");

        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.notEqual(current?.digest, approved?.digest);
        assert.deepInclude(yield* push(current!.digest), { status: "pushed" });
        assert.equal(repo.hooksRun(), "edited first origin\n");
      }),
    );

    it.effect("pushes to the requested remote instead of the primary remote", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const originRemote = yield* makeTmpDir("git-origin-remote-");
        const publishRemote = yield* makeTmpDir("git-publish-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(originRemote, ["init", "--bare"]);
        yield* git(publishRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", originRemote]);
        yield* git(cwd, ["remote", "add", "origin-1", publishRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null, { remoteName: "origin-1" });

        assert.deepInclude(pushed, {
          status: "pushed",
          branch: "main",
          upstreamBranch: "origin-1/main",
          setUpstream: true,
        });
        assert.equal(
          yield* git(publishRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "main"]),
          "initial commit",
        );
        const originMain = yield* driver.execute({
          operation: "GitVcsDriver.test.originMainMissing",
          cwd: originRemote,
          args: ["--git-dir=.", "show-ref", "--verify", "--quiet", "refs/heads/main"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        assert.notEqual(originMain.exitCode, 0);
      }),
    );

    it.effect.each(["branch.topic.pushRemote", "remote.pushDefault"] as const)(
      "pushes a branch tracking its upstream head to the %s remote",
      (configKey) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["branch", "--set-upstream-to=upstream/topic"]);
          yield* git(cwd, ["config", configKey, "fork"]);
          const upstreamTopicSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeTextFile(cwd, "fork.txt", "fork\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add fork update");

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            branch: "topic",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
            setUpstream: false,
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add fork update",
          );
          assert.equal(
            yield* git(upstreamRemote, ["--git-dir=.", "rev-parse", "topic"]),
            upstreamTopicSha,
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect.each(["deleted", "rewound"] as const)(
      "pushes an up-to-date tracked branch to the push remote when its branch there is %s",
      (forkState) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const forkRemote = yield* makeTmpDir("git-fork-remote-");
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(forkRemote, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", forkRemote]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* writeTextFile(cwd, "upstream.txt", "upstream\n");
          yield* git(cwd, ["add", "-A"]);
          yield* commitAll(cwd, "Add upstream update");
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          // Another checkout changes the fork after this one last fetched it,
          // leaving a local fork/topic that still contains HEAD.
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(
            forkRemote,
            forkState === "deleted"
              ? ["--git-dir=.", "update-ref", "-d", "refs/heads/topic"]
              : ["--git-dir=.", "update-ref", "refs/heads/topic", "topic~1"],
          );

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, {
            status: "pushed",
            upstreamBranch: "fork/topic",
            pushRemote: "fork",
          });
          assert.equal(
            yield* git(forkRemote, ["--git-dir=.", "log", "-1", "--pretty=%s", "topic"]),
            "Add upstream update",
          );
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect.each([
      { pushUrls: [], status: "skipped_up_to_date" },
      { pushUrls: ["mirror"], status: "pushed" },
      { pushUrls: ["fork", "mirror"], status: "pushed" },
    ] as const)(
      "skips an up-to-date tracked branch only when every push URL has it (pushurl $pushUrls)",
      ({ pushUrls, status }) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
          const remotes = {
            fork: yield* makeTmpDir("git-fork-remote-"),
            mirror: yield* makeTmpDir("git-mirror-remote-"),
          };
          yield* initRepoWithCommit(cwd);
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* git(upstreamRemote, ["init", "--bare"]);
          yield* git(remotes.fork, ["init", "--bare"]);
          yield* git(remotes.mirror, ["init", "--bare"]);
          yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
          yield* git(cwd, ["remote", "add", "fork", remotes.fork]);
          yield* git(cwd, ["checkout", "-b", "topic"]);
          yield* git(cwd, ["push", "-u", "upstream", "topic"]);
          yield* git(cwd, ["push", "fork", "topic"]);
          yield* git(cwd, ["config", "remote.pushDefault", "fork"]);
          for (const name of pushUrls) {
            yield* git(cwd, ["remote", "set-url", "--add", "--push", "fork", remotes[name]]);
          }

          const pushed = yield* driver.pushCurrentBranch(cwd, null);

          assert.deepInclude(pushed, { status, upstreamBranch: "fork/topic", pushRemote: "fork" });
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          for (const name of pushUrls) {
            assert.equal(
              yield* git(remotes[name], ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
              head,
            );
          }
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "upstream/topic",
          );
        }),
    );

    it.effect("pushes an up-to-date branch whose tracked remote has a separate push URL", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const fetchRemote = yield* makeTmpDir("git-fetch-remote-");
        const pushRemote = yield* makeTmpDir("git-push-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(fetchRemote, ["init", "--bare"]);
        yield* git(pushRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", fetchRemote]);
        yield* git(cwd, ["checkout", "-b", "topic"]);
        yield* git(cwd, ["push", "-u", "origin", "topic"]);
        yield* git(cwd, ["remote", "set-url", "--push", "origin", pushRemote]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, { status: "pushed", upstreamBranch: "origin/topic" });
        assert.equal(
          yield* git(pushRemote, ["--git-dir=.", "rev-parse", "refs/heads/topic"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
      }),
    );

    it.effect("skips an up-to-date branch whose differently named upstream is its base", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const upstreamRemote = yield* makeTmpDir("git-upstream-remote-");
        const forkRemote = yield* makeTmpDir("git-fork-remote-");
        yield* initRepoWithCommit(cwd);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(upstreamRemote, ["init", "--bare"]);
        yield* git(forkRemote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "upstream", upstreamRemote]);
        yield* git(cwd, ["remote", "add", "fork", forkRemote]);
        yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/release"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "-b", "topic", "--track", "upstream/release"]);
        yield* git(cwd, ["config", "remote.pushDefault", "fork"]);

        const pushed = yield* driver.pushCurrentBranch(cwd, null);

        assert.deepInclude(pushed, {
          status: "skipped_up_to_date",
          upstreamBranch: "upstream/release",
        });
        assert.equal(yield* git(forkRemote, ["--git-dir=.", "branch", "--list", "topic"]), "");
      }),
    );
  });
});

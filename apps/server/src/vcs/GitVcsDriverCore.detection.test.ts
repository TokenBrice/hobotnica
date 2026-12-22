import { assert, it, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type GitCommandError, VcsUnsupportedOperationError } from "@hobotnica/contracts";

import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  makeNonRepositoryHandle,
  makeSuccessfulHandle,
} from "./GitVcsDriverCore.testkit.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

const DETECT_COMMAND = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

const spawnedCommand = (command: ChildProcess.Command) => {
  assert.isTrue(ChildProcess.isStandardCommand(command));
  const { args, options } = command as ChildProcess.StandardCommand;
  return { command: args.join(" "), cwd: options.cwd ?? "" };
};

const layerSpawning = (
  spawn: (input: {
    readonly command: string;
    readonly cwd: string;
  }) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle>,
) =>
  Layer.fresh(GitVcsDriver.layer).pipe(
    Layer.provide(
      Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawn(spawnedCommand(command))),
      ),
    ),
    Layer.provide(layerServerConfig),
    Layer.provide(layerNodePlatform),
  );

describe("Git repository detection", () => {
  const makeDiskBackedLayer = (rootDir: string, calls: string[]) =>
    layerSpawning(({ command, cwd }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        calls.push(command);
        let repoDir: string | null = cwd;
        while (repoDir !== null && !(yield* fs.exists(path.join(repoDir, ".git")))) {
          repoDir = repoDir === rootDir ? null : path.dirname(repoDir);
        }
        return repoDir === null
          ? makeNonRepositoryHandle()
          : makeSuccessfulHandle(
              command === DETECT_COMMAND
                ? `true\n${repoDir}\n${path.relative(cwd, path.join(repoDir, ".git"))}\n`
                : "",
            );
      }).pipe(Effect.provide(layerNodePlatform), Effect.orDie),
    );

  it.effect("detects again when a cached repository is removed from disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-git-detection-" });
      yield* fs.makeDirectory(path.join(repoDir, ".git"));
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.equal(yield* driver.repositoryRoot(repoDir), repoDir);

        yield* fs.remove(path.join(repoDir, ".git"), { recursive: true });

        assert.equal(yield* driver.repositoryRoot(repoDir), null);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 2);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(layerNodePlatform)),
  );

  it.effect("detects again when git init creates a repository inside a cached one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-git-detection-" });
      yield* fs.makeDirectory(path.join(parentDir, ".git"));
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (const [repoRel, cwdRel] of [
          ["project", "project"],
          ["..cache", path.join("..cache", "sub")],
        ] as const) {
          const nestedRepoDir = path.join(parentDir, repoRel);
          const cwd = path.join(parentDir, cwdRel);
          yield* fs.makeDirectory(cwd, { recursive: true });

          assert.equal(yield* driver.repositoryRoot(cwd), parentDir);

          yield* fs.makeDirectory(path.join(nestedRepoDir, ".git"));

          assert.equal(yield* driver.repositoryRoot(cwd), nestedRepoDir);
        }
      }).pipe(Effect.provide(makeDiskBackedLayer(parentDir, calls)));
    }).pipe(Effect.provide(layerNodePlatform)),
  );

  it.effect("detects a repository created after a negative lookup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-git-detection-" });
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.equal(yield* driver.repositoryRoot(repoDir), null);

        yield* fs.makeDirectory(path.join(repoDir, ".git"));

        assert.equal(yield* driver.repositoryRoot(repoDir), repoDir);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 2);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(layerNodePlatform)),
  );

  const unreadableHandle = () =>
    ChildProcessSpawner.makeHandle({
      ...makeNonRepositoryHandle(),
      stderr: Stream.encodeText(Stream.make("fatal: bad config line 1 in file .git/config")),
    });
  const makeFailingLayer = (detected: ChildProcessSpawner.ChildProcessHandle) =>
    layerSpawning(({ command }) =>
      Effect.succeed(command === DETECT_COMMAND ? detected : unreadableHandle()),
    );

  it.effect("reads only a failed work-tree probe as no repository", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        assert.equal(yield* driver.repositoryRoot("/repo"), null);
        const failure = yield* driver.detectRepository("/repo").pipe(Effect.flip);
        assert.equal(failure.detail, "Git could not read the repository.");
      }).pipe(Effect.provide(makeFailingLayer(unreadableHandle())));

      // A newline in the root path makes detection ask for it again.
      const fallbackFailure = yield* GitVcsDriver.GitVcsDriver.pipe(
        Effect.flatMap((driver) => driver.repositoryRoot("/repo")),
        Effect.provide(makeFailingLayer(makeSuccessfulHandle("true\n/re\npo\n.git\n"))),
        Effect.flip,
      );
      assert.equal(fallbackFailure._tag, "GitCommandError");
    }),
  );

  it.effect("refuses colocated checkouts configured for an unsupported VCS kind", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-vcs-jj-" });
      const repoDir = path.join(rootDir, "repo");
      const subDir = path.join(repoDir, "nested");
      yield* fs.makeDirectory(path.join(repoDir, ".git"), { recursive: true });
      yield* fs.makeDirectory(subDir, { recursive: true });

      const calls: Array<string> = [];
      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Prime cache as git first, then add explicit jj config and confirm refusal.
        assert.equal(yield* driver.repositoryRoot(subDir), repoDir);

        yield* fs.makeDirectory(path.join(repoDir, ".hobotnica"), { recursive: true });
        yield* fs.writeFileString(
          path.join(repoDir, ".hobotnica", "vcs.json"),
          JSON.stringify({ vcs: { kind: "jj" } }),
        );
        const target = { cwd: subDir, refName: "main" };
        const operations: Record<string, Effect.Effect<unknown, GitCommandError>> = {
          repositoryRoot: driver.repositoryRoot(subDir),
          listRemotes: driver.listRemotes(subDir),
          currentBranch: driver.currentBranch(subDir),
          hasCommit: driver.hasCommit(target),
          hasRefNamed: driver.hasRefNamed(target),
          upstreamDivergence: driver.upstreamDivergence(subDir),
          listRefs: driver.listRefs({ cwd: subDir }),
          listLocalBranchNames: driver.listLocalBranchNames(subDir),
          resolvePrimaryRemoteName: driver.resolvePrimaryRemoteName(subDir),
          resolveDefaultBranchName: driver.resolveDefaultBranchName(subDir, "origin"),
          resolveRemoteTrackingCommit: driver.resolveRemoteTrackingCommit({
            ...target,
            fallbackRemoteName: "origin",
          }),
          resolveWorktreeBaseRemote: driver.resolveWorktreeBaseRemote(target),
          fetchWorktreeBaseCommit: driver.fetchWorktreeBaseCommit(target),
          fetchRemoteTrackingBranch: driver.fetchRemoteTrackingBranch({
            cwd: subDir,
            remoteName: "origin",
            remoteBranch: "main",
          }),
          pullCurrentBranch: driver.pullCurrentBranch(subDir),
          pushCurrentBranch: driver.pushCurrentBranch(subDir, null),
          createWorktree: driver.createWorktree({ ...target, path: null }),
          removeWorktree: driver.removeWorktree({ cwd: subDir, path: path.join(rootDir, "wt") }),
          pruneWorktrees: driver.pruneWorktrees({ cwd: subDir }),
          deleteLocalBranch: driver.deleteLocalBranch(target),
          renameBranch: driver.renameBranch({
            cwd: subDir,
            oldBranch: "main",
            newBranch: "trunk",
          }),
          writeConfigValue: driver.writeConfigValue({ cwd: subDir, key: "a.b", value: "c" }),
        };
        calls.length = 0;
        for (const [name, operation] of Object.entries(operations)) {
          const failure = yield* Effect.flip(Effect.asVoid(operation));
          assert.instanceOf(failure.cause, VcsUnsupportedOperationError, name);
        }
        const statusReads: Record<string, Effect.Effect<unknown>> = {
          headPath: driver.headPath(subDir),
          readStatusRefreshRefs: driver.readStatusRefreshRefs(subDir),
          readBranchTip: driver.readStatusRefreshRefs(subDir, { branch: "main" }),
          readStatusPoll: driver.readStatusPoll(subDir, "main", true),
          readRefSnapshot: driver.readRefSnapshot(subDir),
        };
        for (const [name, read] of Object.entries(statusReads)) {
          assert.isNull(yield* read, name);
        }
        assert.deepEqual(calls, []);

        // Explicit git config remains accepted.
        yield* fs.writeFileString(
          path.join(repoDir, ".hobotnica", "vcs.json"),
          JSON.stringify({ vcsKind: "git" }),
        );
        assert.equal(yield* driver.repositoryRoot(subDir), repoDir);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(layerNodePlatform)),
  );
});

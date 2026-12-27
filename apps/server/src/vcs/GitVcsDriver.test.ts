import * as Exit from "effect/Exit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { assert, it } from "@effect/vitest";

import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-contract-",
});
const layerGitContract = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(layerNodePlatform),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({
      operation: "GitVcsDriver.contract.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

it.effect("GitVcsDriver detects no repository outside one", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "hobotnica-git-detect-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;

    assert.equal(yield* driver.detectRepository(cwd), null);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver detects repository identity inside a repository and nested folders", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "hobotnica-git-detect-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* runGit(cwd, ["init"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));

    const identity = yield* driver.detectRepository(cwd);
    assert.equal(identity?.rootPath, yield* fileSystem.realPath(cwd));
    const nested = yield* driver.detectRepository(path.join(cwd, "src"));
    assert.equal(nested?.rootPath, identity?.rootPath);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  {
    fetchUrl: "https://github.com/pingdotgg/t3code.git",
    pushUrl: "git@github.com:octocat/t3code.git",
    lineEnding: "\n",
  },
  { fetchUrl: "../team repos/shared.git", pushUrl: "../team repos/push.git", lineEnding: "\n" },
  {
    fetchUrl: " ../team repos/shared (fetch) [blob:none].git ",
    pushUrl: "../team repos/push (push).git\t",
    lineEnding: "\r\n",
  },
])(
  "lists the fetch and push URLs of a partial clone remote (%j)",
  ({ fetchUrl, pushUrl, lineEnding }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-partial-clone-remotes-",
      });
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const driver = yield* GitVcsDriver.make.pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.map(delegate.spawn(command), (handle) =>
              ChildProcessSpawner.makeHandle({
                ...handle,
                stdout: handle.stdout.pipe(
                  Stream.decodeText(),
                  Stream.map((text) => text.replace(/\r?\n/g, lineEnding)),
                  Stream.encodeText,
                ),
              }),
            ),
          ),
        ),
      );
      yield* runGit(cwd, ["init"]);
      yield* runGit(cwd, ["remote", "add", "origin", fetchUrl]);
      yield* runGit(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
      yield* runGit(cwd, ["config", "remote.origin.promisor", "true"]);
      yield* runGit(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);

      const result = yield* driver.listRemotes(cwd).pipe(
        Effect.updateService(HostProcess.Environment, (env) => ({
          ...env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        })),
      );
      assert.deepEqual(result.remotes, [
        {
          name: "origin",
          url: fetchUrl,
          pushUrl: Option.some(pushUrl),
          isPrimary: true,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Forking the server for every git call stalls its event loop in proportion to its RSS.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "runs git from the process launcher instead of forking the server",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const result = yield* driver.execute({
        operation: "GitVcsDriver.test.parentPid",
        cwd: process.cwd(),
        args: ["-c", "alias.parent-pid=!awk '{print $4}' /proc/$PPID/stat", "parent-pid"],
      });

      assert.match(result.stdout.trim(), /^[1-9]\d*$/);
      assert.notStrictEqual(Number(result.stdout.trim()), process.pid);
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provideMerge(VcsProcess.layer),
          // The server's spawner stack, as server.ts builds it.
          Layer.provide(ProcessLauncher.layerServer),
          Layer.provideMerge(layerNodePlatform),
        ),
      ),
    ),
);

it.effect("GitVcsDriver treats a missing git executable as outside any repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-missing-git-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;

    assert.strictEqual(
      yield* driver
        .detectRepository(cwd)
        .pipe(Effect.provideService(HostProcess.Environment, { PATH: cwd })),
      null,
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "GitVcsDriver detects a repository whose path contains a newline",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-newline-repo-" });
      const cwd = path.join(parent, "multi\nline");
      yield* fileSystem.makeDirectory(cwd);
      yield* runGit(cwd, ["init"]);
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const repository = yield* driver.detectRepository(cwd);
      assert.strictEqual(repository?.rootPath, yield* fileSystem.realPath(cwd));
      assert.strictEqual(repository?.metadataPath, ".git");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "GitVcsDriver keeps whitespace at the end of repository paths",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-edge-space-repo-" });
      const driver = yield* GitVcsDriver.GitVcsDriver;
      // The newline name takes the per-path fallback; the others take the one-spawn answer.
      for (const name of ["repo ", "repo\r", "multi\nline "]) {
        const cwd = path.join(parent, name);
        const gitDir = path.join(parent, `${name.replace("\n", "")} metadata\u00a0`);
        yield* fileSystem.makeDirectory(cwd);
        yield* runGit(cwd, ["init", `--separate-git-dir=${gitDir}`]);

        const repository = yield* driver.detectRepository(cwd);
        assert.strictEqual(repository?.rootPath, yield* fileSystem.realPath(cwd));
        assert.strictEqual(repository?.metadataPath, yield* fileSystem.realPath(gitDir));
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "GitVcsDriver still fails detection when git exists but cannot be spawned",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bin = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-" });
      // A file without the execute bit fails to spawn with a permission error.
      yield* fileSystem.writeFileString(path.join(bin, "git"), "");
      const driver = yield* GitVcsDriver.GitVcsDriver;

      const detectionError = yield* driver
        .detectRepository(bin)
        .pipe(Effect.provideService(HostProcess.Environment, { PATH: bin }), Effect.flip);
      assert.strictEqual(detectionError.detail, "Failed to spawn Git process.");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver fails repository probes when git cannot read the repository config", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bad-config-" });
    // The included file's path appears in Git's message and must not read as "no repository".
    const includeDir = path.join(root, "not a git repository");
    yield* fileSystem.makeDirectory(includeDir);
    yield* fileSystem.writeFileString(path.join(includeDir, "included"), "invalid config\n");
    const configs = {
      direct: "invalid config\n",
      included: `[include]\n\tpath = ${path.join(includeDir, "included")}\n`,
    };
    const driver = yield* GitVcsDriver.GitVcsDriver;

    for (const [name, config] of Object.entries(configs)) {
      const cwd = path.join(root, name);
      yield* fileSystem.makeDirectory(cwd);
      yield* runGit(cwd, ["init"]);
      yield* fileSystem.writeFileString(path.join(cwd, ".git", "config"), config);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(driver.detectRepository(cwd))),
        `a bad ${name} config is an operational failure, not an absent repository`,
      );
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver reports no repository for a deleted cwd or a bare repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-no-work-tree-" });
    const bare = path.join(root, "bare.git");
    yield* fileSystem.makeDirectory(bare);
    yield* runGit(bare, ["init", "--bare"]);
    const driver = yield* GitVcsDriver.GitVcsDriver;

    for (const cwd of [path.join(root, "deleted"), bare]) {
      assert.equal(yield* driver.detectRepository(cwd), null, cwd);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver reports no repository when old Git answers false before failing", () =>
  Effect.gen(function* () {
    // Git before 2.38 ignores safe.bareRepository, so a bare repo prints "false" and exits 128.
    const driver = yield* GitVcsDriver.make.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make("false\n")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(128),
              }),
              stderr: Stream.encodeText(
                Stream.make("fatal: this operation must be run in a work tree\n"),
              ),
            }),
          ),
        ),
      ),
    );

    assert.equal(yield* driver.detectRepository(process.cwd()), null);
  }).pipe(Effect.provide(layerGitContract)),
);

it.effect("finds a name among the refs of every namespace", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
      ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
      ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
    ]) {
      yield* driver.execute({ operation: "test.setupRepo", cwd, args });
    }
    const found = yield* Effect.forEach(
      ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
      (refName) => driver.hasRefNamed({ cwd, refName }),
    );
    assert.deepEqual(found, [true, true, true, true, false, false]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
    const driver = yield* GitVcsDriver.make.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("spawned Git")),
      ),
    );
    assert.strictEqual(yield* driver.headPath(`${parent}/removed`), null);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("tells a missing commit from a missing repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "hobotnica-has-commit-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const failure = yield* driver.hasCommit({ cwd, refName: "HEAD" }).pipe(Effect.flip);
    assert.include(failure.detail, "No git repository was detected");
    yield* runGit(cwd, ["init"]);
    assert.isFalse(yield* driver.hasCommit({ cwd, refName: "HEAD" }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

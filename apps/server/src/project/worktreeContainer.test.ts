import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ProcessRunner from "../processRunner.ts";
import { makeIsWorktreeContainer } from "./worktreeContainer.ts";

/** Answers as a bare repository with one linked worktree, recording each command's environment. */
const makeFakeGit = (linkedWorktree: string, envs: Array<NodeJS.ProcessEnv | undefined> = []) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.sync(() => {
        envs.push(input.env);
        return {
          stdout: input.args.includes("--is-bare-repository")
            ? "true\n"
            : `worktree /metadata\0bare\0\0worktree ${linkedWorktree}\0\0`,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

const git = Effect.fn("worktreeContainerTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  return yield* processRunner.run({
    command: "git",
    args: ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
  });
});

it.layer(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "isWorktreeContainer",
  (it) => {
    it.effect("is true only for a folder of worktrees around metadata that is no checkout", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const isWorktreeContainer = yield* makeIsWorktreeContainer;
        const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-container-test-" });

        const source = path.join(fixture, "source");
        yield* fileSystem.makeDirectory(source);
        yield* git(source, "init", "-b", "develop");
        yield* fileSystem.writeFileString(path.join(source, "README.md"), "readme\n");
        yield* git(source, "add", "README.md");
        yield* git(source, "commit", "-m", "init");

        const makeContainer = Effect.fn(function* (name: string, coreBare: boolean) {
          const root = path.join(fixture, name);
          yield* fileSystem.makeDirectory(root);
          yield* git(fixture, "clone", "--bare", source, path.join(root, ".bare"));
          yield* fileSystem.writeFileString(path.join(root, ".git"), "gitdir: ./.bare\n");
          yield* git(root, "worktree", "add", "develop", "develop");
          yield* git(root, "config", "core.bare", String(coreBare));
          return root;
        });
        const makeSeparateGitDirCheckout = Effect.fn(function* (name: string) {
          const root = path.join(fixture, name);
          yield* fileSystem.makeDirectory(root);
          yield* git(root, "init", "-b", "develop", "--separate-git-dir", ".metadata", ".");
          return root;
        });

        const container = yield* makeContainer("container", false);
        assert.isTrue(yield* isWorktreeContainer(container), "container");
        assert.isFalse(yield* isWorktreeContainer(path.join(container, "develop")), "its worktree");

        const linked = path.join(fixture, "link");
        yield* fileSystem.symlink(container, linked);
        assert.isTrue(yield* isWorktreeContainer(linked), "container through a symlink");

        // The issue's steps leave core.bare set; Initialize Git would clear it later.
        const bare = yield* makeContainer("bare", true);
        assert.isTrue(yield* isWorktreeContainer(bare), "core.bare container");

        // Git allows an orphan worktree before the first commit: no index, yet a valid checkout.
        const fresh = yield* makeSeparateGitDirCheckout("fresh");
        yield* git(fresh, "worktree", "add", "--orphan", "-b", "feature", "../fresh-feature");
        assert.isFalse(yield* isWorktreeContainer(fresh), "fresh checkout with an orphan worktree");

        const checkout = yield* makeSeparateGitDirCheckout("checkout");
        yield* fileSystem.writeFileString(path.join(checkout, "README.md"), "readme\n");
        yield* git(checkout, "add", "README.md");
        yield* git(checkout, "commit", "-m", "init");
        yield* git(checkout, "worktree", "add", "worktrees/feature", "-b", "feature");
        assert.isFalse(yield* isWorktreeContainer(checkout), "checkout with a nested worktree");

        const outside = path.join(fixture, "outside");
        yield* git(
          fixture,
          "clone",
          "--no-checkout",
          "--separate-git-dir",
          path.join(outside, ".metadata"),
          source,
          outside,
        );
        yield* git(outside, "worktree", "add", "../outside-feature", "-b", "feature");
        assert.isFalse(yield* isWorktreeContainer(outside), "worktrees outside the folder");
      }),
    );
    it.effect("finds a container with Git that rejects worktree list -z", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Git before 2.36 has no `worktree list -z` and exits with a usage error.
        const oldGitSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              return yield* Effect.die("expected a standard Git command");
            }
            if (command.args.includes("worktree") && command.args.includes("-z")) {
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(129)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(129),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.encodeText(Stream.make("error: unknown switch `z'")),
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }
            return yield* delegate.spawn(command);
          }),
        );
        const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
          Effect.provideServiceEffect(
            ProcessRunner.ProcessRunner,
            ProcessRunner.make().pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, oldGitSpawner),
            ),
          ),
        );
        const fixture = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-container-test-" });
        const source = path.join(fixture, "source");
        yield* fileSystem.makeDirectory(source);
        yield* git(source, "init", "-b", "develop");
        yield* fileSystem.writeFileString(path.join(source, "README.md"), "readme\n");
        yield* git(source, "add", "README.md");
        yield* git(source, "commit", "-m", "init");
        const root = path.join(fixture, "container");
        yield* fileSystem.makeDirectory(root);
        yield* git(fixture, "clone", "--bare", source, path.join(root, ".bare"));
        yield* fileSystem.writeFileString(path.join(root, ".git"), "gitdir: ./.bare\n");
        yield* git(root, "worktree", "add", "develop", "develop");

        assert.isTrue(yield* isWorktreeContainer(root));
      }),
    );

    it.effect.each([
      { gitDir: ".bare", worktree: "feature", expected: true },
      { gitDir: "..bare", worktree: "..feature", expected: true },
      { gitDir: ".", worktree: "feature", expected: false },
      { gitDir: "..", worktree: "feature", expected: false },
      { gitDir: "../root-sibling", worktree: "feature", expected: false },
      { gitDir: "escape", worktree: "feature", expected: false },
      { gitDir: ".bare", worktree: ".", expected: false },
      { gitDir: ".bare", worktree: "..", expected: false },
      { gitDir: ".bare", worktree: "../root-sibling", expected: false },
      { gitDir: ".bare", worktree: "escape", expected: false },
    ])(
      "is $expected for metadata at $gitDir and a worktree at $worktree",
      ({ gitDir, worktree, expected }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const fixture = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-container-test-",
          });
          const root = path.join(fixture, "root");
          const sibling = path.join(fixture, "root-sibling");
          for (const directory of [
            sibling,
            ...[".bare", "..bare", "feature", "..feature"].map((name) => path.join(root, name)),
          ]) {
            yield* fileSystem.makeDirectory(directory, { recursive: true });
          }
          yield* fileSystem.symlink(sibling, path.join(root, "escape"));
          yield* fileSystem.writeFileString(path.join(root, ".git"), `gitdir: ${gitDir}\n`);

          const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
            Effect.provideService(
              ProcessRunner.ProcessRunner,
              makeFakeGit(path.join(root, worktree)),
            ),
          );
          assert.strictEqual(yield* isWorktreeContainer(root), expected);
        }),
    );

    it.effect("derives Git's environment from the injected host environment", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-container-test-" });
        const worktree = path.join(root, "feature");
        yield* fileSystem.makeDirectory(path.join(root, ".bare"));
        yield* fileSystem.makeDirectory(worktree);
        yield* fileSystem.writeFileString(path.join(root, ".git"), "gitdir: .bare\n");

        const envs: Array<NodeJS.ProcessEnv | undefined> = [];
        const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, makeFakeGit(worktree, envs)),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            GIT_DIR: "/injected/.git",
            GIT_CONFIG_COUNT: "7",
          }),
        );
        assert.isTrue(yield* isWorktreeContainer(root));
        const expected = {
          GIT_DIR: undefined,
          GIT_CONFIG_COUNT: "8",
          GIT_CONFIG_KEY_7: "safe.bareRepository",
          GIT_CONFIG_VALUE_7: "explicit",
        };
        assert.deepStrictEqual(envs, [expected, expected]);
      }),
    );
  },
);

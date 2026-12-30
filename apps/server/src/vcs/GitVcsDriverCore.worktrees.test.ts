import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { assert, it, describe } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type WorktreeSubmodules } from "@hobotnica/contracts";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { parseGitCheckoutProgressLine } from "./GitVcsDriverCore.parsing.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  layerServerConfig,
  makeLayerTest,
  makeSuccessfulHandle,
  makeFailedHandle,
  makeTmpDir,
  writeTextFile,
  git,
  withGitFileProtocol,
  initRepoWithCommit,
  useGitVcsDriverTestkit,
} from "./GitVcsDriverCore.testkit.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

useGitVcsDriverTestkit();
const layerTest = makeLayerTest();

it.effect("lets a worktree checkout that is still working run past five minutes", () =>
  Effect.gen(function* () {
    const checkoutStarted = yield* Deferred.make<void>();
    const checkoutFinished = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("expected Git command");
        if (!command.args.includes("worktree") || command.args.includes("-h"))
          return makeSuccessfulHandle("");
        yield* Deferred.succeed(checkoutStarted, undefined);
        return ChildProcessSpawner.makeHandle({
          ...makeSuccessfulHandle(""),
          exitCode: Deferred.await(checkoutFinished).pipe(
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
          stderr: Stream.encodeText(
            Stream.concat(
              Stream.make("Updating files:  40% (49052/122629)\n"),
              Stream.fromEffect(
                Deferred.await(checkoutFinished).pipe(
                  Effect.as("Updating files: 100% (122629/122629), done.\n"),
                ),
              ),
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const path = yield* Path.Path;
    const cwd = yield* makeTmpDir();
    const worktreePath = path.join(cwd, "worktree");

    const creation = yield* driver
      .createWorktree({ cwd, refName: "main", newRefName: "t3/slow-checkout", path: worktreePath })
      .pipe(Effect.forkChild);
    yield* Deferred.await(checkoutStarted);
    yield* TestClock.adjust("6 minutes");
    yield* Deferred.succeed(checkoutFinished, undefined);

    const result = yield* Fiber.join(creation);
    assert.equal(result.worktree.path, worktreePath);
    assert.equal(result.worktree.refName, "t3/slow-checkout");
  }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(layerNodePlatform)))),
);

it.effect("cancels a slow submodule checkout without reporting best-effort success", () =>
  Effect.gen(function* () {
    const updateStarted = yield* Deferred.make<void>();
    const updateStopped = yield* Deferred.make<void>();
    const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
    const claimed = yield* Ref.make<string | null>(null);
    const spawner = ChildProcessSpawner.make((command) => {
      if (
        ChildProcess.isStandardCommand(command) &&
        command.args[0] === "submodule" &&
        command.args[1] === "update"
      ) {
        return Effect.acquireRelease(
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              ...makeSuccessfulHandle(""),
              exitCode: Deferred.succeed(updateStarted, undefined).pipe(
                Effect.andThen(Effect.never),
              ),
            }),
          ),
          () => Deferred.succeed(updateStopped, undefined),
        );
      }
      return Effect.succeed(makeSuccessfulHandle(""));
    });
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const cwd = yield* makeTmpDir();
    const path = yield* Path.Path;
    const worktreePath = path.join(cwd, "worktree");
    yield* writeTextFile(worktreePath, ".gitmodules", "");
    const creation = yield* driver
      .createWorktree(
        { cwd, refName: "main", newRefName: "bugfix/cancel-submodules", path: worktreePath },
        {
          progress: {
            onWorktreeClaimed: (value) => Ref.set(claimed, value),
            onSubmodulesFinished: (result) => Ref.update(finished, (items) => [...items, result]),
          },
        },
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(updateStarted);
    yield* TestClock.adjust("6 minutes");
    yield* Fiber.interrupt(creation);
    const exit = yield* Fiber.await(creation);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isTrue(yield* Deferred.isDone(updateStopped));
    assert.equal(yield* Ref.get(claimed), worktreePath);
    assert.isEmpty(yield* Ref.get(finished));
  }).pipe(Effect.provide(layerServerConfig.pipe(Layer.provideMerge(layerNodePlatform)))),
);

it.layer(layerTest)("GitVcsDriver core integration", (it) => {
  describe("worktree operations", () => {
    it.effect.each(["current", "legacy"] as const)(
      "preserves another creator's worktree on its new branch at the same path (%s)",
      (version) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const path = NodePath.join(yield* makeTmpDir("git-worktrees-"), "contested");
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const reachedAdd = yield* Deferred.make<void>();
          let paused = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                command.args.includes("worktree") &&
                command.args.includes("add")
              ) {
                if (command.args.includes("-h")) {
                  return version === "legacy"
                    ? makeFailedHandle("usage: git worktree add [--lock]")
                    : yield* delegate.spawn(command);
                }
                if (!paused) {
                  paused = true;
                  yield* Deferred.succeed(reachedAdd, undefined);
                  return yield* Effect.never;
                }
              }
              return yield* delegate.spawn(command);
            }),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );
          const creator = yield* driver
            .createWorktree({
              cwd,
              path,
              refName: initialBranch,
              newRefName: "contested",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(reachedAdd);
          yield* git(cwd, ["worktree", "add", "--", path, "contested"]);
          yield* writeTextFile(path, "owned-by-B.txt", "keep this work\n");
          yield* Fiber.interrupt(creator);
          assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), path);
          assert.equal(yield* git(path, ["branch", "--show-current"]), "contested");
          assert.equal(
            yield* (yield* FileSystem.FileSystem).readFileString(
              NodePath.join(path, "owned-by-B.txt"),
            ),
            "keep this work\n",
          );
          const created = yield* driver.createWorktree({
            cwd,
            path: `${path}-retry`,
            refName: initialBranch,
            newRefName: "retry",
          });
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), "retry");
          assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        }),
    );

    it.effect.each([
      ["main", "clean"],
      ["linked", "clean"],
      ["main", "committed"],
      ["main", "untracked"],
      ["main", "staged"],
      ["main", "unstaged"],
      ["main", "assume-unchanged"],
      ["main", "checked out elsewhere"],
    ] as const)("cancels a worktree before the claim (%s, %s)", ([checkout, state]) =>
      Effect.gen(function* () {
        const repo = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(repo);
        const start = yield* git(repo, ["rev-parse", "HEAD"]);
        const cwd =
          checkout === "main" ? repo : NodePath.join(yield* makeTmpDir("git-linked-"), "checkout");
        if (checkout === "linked") {
          yield* git(repo, ["config", "worktree.useRelativePaths", "true"]);
          yield* git(repo, ["worktree", "add", "--detach", cwd]);
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cancelled ü");
        const hookPath = path.join(repo, ".git/hooks/post-checkout");
        const connected = Promise.withResolvers<void>();
        const sockets = new Set<NodeNet.Socket>();
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeNet.createServer((socket) => {
              sockets.add(socket);
              connected.resolve();
            }),
          ),
          (server) =>
            Effect.sync(() => {
              for (const socket of sockets) socket.destroy();
              server.close();
            }),
        );
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", resolve);
            }),
        );
        const address = server.address();
        assert.isTrue(address !== null && typeof address !== "string");
        if (address === null || typeof address === "string") return;
        const gate = path.join(cwd, "hook-gate.cjs");
        yield* fs.writeFileString(
          gate,
          `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.on('connect', () => process.stderr.write('Updating files:  50% (1/1000)\\n')); s.resume();`,
        );
        yield* writeTextFile(
          repo,
          ".git/hooks/post-checkout",
          [
            "#!/bin/sh",
            "set -e",
            // Detach without invoking the hook again, so only the expected OID protects the ref.
            state === "committed"
              ? "git commit --allow-empty -m 'hook commit' && git update-ref --no-deref HEAD \"$(git rev-parse HEAD)\""
              : "",
            state === "untracked" || state === "staged"
              ? "printf 'hook output\\n' > hook-output.txt"
              : "",
            state === "staged" ? "git add hook-output.txt" : "",
            state === "assume-unchanged" ? "git update-index --assume-unchanged README.md" : "",
            state === "unstaged" || state === "assume-unchanged"
              ? "printf 'hook output\\n' >> README.md"
              : "",
            `exec "${process.execPath.replaceAll("\\", "/")}" "${gate.replaceAll("\\", "/")}"`,
          ].join("\n"),
        );
        yield* fs.chmod(hookPath, 0o755);
        const hookStarted = yield* Deferred.make<void>();
        let claims = 0;
        const input = {
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "t3/cancel",
        };
        const worktrees = git(cwd, ["worktree", "list", "--porcelain"]);

        const cancelled = yield* driver
          .createWorktree(input, {
            progress: {
              onCheckoutProgress: ({ total }) =>
                total === 1000 ? Deferred.succeed(hookStarted, undefined) : Effect.void,
              onWorktreeClaimed: () => Effect.sync(() => void claims++),
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(hookStarted);
        yield* Effect.promise(() => connected.promise);
        assert.include(yield* worktrees, worktreePath);
        const hookHead = yield* git(worktreePath, ["rev-parse", "HEAD"]);
        if (state === "checked out elsewhere") {
          yield* fs.remove(hookPath);
          yield* git(repo, ["switch", "--ignore-other-worktrees", "t3/cancel"]);
        }
        yield* Fiber.interrupt(cancelled);

        assert.equal(claims, 0);
        assert.notInclude(yield* worktrees, "locked");
        if (state === "committed") {
          assert.notEqual(hookHead, start);
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/t3/cancel"]), hookHead);
          return;
        }
        if (
          state === "untracked" ||
          state === "staged" ||
          state === "unstaged" ||
          state === "assume-unchanged"
        ) {
          assert.include(yield* worktrees, worktreePath);
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/cancel");
          const file =
            state === "untracked" || state === "staged" ? "hook-output.txt" : "README.md";
          assert.include(yield* fs.readFileString(path.join(worktreePath, file)), "hook output\n");
          assert.equal(yield* git(cwd, ["rev-parse", "refs/heads/t3/cancel"]), start);
          return;
        }
        if (state === "checked out elsewhere") {
          assert.equal(yield* git(repo, ["branch", "--show-current"]), "t3/cancel");
          assert.equal(yield* git(repo, ["rev-parse", "refs/heads/t3/cancel"]), start);
          return;
        }
        assert.notInclude(yield* worktrees, worktreePath);
        assert.equal(yield* git(cwd, ["branch", "--list", "t3/cancel"]), "");
        assert.isFalse(yield* fs.exists(worktreePath));

        // A retry gets the same path and branch, and a claimed worktree outlives a later cancel.
        yield* fs.remove(hookPath);
        const claimed = yield* Deferred.make<void>();
        const retry = yield* driver
          .createWorktree(input, {
            progress: { onWorktreeClaimed: () => Deferred.succeed(claimed, undefined) },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(claimed);
        yield* Fiber.interrupt(retry);
        assert.include(yield* worktrees, worktreePath);
        assert.notInclude(yield* worktrees, "locked");
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/cancel");
      }),
    );

    it.effect("uses parallel checkout without skipping filters or hooks", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* git(cwd, ["config", "filter.test.smudge", "sed s/original/filtered/g"]);
        yield* writeTextFile(cwd, ".gitattributes", "asset.txt filter=test\n");
        yield* writeTextFile(cwd, "asset.txt", "original\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "filtered asset"]);
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          "#!/bin/sh\ngit config checkout.workers > checkout-workers\nexit 0\n",
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "parallel");

        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/parallel",
          baseRefName: initialBranch,
        });

        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "checkout-workers")), "0\n");
        assert.equal(yield* fs.readFileString(path.join(worktreePath, "asset.txt")), "filtered\n");
        assert.equal(
          yield* git(worktreePath, ["rev-parse", "HEAD"]),
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.equal(
          yield* git(cwd, ["config", "branch.feature/parallel.t3-merge-base"]),
          initialBranch,
        );
        for (const [configured, expected] of [
          ["1", "1"],
          ["", "0"],
        ] as const) {
          yield* git(cwd, ["config", "checkout.workers", configured]);
          const configuredPath = path.join(yield* makeTmpDir("git-worktrees-"), "configured");
          yield* driver.createWorktree({
            cwd,
            path: configuredPath,
            refName: initialBranch,
            newRefName: `feature/configured-${expected}`,
          });
          assert.equal(
            yield* fs.readFileString(path.join(configuredPath, "checkout-workers")),
            `${expected}\n`,
          );
        }
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ngit worktree unlock "$PWD" 2>/dev/null || :\ngit worktree lock --reason user-kept "$PWD"\n',
        );
        const lockedPath = path.join(yield* makeTmpDir("git-worktrees-"), "hook-locked");
        yield* driver.createWorktree({
          cwd,
          path: lockedPath,
          refName: initialBranch,
          newRefName: "feature/hook-locked",
        });
        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked user-kept");
      }),
    );

    // regression: #27749 hooks inherited the driver's forced LC_ALL=C
    it.effect("runs post-checkout hooks under the server's own locale", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const serverLocale = (yield* HostProcess.Environment).LC_ALL ?? "unset";
        const seenLocale = path.join(yield* makeTmpDir("git-hook-locale-"), "lc-all");
        yield* writeTextFile(
          cwd,
          "hooks/post-checkout",
          `#!/bin/sh\necho "\${LC_ALL-unset}" > '${seenLocale}'\n[ "\${LC_ALL-unset}" = '${serverLocale}' ]\n`,
        );
        yield* fs.chmod(path.join(cwd, "hooks/post-checkout"), 0o755);
        yield* git(cwd, ["config", "core.hooksPath", path.join(cwd, "hooks")]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locale");

        const result = yield* driver
          .createWorktree({ cwd, path: worktreePath, refName: initialBranch, newRefName: "locale" })
          .pipe(Effect.result);

        assert.equal(
          (yield* fs.readFileString(seenLocale)).trim(),
          serverLocale,
          "post-checkout hook should see the server's LC_ALL",
        );
        assert.isTrue(Result.isSuccess(result), "worktree creation failed in the hook");
      }),
    );
    // regression: #25367 a checkout that writes over 1 MB to stderr failed on the output cap
    it.effect.each([false, true])(
      "creates the worktree when git worktree add writes over 1 MB (progress: %s)",
      (withProgress) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* writeTextFile(
            cwd,
            ".git/hooks/post-checkout",
            "#!/bin/sh\nhead -c 1100000 /dev/zero | tr '\\0' x >&2\nexit 0\n",
          );
          yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "noisy");

          const result = yield* driver
            .createWorktree(
              { cwd, path: worktreePath, refName: initialBranch, newRefName: "t3/noisy" },
              withProgress ? { progress: { onCheckoutProgress: () => Effect.void } } : undefined,
            )
            .pipe(Effect.result);

          assert.isTrue(
            Result.isSuccess(result),
            Result.isFailure(result) ? result.failure.message : "",
          );
          assert.equal(
            yield* git(worktreePath, ["rev-parse", "HEAD"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );
    it.effect("refreshes a new worktree's index once its checkout second is over", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        for (let file = 0; file < 50; file++) {
          yield* writeTextFile(cwd, `src/file-${file}.txt`, `contents ${file}\n`);
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "more files"]);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "fresh");
        // A refresh still inside the checkout's second finishes in the background.
        const worktreesDir = path.join(cwd, ".git", "worktrees");
        yield* fs.makeDirectory(worktreesDir, { recursive: true });
        const indexChanges = yield* Queue.unbounded<void>();
        yield* fs.watch(worktreesDir, { recursive: true }).pipe(
          Stream.runForEach(() => Queue.offer(indexChanges, undefined)),
          Effect.forkScoped,
        );

        // The refresh waits on the clock that stamps the files.
        yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/fresh",
          }),
        );

        // Git re-reads every entry stamped in the index's own second or later.
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        const racyEntries = Effect.gen(function* () {
          const indexMtime = Option.getOrThrow((yield* fs.stat(indexPath)).mtime);
          const indexSecond = Math.floor(indexMtime.getTime() / 1000);
          const entrySeconds = Array.from(
            (yield* git(worktreePath, ["ls-files", "--debug"])).matchAll(/^ {2}mtime: (\d+):/gm),
            ([, seconds]) => Number(seconds),
          );
          assert.equal(entrySeconds.length, 51);
          return entrySeconds.filter((seconds) => seconds >= indexSecond);
        });
        while ((yield* racyEntries).length > 0 || (yield* fs.exists(`${indexPath}.t3-refresh`))) {
          yield* Queue.take(indexChanges);
        }
        assert.isFalse(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect("returns the worktree when its index refresh fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // Something else takes the new worktree's index lock as soon as its checkout ends.
        yield* writeTextFile(
          cwd,
          ".git/hooks/post-checkout",
          '#!/bin/sh\ntouch "$(git rev-parse --git-path index).lock"\n',
        );
        yield* fs.chmod(path.join(cwd, ".git/hooks/post-checkout"), 0o755);
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "locked");

        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/locked",
        });

        assert.equal(created.worktree.path, worktreePath);
        const indexPath = path.resolve(
          worktreePath,
          yield* git(worktreePath, ["rev-parse", "--git-path", "index"]),
        );
        assert.isTrue(yield* fs.exists(`${indexPath}.lock`));
      }),
    );
    it.effect.each(["commit", "short-commit", "tag", "revision"] as const)(
      "creates a worktree from a %s without recording it as a PR base",
      (kind) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["tag", "v1"]);
          const baseRef =
            kind === "commit"
              ? commit
              : kind === "short-commit"
                ? commit.slice(0, 12)
                : kind === "tag"
                  ? "v1"
                  : "HEAD~0";
          const path = yield* Path.Path;
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "revision");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: baseRef,
            newRefName: "feature/revision",
            baseRefName: baseRef,
          });

          assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), commit);
          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/revision.t3-merge-base"),
            null,
          );
        }),
    );

    it.effect("explains a new branch that collides with an existing branch namespace", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["branch", "werkstatt"]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const error = yield* driver
          .createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "conflict"),
            refName: initialBranch,
            newRefName: "werkstatt/baseline",
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "GitCommandError");
        assert.equal(error.operation, "GitVcsDriver.createWorktree.createBranch");
        assert.equal(error.reason, "ref_name_conflict");
      }),
    );

    // regression: #28354 a failed worktree add left its new branch behind and blocked retries
    it.effect("removes the new branch when the worktree cannot be added", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const occupiedPath = yield* makeTmpDir("git-worktrees-");
        yield* writeTextFile(occupiedPath, "existing.txt", "occupied\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const failed = yield* driver
          .createWorktree({
            cwd,
            path: occupiedPath,
            refName: initialBranch,
            newRefName: "t3/collide",
          })
          .pipe(Effect.result);

        assert.isTrue(Result.isFailure(failed));
        assert.equal(yield* git(cwd, ["branch", "--list", "t3/collide"]), "");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "retry");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "t3/collide",
        });
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "t3/collide");
      }),
    );

    const unfinished = "fatal: failed to read .git/worktrees/unfinished/commondir: Success\n";
    it.effect.each([
      {
        scenario: "a sibling finishes",
        stderr: `Preparing worktree (checking out 'feature')\n${unfinished}`,
        attempts: 2,
        succeeds: true,
      },
      { scenario: "a sibling stays incomplete", stderr: unfinished, attempts: 2, succeeds: false },
      {
        scenario: "a hook also wrote to stderr",
        stderr: `hook output\n${unfinished}`,
        attempts: 1,
        succeeds: false,
      },
      {
        scenario: "a hook wrote to stdout",
        stderr: unfinished,
        stdout: "HEAD is now at 1234567\n",
        attempts: 1,
        succeeds: false,
      },
      {
        scenario: "a different file failed",
        stderr: unfinished.replace("commondir", "gitdir"),
        attempts: 1,
        succeeds: false,
      },
    ])("limits worktree add retries when $scenario", ({ stderr, stdout, attempts, succeeds }) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = NodePath.join(yield* makeTmpDir("git-worktrees-"), "next");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const firstAdd = yield* Deferred.make<void>();
        const adds: string[][] = [];
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !ChildProcess.isStandardCommand(command) ||
              !command.args.includes("worktree") ||
              !command.args.includes("add") ||
              command.args.includes("-h")
            )
              return yield* delegate.spawn(command);
            adds.push(command.args.map(String));
            if (succeeds && adds.length === 2) return yield* delegate.spawn(command);
            yield* Deferred.succeed(firstAdd, undefined);
            return ChildProcessSpawner.makeHandle({
              ...makeFailedHandle(stderr),
              stdout: Stream.encodeText(Stream.make(stdout ?? "")),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const creation = yield* driver
          .createWorktree({
            cwd,
            path,
            refName: initialBranch,
            newRefName: "feature",
          })
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(firstAdd);
        yield* TestClock.adjust("49 millis");
        assert.lengthOf(adds, 1);
        yield* TestClock.adjust("1 millis");
        const result = yield* Fiber.join(creation);
        assert.lengthOf(adds, attempts);
        if (attempts === 2) assert.deepEqual(adds[1], adds[0]);
        assert.equal(Result.isSuccess(result), succeeds);
        if (succeeds) {
          assert.equal(yield* git(path, ["branch", "--show-current"]), "feature");
          assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "locked");
        }
      }),
    );

    it.effect("creates parallel worktrees in one repository without racing on its config", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", initialBranch]);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");

        // Git has no lock timeout for .git/config, which every worktree shares: a writer that
        // overlaps another fails, and a branch can then be left without its worktree.
        let configWriters = 0;
        let peakConfigWriters = 0;
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const countingSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
            const writesConfig =
              (args.includes("worktree") && args.includes("add") && args.includes("-b")) ||
              (args[0] === "branch" &&
                (args[1] === "-m" || args[1]?.startsWith("--set-upstream-to"))) ||
              (args[0] === "config" && !args[1]?.startsWith("-"));
            if (!writesConfig) return yield* delegate.spawn(command);
            configWriters += 1;
            peakConfigWriters = Math.max(peakConfigWriters, configWriters);
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.ensuring(Effect.sync(() => (configWriters -= 1))),
              ),
            });
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
          Effect.provide(layerServerConfig),
        );
        const branches = Array.from({ length: 8 }, (_, index) => `feature/parallel-${index}`);

        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.createWorktree({
              cwd,
              path: path.join(worktrees, branch.replace("/", "-")),
              refName: `origin/${initialBranch}`,
              newRefName: branch,
              baseRefName: `origin/${initialBranch}`,
            }),
          { concurrency: "unbounded" },
        );
        // Launches rename their temporary branch from inside the new worktree.
        yield* Effect.forEach(
          branches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: `${branch}-renamed`,
              exactName: true,
            }),
          { concurrency: "unbounded" },
        );

        assert.equal(peakConfigWriters, 1);
        for (const branch of branches) {
          const renamed = `${branch}-renamed`;
          assert.equal(yield* git(cwd, ["config", `branch.${renamed}.remote`]), "origin");
          assert.equal(
            yield* git(cwd, ["config", `branch.${renamed}.t3-merge-base-ref`]),
            `refs/remotes/origin/${initialBranch}`,
          );
        }
      }),
    );

    it.effect("gives parallel renames to one generated name distinct branches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const path = yield* Path.Path;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        // A multi-model send launches one worktree per model with the same message, so their
        // generated names often match and the renames can land together.
        const temporaryBranches = ["t3/aaaa1111", "t3/bbbb2222", "t3/cccc3333"];
        yield* Effect.forEach(temporaryBranches, (branch) =>
          driver.createWorktree({
            cwd,
            path: path.join(worktrees, branch.replace("/", "-")),
            refName: initialBranch,
            newRefName: branch,
          }),
        );

        const renamed = yield* Effect.forEach(
          temporaryBranches,
          (branch) =>
            driver.renameBranch({
              cwd: path.join(worktrees, branch.replace("/", "-")),
              oldBranch: branch,
              newBranch: "feat/add-search",
            }),
          { concurrency: "unbounded" },
        );

        assert.deepStrictEqual(renamed.map((result) => result.branch).toSorted(), [
          "feat/add-search",
          "feat/add-search-1",
          "feat/add-search-2",
        ]);
      }),
    );

    it.effect.each(["release/v2", "refs/heads/release/v2", "deadbeef"])(
      "records the branch name when creating a worktree from %s",
      (baseRef) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const baseBranch = baseRef.replace(/^refs\/heads\//, "");
          yield* git(cwd, ["branch", baseBranch]);
          const path = yield* Path.Path;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: path.join(yield* makeTmpDir("git-worktrees-"), "branch"),
            refName: baseRef,
            newRefName: "feature/branch",
            baseRefName: baseRef,
          });

          assert.equal(
            yield* driver.readConfigValue(cwd, "branch.feature/branch.t3-merge-base"),
            baseBranch,
          );
        }),
    );

    it.effect.each([
      "release/v2",
      "origin/release/v2",
      "refs/remotes/origin/release/v2",
      "origin/release/v2\u3000",
    ])("records a remote-only PR base when creating a worktree from %s", (baseRef) =>
      Effect.gen(function* () {
        const branch = baseRef.replace(/^(refs\/remotes\/)?origin\//, "");
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        const remote = yield* makeTmpDir("git-remote-");
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, ["remote", "add", "origin", remote]);
        yield* git(cwd, ["push", "origin", `HEAD:refs/heads/${branch}`]);
        const commit = yield* git(cwd, ["rev-parse", `origin/${branch}`]);
        const path = yield* Path.Path;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "remote");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: commit,
          newRefName: "feature/remote",
          baseRefName: baseRef,
        });

        assert.equal(
          yield* driver.readConfigValue(cwd, "branch.feature/remote.t3-merge-base"),
          branch,
        );
        const status = yield* driver.statusDetailsLocal(worktreePath, {
          includeBranchChanges: true,
        });
        const comparisonBase = status.branchChanges?.baseRef;
        assert.equal(yield* git(worktreePath, ["rev-parse", `${comparisonBase}^{commit}`]), commit);
      }),
    );

    it("parses checkout progress lines from git's stderr", () => {
      assert.deepStrictEqual(parseGitCheckoutProgressLine("Updating files:  78% (2104/2700)"), {
        percent: 78,
        completed: 2104,
        total: 2700,
      });
      assert.deepStrictEqual(
        parseGitCheckoutProgressLine("Updating files: 100% (2700/2700), done."),
        { percent: 100, completed: 2700, total: 2700 },
      );
      assert.strictEqual(parseGitCheckoutProgressLine("Preparing worktree (new branch 'x')"), null);
    });

    // NTFS rejects a newline in a file name, so there is nothing to preserve there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "preserves newline characters in worktree paths when listing refs",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const worktreesRoot = yield* makeTmpDir("git-vcs-driver-worktrees-");
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(worktreesRoot, "linked\nworktree");
          const driver = yield* GitVcsDriver.GitVcsDriver;

          yield* git(cwd, ["worktree", "add", "-b", "feature/newline-path", worktreePath]);

          const refs = yield* driver.listRefs({ cwd, refresh: true });
          const listedPath = refs.refs.find(
            (ref) => ref.name === "feature/newline-path",
          )?.worktreePath;

          if (typeof listedPath !== "string") {
            return assert.fail("expected the linked branch to include its worktree path");
          }
          assert.equal(
            NodeFS.realpathSync.native(listedPath),
            NodeFS.realpathSync.native(worktreePath),
          );
        }),
    );

    it.effect.each([
      ["recursive", false],
      ["recursive", true],
      ["top-level", false],
      ["top-level", true],
    ] as const)("finishes a slow submodule checkout (%s, progress: %s)", ([submodules, progress]) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        yield* writeTextFile(submoduleRepo, ".gitattributes", "* text eol=lf\n");
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
        yield* git(submoduleRepo, ["add", "."]);
        yield* git(submoduleRepo, ["commit", "-m", "shared"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        // A file URL transfers a pack like a network remote; a plain path hardlinks silently.
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const recordedHead = yield* git(submoduleRepo, ["rev-parse", "HEAD"]);
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# newer remote default\n");
        yield* git(submoduleRepo, ["commit", "-am", "advance remote default"]);

        const updateStarted = yield* Deferred.make<void>();
        const releaseUpdate = yield* Deferred.make<void>();
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              ChildProcess.isStandardCommand(command) &&
              command.args[0] === "submodule" &&
              command.args[1] === "update"
            ) {
              yield* Deferred.succeed(updateStarted, undefined);
              yield* Deferred.await(releaseUpdate);
            }
            return yield* delegate.spawn(command);
          }),
        );
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(layerServerConfig),
        );
        const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
        const lines = yield* Ref.make<ReadonlyArray<string>>([]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "submodule-worktree",
        );
        const creation = yield* driver
          .createWorktree(
            {
              cwd,
              path: worktreePath,
              refName: initialBranch,
              newRefName: "feature/submodules",
            },
            {
              submodules,
              progress: {
                onSubmodulesFinished: (result) =>
                  Ref.update(finished, (items) => [...items, result]),
                ...(progress
                  ? {
                      onSubmoduleLine: (line: string) =>
                        Ref.update(lines, (items) => [...items, line]),
                    }
                  : {}),
              },
            },
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(updateStarted);
        yield* TestClock.adjust("6 minutes");
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(creation);

        assert.deepEqual(yield* Ref.get(finished), [{ ok: true, detail: null }]);
        assert.equal(
          yield* fileSystem.exists(pathService.join(worktreePath, "shared", "SHARED.md")),
          true,
        );
        assert.equal(
          yield* git(pathService.join(worktreePath, "shared"), ["rev-parse", "HEAD"]),
          recordedHead,
        );
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
        assert.equal(
          yield* git(pathService.join(worktreePath, "shared"), ["status", "--porcelain"]),
          "",
        );
        if (progress) {
          assert.isTrue(
            (yield* Ref.get(lines)).some((line) => line.startsWith("Receiving objects")),
          );
        }
      }).pipe(withGitFileProtocol),
    );

    it.effect("sparse worktrees read .gitmodules and t3.json from HEAD", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);
        yield* writeTextFile(submoduleRepo, "SHARED.md", "# shared\n");
        yield* git(submoduleRepo, ["add", "."]);
        yield* git(submoduleRepo, ["commit", "-m", "shared"]);
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* writeTextFile(cwd, "sparse-patterns.txt", "/shared/\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");

        const createSparse = Effect.fn(function* (projectFile: string, branch: string) {
          yield* writeTextFile(cwd, "t3.json", projectFile);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", branch]);
          const sparsePath = pathService.join(worktrees, branch);
          // A relative path also covers the git commands that run inside the new worktree.
          yield* driver.createWorktree({
            cwd,
            path: pathService.relative(cwd, sparsePath),
            refName: initialBranch,
            newRefName: branch,
          });
          assert.isFalse(yield* fileSystem.exists(pathService.join(sparsePath, ".gitmodules")));
          assert.isFalse(yield* fileSystem.exists(pathService.join(sparsePath, "t3.json")));
          return yield* fileSystem.exists(pathService.join(sparsePath, "shared", "SHARED.md"));
        });

        assert.isTrue(
          yield* createSparse(`{ "worktreeSparsePatternsPath": "sparse-patterns.txt" }`, "sparse"),
        );
        assert.isFalse(
          yield* createSparse(
            `{ "worktreeSparsePatternsPath": "sparse-patterns.txt", "worktreeSubmodules": "none" }`,
            "sparse-none",
          ),
        );
      }).pipe(withGitFileProtocol),
    );

    it.effect("still creates the worktree when submodule checkout fails", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const submoduleRepo = yield* makeTmpDir("git-submodule-");
        yield* initRepoWithCommit(submoduleRepo);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(submoduleRepo).href, "shared"]);
        yield* fileSystem.writeFileString(
          pathService.join(cwd, ".gitmodules"),
          (yield* fileSystem.readFileString(pathService.join(cwd, ".gitmodules"))) +
            '[submodule "missing"]\n\tpath = missing\n\turl = /nonexistent/repo.git\n',
        );
        yield* git(cwd, ["add", "."]);
        const gitlink = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},missing`]);
        yield* git(cwd, ["commit", "-m", "add unreachable submodule"]);

        const worktreePath = pathService.join(
          yield* makeTmpDir("git-worktrees-"),
          "broken-submodule-worktree",
        );
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const finished = yield* Ref.make<ReadonlyArray<{ ok: boolean; detail: string | null }>>([]);
        const created = yield* driver.createWorktree(
          {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/broken-submodules",
          },
          {
            progress: {
              onSubmodulesFinished: (result) => Ref.update(finished, (items) => [...items, result]),
            },
          },
        );

        assert.equal(created.worktree.path, worktreePath);
        assert.equal(yield* fileSystem.exists(worktreePath), true);
        const results = yield* Ref.get(finished);
        assert.lengthOf(results, 1);
        assert.isFalse(results[0]!.ok);
        assert.include(results[0]!.detail, "GitVcsDriver.createWorktree.updateSubmodules");
        // A submodule that did clone must not be left as a bare gitdir that reads as modified.
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
      }).pipe(withGitFileProtocol),
    );

    it.effect("creates worktrees under the configured worktrees directory", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.equal(
          pathService.dirname(created.worktree.path),
          pathService.join(worktreesDirectory, pathService.basename(cwd)),
        );
        assert.match(
          pathService.basename(created.worktree.path),
          /^feature-custom-dir-[0-9a-f]{16}$/,
        );
        assert.equal(yield* fileSystem.exists(created.worktree.path), true);

        yield* git(cwd, ["worktree", "remove", "--force", created.worktree.path]);
        yield* git(cwd, ["branch", "-D", "feature/custom-dir"]);
        yield* fileSystem.makeDirectory(created.worktree.path);
        const leftover = pathService.join(created.worktree.path, "notes.txt");
        yield* fileSystem.writeFileString(leftover, "my notes");
        const recreated = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory },
        );
        assert.notEqual(recreated.worktree.path, created.worktree.path);
        assert.equal(
          yield* git(recreated.worktree.path, ["branch", "--show-current"]),
          "feature/custom-dir",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(created.worktree.path), ["notes.txt"]);

        const error = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/relative-dir" },
            { worktreesDirectory: "relative/worktrees" },
          )
          .pipe(Effect.flip);
        assert.match(error.detail, /must be an absolute folder on this machine/);
        assert.include(
          error.detail,
          "worktreesDirectory in userdata/settings.json (Settings → General → System)",
        );
        assert.notInclude(error.detail, "Settings → Worktrees");

        const rootError = yield* driver
          .createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: "feature/root-dir" },
            { worktreesDirectory: "/" },
          )
          .pipe(Effect.flip);
        assert.match(rootError.detail, /not a drive root/);
        assert.include(
          rootError.detail,
          "worktreesDirectory in userdata/settings.json (Settings → General → System)",
        );
        assert.notInclude(rootError.detail, "Settings → Worktrees");
      }),
    );

    it.effect(
      "keeps generated paths distinct across branch spellings and equal repository basenames",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTmpDir();
          const worktreesDirectory = yield* makeTmpDir();
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const paths = new Set<string>();
          for (const owner of ["one", "two"]) {
            const cwd = path.join(root, owner, "repository");
            yield* fs.makeDirectory(cwd, { recursive: true });
            const { initialBranch } = yield* initRepoWithCommit(cwd);
            for (const branch of ["feat/a", "feat-a"]) {
              const created = yield* driver.createWorktree(
                { cwd, path: null, refName: initialBranch, newRefName: branch },
                { worktreesDirectory },
              );
              paths.add(created.worktree.path);
              assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
            }
          }
          assert.equal(paths.size, 4);
        }),
    );

    it.effect("keeps generated worktree folders short without changing long branch names", () =>
      Effect.gen(function* () {
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const worktreesDirectory = yield* makeTmpDir("custom-worktrees-");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const folders = new Set<string>();
        const branches = [
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"c".repeat(90)}`,
          `feature/${"a".repeat(90)}/${"b".repeat(90)}/${"d".repeat(90)}`,
          `feature/${"a".repeat(40)}/5fac`,
          `feature/${"a".repeat(40)}/18828`,
          `${"a".repeat(22)}😀/${"b".repeat(30)}`,
          "😀".repeat(60),
          "界".repeat(80),
          "z".repeat(40),
          "z".repeat(41),
        ];
        for (const branch of branches) {
          const created = yield* driver.createWorktree(
            { cwd, path: null, refName: initialBranch, newRefName: branch },
            { worktreesDirectory },
          );
          const folder = pathService.basename(created.worktree.path);
          assert.isAtMost(Buffer.byteLength(folder), 40);
          assert.equal(yield* git(created.worktree.path, ["branch", "--show-current"]), branch);
          assert.include(
            yield* git(cwd, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]),
            `worktree ${created.worktree.path}`,
          );
          folders.add(folder);
        }
        assert.equal(folders.size, branches.length);
      }),
    );

    it.effect("resolves the submodule mode from the option, then the project file", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;

        const nestedRepo = yield* makeTmpDir("git-nested-");
        yield* initRepoWithCommit(nestedRepo);
        yield* writeTextFile(nestedRepo, "NESTED.md", "# nested\n");
        yield* git(nestedRepo, ["add", "."]);
        yield* git(nestedRepo, ["commit", "-m", "nested"]);
        const innerRepo = yield* makeTmpDir("git-inner-");
        yield* initRepoWithCommit(innerRepo);
        yield* writeTextFile(innerRepo, "INNER.md", "# inner\n");
        yield* git(innerRepo, ["submodule", "add", nestedRepo, "nested"]);
        yield* git(innerRepo, ["add", "."]);
        yield* git(innerRepo, ["commit", "-m", "inner"]);

        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["submodule", "add", innerRepo, "inner"]);
        yield* git(cwd, ["commit", "-m", "add submodule"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreesDir = yield* makeTmpDir("git-worktrees-");

        const createWithMode = Effect.fn(function* (
          fileMode: WorktreeSubmodules,
          branch: string,
          submodules: WorktreeSubmodules | null = null,
          fileName = "t3.json",
        ) {
          yield* writeTextFile(cwd, fileName, `{ "worktreeSubmodules": "${fileMode}" }`);
          yield* git(cwd, ["add", fileName]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", `submodules: ${fileMode}`]);
          const worktreePath = pathService.join(worktreesDir, branch);
          const disabled = yield* Ref.make<string | false>(false);
          yield* driver.createWorktree(
            { cwd, path: worktreePath, refName: initialBranch, newRefName: branch },
            {
              submodules,
              progress: { onSubmodulesDisabled: ({ source }) => Ref.set(disabled, source) },
            },
          );
          return {
            disabled: yield* Ref.get(disabled),
            inner: yield* fileSystem.exists(pathService.join(worktreePath, "inner", "INNER.md")),
            nested: yield* fileSystem.exists(
              pathService.join(worktreePath, "inner", "nested", "NESTED.md"),
            ),
          };
        });

        assert.deepEqual(yield* createWithMode("recursive", "recursive"), {
          disabled: false,
          inner: true,
          nested: true,
        });
        assert.deepEqual(yield* createWithMode("top-level", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("recursive", "setting-none", "none"), {
          disabled: "settings",
          inner: false,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "setting-wins", "top-level"), {
          disabled: false,
          inner: true,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "none"), {
          disabled: "t3.json",
          inner: false,
          nested: false,
        });
        assert.deepEqual(yield* createWithMode("none", "primary", null, "hobotnica.json"), {
          disabled: "hobotnica.json",
          inner: false,
          nested: false,
        });
      }).pipe(withGitFileProtocol),
    );

    it.effect("checks out only the t3.json sparse patterns in a new worktree", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const repo = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(repo);
        yield* writeTextFile(repo, "src/app.ts", "export {};\n");
        yield* writeTextFile(repo, "assets/large.bin", "large\n");
        yield* writeTextFile(repo, "sparse-patterns.txt", "/*\n!/assets/\n");
        yield* writeTextFile(
          repo,
          "t3.json",
          `{ "worktreeSparsePatternsPath": "./sparse-patterns.txt" }`,
        );
        yield* git(repo, ["add", "."]);
        yield* git(repo, ["commit", "-m", "sparse patterns"]);
        yield* git(repo, ["checkout", "-q", "-b", "previous"]);
        yield* git(repo, ["checkout", "-q", initialBranch]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        // A project opened at a subdirectory still reads both files from the repository root.
        const cwd = pathService.join(repo, "src");

        const assertSparse = Effect.fn(function* (worktreePath: string, branch: string) {
          assert.isTrue(yield* fileSystem.exists(pathService.join(worktreePath, "src", "app.ts")));
          assert.isFalse(
            yield* fileSystem.exists(pathService.join(worktreePath, "assets", "large.bin")),
          );
          assert.equal(yield* git(worktreePath, ["sparse-checkout", "list"]), "/*\n!/assets/");
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), branch);
        });

        const sparse = pathService.join(worktrees, "sparse");
        yield* driver.createWorktree({
          cwd,
          path: pathService.relative(cwd, sparse),
          refName: initialBranch,
          newRefName: "feature/sparse",
        });
        yield* assertSparse(sparse, "feature/sparse");

        const fromPrevious = pathService.join(worktrees, "from-previous");
        yield* driver.createWorktree({
          cwd,
          path: fromPrevious,
          refName: "-",
          newRefName: "feature/from-previous",
        });
        yield* assertSparse(fromPrevious, "feature/from-previous");
        assert.notInclude(yield* git(repo, ["worktree", "list", "--porcelain"]), "locked");

        // Only the sparse checkout runs the hook, so its failure removes the locked registration.
        yield* writeTextFile(repo, ".git/hooks/post-checkout", "#!/bin/sh\nexit 1\n");
        yield* fileSystem.chmod(pathService.join(repo, ".git/hooks/post-checkout"), 0o755);
        const failed = pathService.join(worktrees, "failed");
        yield* Effect.flip(
          driver.createWorktree({
            cwd,
            path: failed,
            refName: initialBranch,
            newRefName: "feature/failed",
          }),
        );
        assert.isFalse(yield* fileSystem.exists(failed));
        assert.notInclude(yield* git(repo, ["worktree", "list", "--porcelain"]), "feature/failed");
        assert.equal(yield* git(repo, ["branch", "--list", "feature/failed"]), "");

        const existing = pathService.join(worktrees, "existing-failed");
        const previousCommit = yield* git(repo, ["rev-parse", "refs/heads/previous"]);
        yield* Effect.flip(driver.createWorktree({ cwd, path: existing, refName: "previous" }));
        assert.isFalse(yield* fileSystem.exists(existing));
        assert.notInclude(yield* git(repo, ["worktree", "list", "--porcelain"]), existing);
        assert.equal(yield* git(repo, ["rev-parse", "refs/heads/previous"]), previousCommit);
      }),
    );

    it.effect("fails without a worktree when the t3.json sparse pattern path is not a file", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, "patterns/keep.txt", "/*\n");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktrees = yield* makeTmpDir("git-worktrees-");
        for (const patternsPath of ["missing.txt", "patterns"]) {
          yield* writeTextFile(
            cwd,
            "t3.json",
            JSON.stringify({ worktreeSparsePatternsPath: patternsPath }),
          );
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "missing sparse patterns"]);
          const worktreePath = pathService.join(worktrees, patternsPath);

          const error = yield* Effect.flip(
            driver.createWorktree({
              cwd,
              path: worktreePath,
              refName: initialBranch,
              newRefName: `feature/${patternsPath}`,
            }),
          );

          assert.include(error.detail, patternsPath);
          assert.isFalse(yield* fileSystem.exists(worktreePath));
          assert.notInclude(yield* git(cwd, ["worktree", "list"]), worktreePath);
          assert.equal(yield* git(cwd, ["branch", "--list", `feature/${patternsPath}`]), "");
        }
      }),
    );

    it.effect("still creates the worktree when the base-ref config stays locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "locked-config");
        yield* writeTextFile(cwd, ".git/config.lock", "");
        // One real Git attempt classifies the lock; the fallback runs without burning retries.
        const driver = yield* makeGitVcsDriverCore({ configLockRetryTimes: 0 }).pipe(
          Effect.provide(layerServerConfig),
        );
        const created = yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/locked-config",
          baseRefName: initialBranch,
        });

        assert.deepEqual(created.worktree, {
          path: worktreePath,
          refName: "feature/locked-config",
        });
        assert.equal(
          yield* git(worktreePath, ["branch", "--show-current"]),
          "feature/locked-config",
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "README.md")),
          "# test\n",
        );
        assert.equal(
          yield* driver.readConfigValue(worktreePath, "branch.feature/locked-config.t3-merge-base"),
          null,
        );
        assert.equal(yield* fileSystem.exists(pathService.join(cwd, ".git/config.lock")), true);
      }),
    );

    it.effect("reports a rename as done when Git moved the ref but kept the config locked", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        yield* initRepoWithCommit(cwd);
        yield* git(cwd, ["checkout", "-b", "t3/abcd1234"]);
        yield* writeTextFile(cwd, ".git/config.lock", "");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const renamed = yield* TestClock.withLive(
          driver.renameBranch({ cwd, oldBranch: "t3/abcd1234", newBranch: "t3/fix-login" }),
        );

        assert.equal(renamed.branch, "t3/fix-login");
        assert.equal(yield* git(cwd, ["branch", "--show-current"]), "t3/fix-login");
      }),
    );

    it.effect.each([false, true])(
      "cleans up links left by successful worktree removal, preserving ordinary files: %s",
      (keepFile) =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fileSystem = yield* FileSystem.FileSystem;
          const pathService = yield* Path.Path;
          const outside = yield* makeTmpDir("git-worktree-link-target-");
          yield* writeTextFile(outside, "keep.txt", "external target\n");
          const worktreePath = pathService.join(cwd, "leftover");
          const nested = pathService.join(worktreePath, "node_modules");
          yield* fileSystem.makeDirectory(nested, { recursive: true });
          yield* fileSystem.makeDirectory(pathService.join(worktreePath, "empty"));
          NodeFS.symlinkSync(outside, pathService.join(worktreePath, "linked"), "junction");
          NodeFS.symlinkSync(outside, pathService.join(nested, "pkg"), "junction");
          if (keepFile) {
            yield* writeTextFile(worktreePath, "notes/draft.txt", "new work\n");
          }

          // Git removes symlinks on Unix; simulate its successful Windows removal
          // leaving junctions behind so the cleanup is exercised on every platform.
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args.join(" ").includes("worktree remove")
              ? Effect.succeed(makeSuccessfulHandle(""))
              : delegate.spawn(command),
          );
          const driver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provide(layerServerConfig),
          );

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.equal(
            yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
            "external target\n",
          );
          if (keepFile) {
            assert.deepEqual(yield* fileSystem.readDirectory(worktreePath), ["notes"]);
            assert.equal(
              yield* fileSystem.readFileString(pathService.join(worktreePath, "notes/draft.txt")),
              "new work\n",
            );
          } else {
            assert.equal(yield* fileSystem.exists(worktreePath), false);
          }
        }),
    );

    it.effect("keeps a worktree whose untracked files status is configured to hide", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "hidden");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/hidden",
        });
        yield* git(cwd, ["config", "status.showUntrackedFiles", "no"]);
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");
        assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        const fileSystem = yield* FileSystem.FileSystem;
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(worktreePath, "notes.txt")),
          "draft\n",
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "removes a worktree whose .git file git-annex replaced with a symlink, keeping the symlink when refused",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const { initialBranch } = yield* initRepoWithCommit(cwd);
          const pathService = yield* Path.Path;
          const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "annexed");
          const driver = yield* GitVcsDriver.GitVcsDriver;
          yield* driver.createWorktree({
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/annexed",
          });
          const gitFile = pathService.join(worktreePath, ".git");
          const adminDir = (yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"])).trim();
          NodeFS.rmSync(gitFile);
          NodeFS.symlinkSync(adminDir, gitFile);
          yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

          const refused = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

          assert.isTrue(Result.isFailure(refused));
          assert.isTrue(NodeFS.lstatSync(gitFile).isSymbolicLink());
          assert.equal(NodeFS.realpathSync(gitFile), NodeFS.realpathSync(adminDir));
          NodeFS.rmSync(pathService.join(worktreePath, "notes.txt"));

          yield* driver.removeWorktree({ cwd, path: worktreePath });

          assert.isFalse(NodeFS.existsSync(worktreePath));
          assert.isFalse(NodeFS.existsSync(adminDir));
        }),
    );

    it.effect("leaves a folder alone that only shares the worktree's short name", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "short");
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/short",
        });
        // Unrelated to the worktree, but resolving "short" against cwd lands here.
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        const unrelated = pathService.join(cwd, "short");
        NodeFS.mkdirSync(unrelated);
        NodeFS.symlinkSync(outside, pathService.join(unrelated, "linked"), "junction");

        yield* Effect.result(driver.removeWorktree({ cwd, path: "short" }));

        assert.isTrue(NodeFS.lstatSync(pathService.join(unrelated, "linked")).isSymbolicLink());
        assert.equal(yield* fileSystem.exists(worktreePath), true);
      }),
    );

    it.effect.each([
      ["native", ""],
      ["Windows with trailing NBSP in metadata paths", "\u00a0"],
    ] as const)("force-removes a worktree without deleting junction targets: %s", ([, suffix]) =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const commonDir = pathService.join(cwd, suffix ? "metadata" + suffix : ".git");
        if (suffix) yield* git(cwd, ["init", "--separate-git-dir", commonDir]);
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        yield* writeTextFile(outside, "keep.txt", "keep\n");
        const worktreeName = "linked" + suffix;
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), worktreeName);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/linked",
        });
        // Junctions on Windows, the way pnpm links packages; symlinks elsewhere.
        NodeFS.mkdirSync(pathService.join(worktreePath, "node_modules"));
        NodeFS.symlinkSync(
          outside,
          pathService.join(worktreePath, "node_modules", "dep"),
          "junction",
        );
        NodeFS.symlinkSync(outside, pathService.join(worktreePath, "shared"), "junction");

        const platform = yield* HostProcess.Platform;
        yield* driver
          .removeWorktree({ cwd, path: worktreePath, force: true })
          .pipe(Effect.provideService(HostProcess.Platform, suffix ? "win32" : platform));

        assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), []);
        assert.isFalse(
          yield* fileSystem.exists(pathService.join(commonDir, "worktrees", worktreeName)),
        );
        assert.equal(
          yield* fileSystem.readFileString(pathService.join(outside, "keep.txt")),
          "keep\n",
        );
      }),
    );

    it.effect("keeps the junctions of a worktree that git refuses to remove", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        yield* writeTextFile(cwd, ".gitignore", "node_modules\n");
        yield* git(cwd, ["add", ".gitignore"]);
        yield* git(cwd, ["commit", "-m", "ignore node_modules"]);
        const pathService = yield* Path.Path;
        const outside = yield* makeTmpDir("git-worktree-link-target-");
        const worktreePath = pathService.join(yield* makeTmpDir("git-worktrees-"), "linked");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        yield* driver.createWorktree({
          cwd,
          path: worktreePath,
          refName: initialBranch,
          newRefName: "feature/linked",
        });
        const link = pathService.join(worktreePath, "node_modules");
        NodeFS.symlinkSync(outside, link, "junction");
        yield* writeTextFile(worktreePath, "notes.txt", "draft\n");

        const result = yield* Effect.result(driver.removeWorktree({ cwd, path: worktreePath }));

        assert.isTrue(Result.isFailure(result));
        assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
        assert.deepEqual(NodeFS.readdirSync(pathService.dirname(worktreePath)), ["linked"]);
      }),
    );

    it.effect("removes only the requested registration for an already-gone worktree", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const { initialBranch } = yield* initRepoWithCommit(cwd);
        const pathService = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const worktreesRoot = yield* makeTmpDir("git-worktrees-");
        const stalePath = pathService.join(worktreesRoot, "stale");
        const driver = yield* GitVcsDriver.GitVcsDriver;

        yield* driver.createWorktree({
          cwd,
          path: stalePath,
          refName: initialBranch,
          newRefName: "feature/stale",
        });
        yield* fileSystem.remove(stalePath, { recursive: true });

        yield* driver.removeWorktree({
          cwd,
          path: pathService.join(worktreesRoot, "never-registered"),
        });

        assert.include(yield* git(cwd, ["worktree", "list", "--porcelain"]), stalePath);
        yield* driver.removeWorktree({ cwd, path: stalePath });
        assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), stalePath);
      }),
    );
  });
});

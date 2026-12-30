import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { referenceRepos } from "./lib/reference-repos.ts";
import {
  planReferenceRepoSync,
  replacePathAtomically,
  resolveReferenceRepoRef,
} from "./sync-reference-repos.ts";

const effectRepo = referenceRepos[0]!;

it.layer(NodeServices.layer)("sync-reference-repos", (it) => {
  it.effect("resolves reference tags from the root catalog", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: "sync-reference-repos-version-",
      });
      yield* fs.writeFileString(
        path.join(rootDir, "pnpm-workspace.yaml"),
        "catalog:\n  effect: 4.0.0-beta.73\n",
      );

      assert.equal(referenceRepos.length, 1);
      assert.equal(
        yield* resolveReferenceRepoRef(effectRepo, rootDir, false),
        "effect@4.0.0-beta.73",
      );
    }),
  );

  it.effect("plans a shallow, tagless clone of the resolved ref", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped({
        prefix: "sync-reference-repos-plan-",
      });
      yield* fs.writeFileString(
        path.join(rootDir, "pnpm-workspace.yaml"),
        "catalog:\n  effect: 4.0.0-beta.73\n",
      );

      const plan = yield* planReferenceRepoSync(effectRepo, rootDir, false);
      assert.equal(plan.ref, "effect@4.0.0-beta.73");
      assert.deepStrictEqual(plan.cloneArgs, [
        "clone",
        "--quiet",
        "--depth=1",
        "--no-tags",
        "--single-branch",
        "--branch=effect@4.0.0-beta.73",
        "https://github.com/Effect-TS/effect.git",
      ]);
    }),
  );

  it.effect(
    "restores existing symlink or checkout directory when atomic replacement rename fails",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* realFs.makeTempDirectoryScoped({
          prefix: "sync-reference-repos-atomic-",
        });

        const failTargetRename = (failSource: string, failTarget: string) =>
          Layer.succeed(FileSystem.FileSystem, {
            ...realFs,
            rename: (oldPath, newPath) =>
              oldPath === failSource && newPath === failTarget
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Busy",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: newPath,
                      description: "injected rename failure",
                    }),
                  )
                : realFs.rename(oldPath, newPath),
          });

        // 1. Symlink replacement rollback (--unlink branch).
        const sharedRepos = path.join(rootDir, "shared-repos");
        const reposLink = path.join(rootDir, ".repos");
        const stagedRepos = path.join(rootDir, "staged-repos");
        yield* realFs.makeDirectory(sharedRepos, { recursive: true });
        yield* realFs.makeDirectory(stagedRepos, { recursive: true });
        yield* realFs.symlink(sharedRepos, reposLink);

        const symlinkErr = yield* replacePathAtomically(stagedRepos, reposLink).pipe(
          Effect.provide(failTargetRename(stagedRepos, reposLink)),
          Effect.flip,
        );
        assert.equal(symlinkErr._tag, "PlatformError");
        assert.equal((yield* realFs.lstat(reposLink)).type, "SymbolicLink");
        assert.equal(yield* realFs.readLink(reposLink), sharedRepos);

        // 2. Private checkout directory replacement rollback.
        const existingDir = path.join(rootDir, "existing-effect");
        const newCheckout = path.join(rootDir, "new-effect");
        yield* realFs.makeDirectory(existingDir, { recursive: true });
        yield* realFs.makeDirectory(newCheckout, { recursive: true });
        yield* realFs.writeFileString(path.join(existingDir, "SENTINEL"), "original\n");
        yield* realFs.writeFileString(path.join(newCheckout, "SENTINEL"), "replacement\n");

        const dirErr = yield* replacePathAtomically(newCheckout, existingDir).pipe(
          Effect.provide(failTargetRename(newCheckout, existingDir)),
          Effect.flip,
        );
        assert.equal(dirErr._tag, "PlatformError");
        assert.equal(
          yield* realFs.readFileString(path.join(existingDir, "SENTINEL")),
          "original\n",
        );
        assert.equal(
          (yield* realFs.readDirectory(rootDir)).filter((entry) => entry.includes("-backup-"))
            .length,
          0,
        );
      }),
  );
});

describe("sync-reference-repos CLI", () => {
  const script = NodePath.join(import.meta.dirname, "sync-reference-repos.ts");

  function fixture(root: string) {
    const upstream = NodePath.join(root, "upstream");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: NodePath.join(root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${upstream}.insteadOf`,
      GIT_CONFIG_VALUE_0: effectRepo.repository,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    NodeFS.writeFileSync(env.GIT_CONFIG_GLOBAL, "");
    const git = (cwd: string, ...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    const checkout = (name: string) => {
      const dir = NodePath.join(root, name);
      NodeFS.mkdirSync(dir);
      git(dir, "init", "--quiet");
      NodeFS.writeFileSync(NodePath.join(dir, ".gitignore"), "/.repos\n");
      NodeFS.writeFileSync(
        NodePath.join(dir, "pnpm-workspace.yaml"),
        "catalog:\n  effect: 4.0.0-beta.73\n",
      );
      git(dir, "add", ".");
      git(dir, "commit", "--quiet", "--message", "init");
      return dir;
    };
    NodeFS.mkdirSync(upstream);
    git(upstream, "init", "--quiet");
    NodeFS.writeFileSync(NodePath.join(upstream, "LLMS.md"), "upstream\n");
    git(upstream, "add", ".");
    git(upstream, "commit", "--quiet", "--message", "upstream");
    git(upstream, "tag", "effect@4.0.0-beta.73");
    return {
      checkout,
      git,
      sync: (cwd: string, ...args: Array<string>) =>
        NodeChildProcess.spawnSync(process.execPath, [script, "--root", cwd, ...args], {
          cwd,
          env,
          encoding: "utf8",
        }),
      syncFromMissingUpstream: (cwd: string, ...args: Array<string>) =>
        NodeChildProcess.spawnSync(process.execPath, [script, "--root", cwd, ...args], {
          cwd,
          env: { ...env, GIT_CONFIG_KEY_0: `url.file://${root}/missing.insteadOf` },
          encoding: "utf8",
        }),
    };
  }

  it("syncs into the ignored .repos directory without staging or committing", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "sync-repos-cli-"));
    const { checkout, git, sync } = fixture(temp.path);
    const repo = checkout("repo");
    const head = git(repo, "rev-parse", "HEAD");

    const result = sync(repo);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(repo, ".repos/effect/LLMS.md"), "utf8"),
      "upstream\n",
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(repo, ".repos/effect/.git")));
    assert.deepEqual(NodeFS.readdirSync(NodePath.join(repo, ".repos")), ["effect"]);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);
    assert.equal(git(repo, "status", "--porcelain", "--ignored=no"), "");
  });

  it("refuses to write through a .repos symlink into another checkout", () => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "sync-repos-cli-"));
    const { checkout, sync, syncFromMissingUpstream } = fixture(temp.path);
    const parent = checkout("parent");
    const worktree = checkout("worktree");
    const sentinel = NodePath.join(parent, ".repos/effect/SENTINEL");
    NodeFS.mkdirSync(NodePath.dirname(sentinel), { recursive: true });
    NodeFS.writeFileSync(sentinel, "parent\n");
    NodeFS.symlinkSync(NodePath.join(parent, ".repos"), NodePath.join(worktree, ".repos"));
    const parentRepos = () => ({
      entries: NodeFS.readdirSync(NodePath.join(parent, ".repos")),
      effect: NodeFS.readdirSync(NodePath.join(parent, ".repos/effect")),
      sentinel: NodeFS.readFileSync(sentinel, "utf8"),
    });
    const before = parentRepos();

    const worktreeEntries = () => NodeFS.readdirSync(worktree).toSorted();
    const entriesBefore = worktreeEntries();

    for (const args of [[], ["--dry-run"]]) {
      const refused = sync(worktree, ...args);

      const output = refused.stdout + refused.stderr;
      assert.equal(refused.status, 1, output);
      assert.include(output, "ReferenceRepoSharedCheckoutError");
      assert.include(output, ".repos is a symlink to");
      assert.include(output, "pass --unlink to replace the symlink");
      assert.notInclude(output, "Syncing effect");
      assert.isTrue(NodeFS.lstatSync(NodePath.join(worktree, ".repos")).isSymbolicLink());
      assert.deepEqual(parentRepos(), before);
    }

    const dryUnlink = sync(worktree, "--unlink", "--dry-run");
    assert.equal(dryUnlink.status, 0, dryUnlink.stderr);
    assert.include(dryUnlink.stdout, "Would replace the");
    assert.isTrue(NodeFS.lstatSync(NodePath.join(worktree, ".repos")).isSymbolicLink());

    const failed = syncFromMissingUpstream(worktree, "--unlink");
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.include(failed.stdout + failed.stderr, "ReferenceRepoGitError");
    assert.isTrue(NodeFS.lstatSync(NodePath.join(worktree, ".repos")).isSymbolicLink());
    assert.deepEqual(worktreeEntries(), entriesBefore);
    assert.deepEqual(parentRepos(), before);

    const unlinked = sync(worktree, "--unlink");

    assert.equal(unlinked.status, 0, unlinked.stderr);
    assert.isFalse(NodeFS.lstatSync(NodePath.join(worktree, ".repos")).isSymbolicLink());
    assert.deepEqual(NodeFS.readdirSync(NodePath.join(worktree, ".repos/effect")), ["LLMS.md"]);
    assert.deepEqual(parentRepos(), before);
  });
});

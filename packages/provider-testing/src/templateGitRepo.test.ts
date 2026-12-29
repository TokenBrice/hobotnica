import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import setupTemplateGitRepoRoot, {
  GIT_TEMPLATE_ROOT_ENV,
  GIT_TEMPLATE_ROOT_PROVIDE_KEY,
} from "./globalSetupTemplateGitRepo.ts";
import { copyTemplateGitRepo } from "./templateGitRepo.ts";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(ChildProcess.make("git", args, { cwd }));
  });

const spec = {
  branch: "fixture",
  userName: "Fixture Author",
  userEmail: "fixture@example.test",
  commitMessage: "initial fixture",
  files: {
    "README.md": "# fixture\n",
    "src/a.txt": "a\n",
  },
} as const;

/** Points templates at an empty directory of this test's own and returns it with a copy target. */
const makeEmptyTemplateRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "template-git-repo-root-" });
  const templateRoot = path.join(root, "templates");
  yield* fs.makeDirectory(templateRoot);
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
  vi.stubEnv(GIT_TEMPLATE_ROOT_ENV, templateRoot);
  return { root, templateRoot };
});

it.layer(NodeServices.layer)("templateGitRepo", (it) => {
  it.effect("reuses a template another worker left on disk and keys it by content", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, templateRoot } = yield* makeEmptyTemplateRoot;
      yield* copyTemplateGitRepo(path.join(root, "first"), spec);
      const [template, ...others] = yield* fs.readDirectory(templateRoot);
      assert.deepStrictEqual(others, []);
      assert.match(template!, /^[0-9a-f]{64}$/);

      // Moving the root drops any path this worker remembers, so only a lookup on disk can hit.
      const movedRoot = path.join(root, "moved");
      yield* fs.writeFileString(path.join(templateRoot, template!, "marker.txt"), "reused\n");
      yield* fs.rename(templateRoot, movedRoot);
      vi.stubEnv(GIT_TEMPLATE_ROOT_ENV, movedRoot);
      yield* copyTemplateGitRepo(path.join(root, "second"), spec);
      assert.isTrue(yield* fs.exists(path.join(root, "second/marker.txt")));

      yield* copyTemplateGitRepo(path.join(root, "third"), { ...spec, branch: "other" });
      assert.isFalse(yield* fs.exists(path.join(root, "third/marker.txt")));
      assert.lengthOf(yield* fs.readDirectory(movedRoot), 2);
    }),
  );

  it.effect("uses the published template when another worker wins the race", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, templateRoot } = yield* makeEmptyTemplateRoot;
      yield* copyTemplateGitRepo(path.join(root, "rival"), spec);
      const [template] = yield* fs.readDirectory(templateRoot);
      const published = path.join(templateRoot, template!);
      const held = path.join(root, "held");
      yield* fs.rename(published, held);
      let reads = 0;
      const racing = {
        ...spec,
        // The first read makes the key, the second one builds: publish the rival in between.
        get files() {
          reads += 1;
          if (reads === 2) NodeFS.renameSync(held, published);
          return spec.files;
        },
      };
      yield* copyTemplateGitRepo(path.join(root, "loser"), racing);

      assert.strictEqual(reads, 2);
      assert.deepStrictEqual(yield* fs.readDirectory(templateRoot), [template]);
      const heads = yield* Effect.forEach(["rival", "loser"], (name) =>
        git(path.join(root, name), ["rev-parse", "HEAD"]),
      );
      assert.strictEqual(heads[0], heads[1]);
      assert.strictEqual(yield* git(path.join(root, "loser"), ["status", "--porcelain"]), "");
    }),
  );

  it.effect("leaves no partial template behind when a build fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, templateRoot } = yield* makeEmptyTemplateRoot;
      const error = yield* copyTemplateGitRepo(path.join(root, "repo"), {
        ...spec,
        branch: "not a branch",
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "TemplateGitRepoError");
      assert.deepStrictEqual(yield* fs.readDirectory(templateRoot), []);
    }),
  );

  it.effect("copies an independent repository without alternates and disables maintenance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "template-git-repo-copy-" });
      const first = path.join(root, "first");
      const second = path.join(root, "second");
      const third = path.join(root, "third");
      // cleanupFixture copies into an existing empty directory; other callers let the copy create it.
      yield* fs.makeDirectory(first);
      yield* copyTemplateGitRepo(first, spec);
      yield* copyTemplateGitRepo(second, spec);

      for (const repo of [first, second]) {
        assert.strictEqual(yield* git(repo, ["symbolic-ref", "--short", "HEAD"]), "fixture\n");
        assert.strictEqual(
          yield* git(repo, ["log", "--format=%s%x00%an%x00%ae", "-1"]),
          "initial fixture\u0000Fixture Author\u0000fixture@example.test\n",
        );
        assert.strictEqual(
          (yield* git(repo, ["ls-files"])).trim().split("\n").join(","),
          "README.md,src/a.txt",
        );
        assert.strictEqual(
          (yield* git(repo, ["config", "--get", "maintenance.auto"])).trim(),
          "false",
        );
        assert.strictEqual((yield* git(repo, ["config", "--get", "gc.auto"])).trim(), "0");
        assert.isFalse(yield* fs.exists(path.join(repo, ".git/objects/info/alternates")));
      }

      // Writes, commits, and gc in one copy stay out of other copies and later copies.
      yield* fs.writeFileString(path.join(first, "src/a.txt"), "changed\n");
      yield* git(first, ["commit", "-am", "second"]);
      yield* git(first, ["gc", "--prune=now"]);
      yield* copyTemplateGitRepo(third, spec);
      assert.strictEqual(Number((yield* git(first, ["rev-list", "--count", "HEAD"])).trim()), 2);
      for (const repo of [second, third]) {
        assert.strictEqual(yield* git(repo, ["log", "--format=%s", "-1"]), "initial fixture\n");
        assert.strictEqual(yield* git(repo, ["show", "HEAD:src/a.txt"]), "a\n");
        assert.strictEqual(Number((yield* git(repo, ["rev-list", "--count", "HEAD"])).trim()), 1);
        assert.isFalse(yield* fs.exists(path.join(repo, ".git/objects/info/alternates")));
      }

      // Removing one copy's object store leaves every other copy readable.
      yield* fs.remove(path.join(first, ".git/objects"), { recursive: true });
      assert.strictEqual(Number((yield* git(second, ["rev-list", "--count", "HEAD"])).trim()), 1);
      assert.strictEqual(Number((yield* git(third, ["rev-list", "--count", "HEAD"])).trim()), 1);
    }),
  );

  it.effect("copies before adding worktrees so worktree metadata stays per repository", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "template-git-repo-worktree-" });
      const repo = path.join(root, "repo");
      const worktree = path.join(root, "worktree");
      const sibling = path.join(root, "sibling");
      yield* copyTemplateGitRepo(repo, spec);
      yield* git(repo, ["worktree", "add", "-b", "feature", worktree]);
      assert.strictEqual(yield* git(worktree, ["symbolic-ref", "--short", "HEAD"]), "feature\n");
      assert.strictEqual(yield* git(worktree, ["show", "HEAD:README.md"]), "# fixture\n");
      assert.strictEqual(
        (yield* git(repo, ["worktree", "list", "--porcelain"]))
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length,
        2,
      );

      yield* copyTemplateGitRepo(sibling, spec);
      assert.strictEqual(
        (yield* git(sibling, ["worktree", "list", "--porcelain"]))
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length,
        1,
      );
      assert.isFalse(yield* fs.exists(path.join(sibling, ".git/worktrees")));
      assert.strictEqual(yield* git(sibling, ["branch", "--list", "feature"]), "");
      assert.strictEqual(yield* git(sibling, ["show", "HEAD:README.md"]), "# fixture\n");
    }),
  );

  it("globalSetup creates a per-run template root and removes it on teardown", () => {
    const prevEnv = process.env[GIT_TEMPLATE_ROOT_ENV];
    delete process.env[GIT_TEMPLATE_ROOT_ENV];
    const provided = new Map<string, unknown>();
    try {
      const teardown = setupTemplateGitRepoRoot({
        provide: (key: string, value: unknown) => {
          provided.set(key, value);
        },
      } as Parameters<typeof setupTemplateGitRepoRoot>[0]);
      const root = provided.get(GIT_TEMPLATE_ROOT_PROVIDE_KEY);
      assert.isString(root);
      assert.isTrue(NodeFS.existsSync(root as string));
      assert.strictEqual(process.env[GIT_TEMPLATE_ROOT_ENV], root);
      teardown();
      assert.isFalse(NodeFS.existsSync(root as string));
      assert.isUndefined(process.env[GIT_TEMPLATE_ROOT_ENV]);
    } finally {
      if (prevEnv === undefined) {
        delete process.env[GIT_TEMPLATE_ROOT_ENV];
      } else {
        process.env[GIT_TEMPLATE_ROOT_ENV] = prevEnv;
      }
    }
  });
});

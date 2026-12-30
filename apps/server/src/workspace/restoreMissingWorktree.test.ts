import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { mockGit } from "../testUtils/mockGit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";
import * as TaskFolders from "./TaskFolders.ts";
import {
  layerThreadWorktreeRestore,
  makeRestoreMissingWorktree,
  ThreadWorktreeRestore,
} from "./restoreMissingWorktree.ts";

it.effect.each(["new file", "replacement directory", "replacement leftover"])(
  "preserves a %s arriving after restore inspected leftovers",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped();
      const worktreesDir = path.join(tmp, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "branch");
      const leftover = path.join(worktreePath, "node_modules");
      yield* fs.makeDirectory(leftover, { recursive: true });
      const arriving = path.join(scenario === "new file" ? worktreePath : leftover, "my-notes");
      const restore = yield* makeRestoreMissingWorktree.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(tmp, tmp),
            ServerSettings.layerTest(),
            Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
            mockGit({
              pruneWorktrees: () => Effect.die("must refuse before pruning"),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.gen(function* () {
                  if (scenario !== "new file") {
                    yield* fs.rename(
                      scenario === "replacement directory" ? worktreePath : leftover,
                      path.join(worktreesDir, "old"),
                    );
                    yield* fs.makeDirectory(leftover, { recursive: true });
                  }
                  yield* fs.writeFileString(arriving, "keep");
                  return yield* Effect.succeedSome({ workspaceRoot: worktreesDir } as never);
                }).pipe(Effect.orDie),
            }),
          ),
        ),
      );
      const result = yield* restore({
        id: ThreadId.make("thread"),
        projectId: ProjectId.make("project"),
        worktreePath,
        branch: "branch",
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.equal(yield* fs.readFileString(arriving), "keep");
    }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect.each(["primary", "child", "present"] as const)(
  "hands setup to turn start only for a recreated primary checkout (%s)",
  (missing) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped();
      const worktreePath = path.join(tmp, "checkout");
      const projectId = ProjectId.make("project");
      const projectRoot = path.join(tmp, "project");
      const child = {
        repositoryPath: path.join(projectRoot, "child"),
        worktreePath: path.join(worktreePath, "child"),
        name: "child",
      };
      const taskFolder = {
        projectId,
        projectRoot,
        anchor: projectRoot,
        root: worktreePath,
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [child],
      };
      const project = {
        id: projectId,
        title: "Project",
        workspaceRoot: projectRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
        deletedAt: null,
      };
      const restore = yield* makeRestoreMissingWorktree.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(tmp, tmp),
            ServerSettings.layerTest(),
            Layer.mock(TaskFolders.TaskFolders)({
              find: () => Effect.succeed(taskFolder),
              restore: ({ recreate }) =>
                missing === "present"
                  ? Effect.void
                  : recreate(
                      missing === "primary" ? { worktreePath, repositoryPath: projectRoot } : child,
                    ),
            }),
            mockGit({
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["branch"]),
              createWorktree: () => Effect.succeed({} as never),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedSome(project),
            }),
          ),
        ),
      );
      const result = yield* restore({
        id: ThreadId.make("thread"),
        projectId,
        worktreePath,
        branch: "branch",
      });
      assert.deepEqual(result, missing === "primary" ? { project, worktreePath } : undefined);
    }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("removes only the missing worktree registration and preserves sibling worktrees", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-restore-targeted-" });
    const repoDir = path.join(tmp, "repo");
    const worktreesDir = path.join(tmp, "worktrees");
    const wtTarget = path.join(worktreesDir, "repo", "target");
    const wtLocked = path.join(worktreesDir, "repo", "locked");
    const wtUnfinished = path.join(worktreesDir, "repo", "unfinished");
    yield* fs.makeDirectory(repoDir, { recursive: true });
    yield* fs.makeDirectory(path.join(worktreesDir, "repo"), { recursive: true });

    const gitLayer = GitVcsDriver.layer.pipe(
      Layer.provide(ServerConfig.layerTest(tmp, tmp)),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("unused"),
        }),
      ),
      Layer.provide(layerNodePlatform),
    );
    yield* Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const run = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "test", cwd: repoDir, args });
      yield* run(["init", "-q"]);
      yield* run([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "init",
        "-q",
      ]);
      yield* run(["worktree", "add", "-q", "-b", "branch-target", wtTarget]);
      yield* run(["worktree", "add", "-q", "-b", "branch-locked", wtLocked]);
      yield* run(["worktree", "add", "-q", "-b", "branch-unfinished", wtUnfinished]);
      yield* run(["worktree", "lock", wtLocked]);
      // Remove the target and unfinished directories without pruning.
      yield* fs.remove(wtTarget, { recursive: true });
      yield* fs.remove(wtUnfinished, { recursive: true });

      const restore = yield* makeRestoreMissingWorktree.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(tmp, tmp),
            ServerSettings.layerTest(),
            Layer.mock(GitManager.GitManager)({
              createWorktree: (input) => git.createWorktree(input),
            }),
            Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () => Effect.succeedSome({ workspaceRoot: repoDir } as never),
            }),
          ),
        ),
      );

      yield* restore({
        id: ThreadId.make("thread-target"),
        projectId: ProjectId.make("project-target"),
        worktreePath: wtTarget,
        branch: "branch-target",
      });

      assert.isTrue(yield* fs.exists(path.join(wtTarget, ".git")));
      const adminEntries = yield* fs.readDirectory(path.join(repoDir, ".git", "worktrees"));
      assert.include(adminEntries, "locked");
      assert.include(adminEntries, "unfinished");
    }).pipe(Effect.provide(gitLayer));
  }).pipe(Effect.provide(layerNodePlatform)),
);

it.effect("bounds ThreadWorktreeRestore recreated map to 128 LRU entries", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-restore-lru-" });
    const worktreesDir = path.join(tmp, "worktrees");
    const repoDir = path.join(tmp, "repo");
    const projectId = ProjectId.make("project-lru");
    const project = {
      id: projectId,
      title: "Project",
      workspaceRoot: repoDir,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-06-20T00:00:00.000Z",
      updatedAt: "2026-06-20T00:00:00.000Z",
      deletedAt: null,
    };

    const testLayer = layerThreadWorktreeRestore.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(tmp, tmp),
          ServerSettings.layerTest(),
          Layer.mock(TaskFolders.TaskFolders)({ find: () => Effect.succeed(null) }),
          mockGit({
            listLocalBranchNames: () => Effect.succeed(["branch"]),
            createWorktree: () => Effect.succeed({} as never),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome(project),
          }),
        ).pipe(Layer.provideMerge(layerNodePlatform)),
      ),
    );

    yield* Effect.gen(function* () {
      const service = yield* ThreadWorktreeRestore;
      for (let i = 0; i < 130; i += 1) {
        yield* service.restore({
          id: ThreadId.make(`thread-${i}`),
          projectId,
          worktreePath: path.join(worktreesDir, "repo", `wt-${i}`),
          branch: "branch",
        });
      }
      // Oldest 2 entries were evicted; newest 128 remain available.
      assert.isUndefined(yield* service.takeRecreated(ThreadId.make("thread-0")));
      assert.isUndefined(yield* service.takeRecreated(ThreadId.make("thread-1")));
      assert.isDefined(yield* service.takeRecreated(ThreadId.make("thread-2")));
      assert.isDefined(yield* service.takeRecreated(ThreadId.make("thread-129")));
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.provide(layerNodePlatform)),
);

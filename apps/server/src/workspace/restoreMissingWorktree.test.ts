import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { makeRestoreMissingWorktree } from "./restoreMissingWorktree.ts";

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
            Layer.mock(GitWorkflow.GitWorkflowService)({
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
            Layer.mock(GitWorkflow.GitWorkflowService)({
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

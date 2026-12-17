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

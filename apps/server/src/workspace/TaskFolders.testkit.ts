import {
  type OrchestrationV2ThreadShell,
  ProjectId,
  type TaskFolderError,
  ThreadId,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as GitManager from "../git/GitManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "./TaskFolders.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";

export const taskFoldersTestProjectId = ProjectId.make("project:task-folders");

const parentId = ThreadId.make("thread:task-folders-parent");

/** What the mocked stores answer with; a test fills it in once its folders exist. */
export interface TaskFoldersTestState {
  workspaceRoot: string;
  thread:
    | (Pick<OrchestrationV2ThreadShell, "worktreePath" | "branch"> &
        Partial<Pick<OrchestrationV2ThreadShell, "worktreeCleanupState" | "activeRunId">>)
    | null;
  /** Every other thread with a checkout. */
  others?: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** Set to give the thread a parent on this branch. */
  parentBranch?: string;
  /** Runs after each listing of a repository's branches, in the fiber that asked. */
  onBranchListing?: Effect.Effect<void>;
  /** Runs in place of forgetting a task folder's record. */
  onForget?: Effect.Effect<void, TaskFolderError>;
}

/**
 * The real service and record over real Git, for tests that create and remove worktrees.
 */
export const layerTaskFoldersWithGit = (
  state: TaskFoldersTestState,
  options?: {
    readonly persistence?: ReturnType<typeof SqlitePersistence.layerFromPath>;
    readonly liveProjections?: boolean;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly platform?: (typeof HostProcess.Platform)["Service"];
    readonly fileSystem?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem;
  },
) => {
  // The manager only adds settings lookups on top of the driver, so the driver stands in.
  const layerGit = Layer.unwrap(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      return Layer.merge(
        Layer.succeed(GitVcsDriver.GitVcsDriver, {
          ...git,
          listLocalBranchNames: (cwd) =>
            git
              .listLocalBranchNames(cwd)
              .pipe(Effect.tap(() => Effect.suspend(() => state.onBranchListing ?? Effect.void))),
        }),
        Layer.mock(GitManager.GitManager)({ createWorktree: git.createWorktree }),
      );
    }),
  );
  const project = () => ({
    projectId: taskFoldersTestProjectId,
    title: "Shop",
    hasCustomTitle: false,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-21T00:00:00.000Z",
    updatedAt: "2026-06-21T00:00:00.000Z",
    deletedAt: null,
    workspaceRoot: state.workspaceRoot,
    trackedFolders: [],
  });
  return TaskFolders.layer.pipe(
    Layer.provide(
      options?.platform === undefined
        ? Layer.empty
        : Layer.succeed(HostProcess.Platform, options.platform),
    ),
    Layer.provideMerge(
      options?.liveProjections === true
        ? ProjectionStore.layer
        : Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadWorktreePaths: () =>
              Effect.sync(() =>
                (state.others ?? []).flatMap(({ id, worktreePath }) =>
                  worktreePath === null ? [] : [{ threadId: id, worktreePath }],
                ),
              ),
            getShellSnapshot: (input) =>
              Effect.sync(
                () =>
                  ({
                    threads: (state.others ?? []).filter(
                      ({ worktreePath }) =>
                        input?.worktreePath === undefined || worktreePath === input.worktreePath,
                    ),
                    archivedThreads: [],
                    projects: [],
                  }) as never,
              ),
            getThreadShell: (id) =>
              Effect.sync(() => {
                const parentThreadId = state.parentBranch === undefined ? null : parentId;
                const thread =
                  id === parentThreadId
                    ? { worktreePath: null, branch: state.parentBranch }
                    : state.thread;
                return thread === null
                  ? null
                  : ({
                      projectId: taskFoldersTestProjectId,
                      lineage: { parentThreadId: id === parentThreadId ? null : parentThreadId },
                      ...thread,
                    } as OrchestrationV2ThreadShell);
              }),
          }),
    ),
    Layer.provide(
      Layer.effect(
        FileSystem.FileSystem,
        Effect.map(
          FileSystem.FileSystem,
          options?.fileSystem ??
            ((fs) =>
              FileSystem.FileSystem.of({
                ...fs,
                readDirectory: (target, options) =>
                  target === "/proc" ? Effect.succeed([]) : fs.readDirectory(target, options),
              })),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.effect(
        TaskFolderStore.TaskFolderStore,
        Effect.map(TaskFolderStore.TaskFolderStore, (store) =>
          TaskFolderStore.TaskFolderStore.of({
            ...store,
            remove: (root) => Effect.suspend(() => state.onForget ?? store.remove(root)),
          }),
        ),
      ).pipe(Layer.provide(TaskFolderStore.layer)),
    ),
    Layer.provide(layerGit),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedSome(project()),
          listShells: () => Effect.succeed([{ ...project(), id: taskFoldersTestProjectId }]),
          findActiveByWorkspaceRoot: (workspaceRoot) =>
            Effect.succeed(
              workspaceRoot === state.workspaceRoot ? Option.some(project()) : Option.none(),
            ),
        }),
        ServerSettings.layerTest(options?.settings),
      ),
    ),
    Layer.provideMerge((options?.persistence ?? SqliteTestkit.layerMemory).pipe(Layer.orDie)),
  );
};

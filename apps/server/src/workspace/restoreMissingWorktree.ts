import {
  ThreadId,
  TaskFolderError,
  type OrchestrationV2LinkOrigin,
  type Project,
  type ProjectId,
  type TaskFolder,
  type WorktreeCleanupState,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import {
  canonicalWorkspacePath,
  taskFolderWorkspaceRoots,
  withWorkspaceLease,
  withFreshCleanupReservation,
  type WorkspaceBusyError,
} from "./workspaceLease.ts";
import * as TaskFolders from "./TaskFolders.ts";

export class WorktreeRecreateError extends Schema.TaggedError<WorktreeRecreateError>()(
  "WorktreeRecreateError",
  {
    worktreePath: Schema.String,
    branch: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const base = `Could not recreate the worktree for branch '${this.branch}' at ${this.worktreePath}.`;
    // Task folder refusals are written for the user; Git diagnostics stay out of the message.
    return Predicate.isTagged(this.cause, "TaskFolderError") &&
      Predicate.hasProperty(this.cause, "detail") &&
      typeof this.cause.detail === "string"
      ? `${base} ${this.cause.detail}`
      : base;
  }
}

class WorktreeRecreateNoBaseError extends Schema.TaggedError<WorktreeRecreateNoBaseError>()(
  "WorktreeRecreateNoBaseError",
  { worktreePath: Schema.String, branch: Schema.String },
) {
  override get message(): string {
    return `Could not recreate branch '${this.branch}' at ${this.worktreePath}: the project workspace has no commit to start it from.`;
  }
}

// `git worktree remove` skips pnpm junctions on Windows, leaving these behind without a checkout.
const LEFTOVER_WORKTREE_ENTRIES = new Set(["node_modules", ".next"]);
const MAX_RECREATED_ENTRIES = 128;

export interface RecreatedWorktree {
  readonly project: Project;
  readonly worktreePath: string;
}

interface WorktreeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly worktreeCleanupState?: WorktreeCleanupState;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

export const makeRestoreMissingWorktree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitManager = yield* GitManager.GitManager;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const serverConfig = yield* ServerConfig.ServerConfig;

  // Storage cleanup prunes idle No project folders, which have no branch to restore from.
  // An empty folder, only directly inside the No project's own root, lets the thread run again.
  const recreateScratchFolder = Effect.fn("restoreMissingWorktree.recreateScratchFolder")(
    function* (thread: WorktreeThread, folder: string) {
      if (path.resolve(folder) !== folder || (yield* fileSystem.exists(folder))) return;
      const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
      if (project === undefined || path.dirname(folder) !== path.resolve(project.workspaceRoot))
        return;
      const root = scratchFolderRoot(serverConfig.baseDir, path);
      const realRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      if (path.dirname(folder) !== root && path.dirname(folder) !== realRoot) return;
      yield* Effect.logWarning("recreating missing scratch folder", {
        threadId: thread.id,
        folder,
      });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
    },
    // Turn start reports a folder that is still missing.
    Effect.orElseSucceed(() => undefined),
  );

  // Only folders holding nothing but leftovers are cleared, never user files.
  const directoryIdentity = Effect.fnUntraced(function* (target: string) {
    const { type, dev, ino } = yield* fileSystem.stat(target);
    if (type !== "Directory") return null;
    return { dev, ino, real: yield* fileSystem.realPath(target) };
  });
  const inspectLeftovers = Effect.fnUntraced(
    function* (worktreePath: string) {
      if (yield* fileSystem.exists(path.join(worktreePath, ".git"))) return null;
      const root = yield* directoryIdentity(worktreePath);
      if (root === null) return null;
      const entries = new Map<string, typeof root>();
      for (const name of yield* fileSystem.readDirectory(worktreePath)) {
        if (!LEFTOVER_WORKTREE_ENTRIES.has(name)) return null;
        const identity = yield* directoryIdentity(path.join(worktreePath, name));
        if (identity === null || identity.real !== path.join(root.real, name)) return null;
        entries.set(name, identity);
      }
      return { root, entries };
    },
    Effect.orElseSucceed(() => null),
  );

  // Keep the target itself, which can still be a terminal's cwd on Windows.
  const clearLeftovers = Effect.fnUntraced(function* (
    worktreePath: string,
    snapshot: NonNullable<Effect.Success<ReturnType<typeof inspectLeftovers>>>,
  ) {
    const changed = new TaskFolderError({
      operation: "create",
      detail: `The worktree changed during restore: ${worktreePath}.`,
    });
    const current = yield* fileSystem.readDirectory(worktreePath);
    if (
      current.length !== snapshot.entries.size ||
      current.some((name) => !snapshot.entries.has(name))
    )
      return yield* changed;
    if (!Equal.equals(snapshot.root, yield* directoryIdentity(worktreePath))) return yield* changed;
    for (const [name, identity] of snapshot.entries) {
      const target = path.join(worktreePath, name);
      if (
        !Equal.equals(identity, yield* directoryIdentity(target)) ||
        !Equal.equals(snapshot.root, yield* directoryIdentity(worktreePath))
      )
        return yield* changed;
      yield* fileSystem.remove(target, { recursive: true });
    }
  });
  const prepareCheckout = Effect.fnUntraced(function* (worktreePath: string) {
    if (!(yield* fileSystem.exists(worktreePath))) return;
    const leftovers = yield* inspectLeftovers(worktreePath);
    if (!leftovers)
      return yield* new TaskFolderError({
        operation: "create",
        detail: `The worktree folder contains unexpected entries: ${worktreePath}.`,
      });
    yield* clearLeftovers(worktreePath, leftovers);
  });
  const taskFolders = yield* TaskFolders.TaskFolders;

  const resolveRecreateBase = Effect.fn("restoreMissingWorktree.resolveRecreateBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    // Recovery can follow an external checkout, before the status cache expires.
    yield* gitManager.invalidateLocalStatus(cwd);
    const { refName: currentBranch } = yield* gitManager.localStatus({ cwd });
    if (currentBranch !== null) {
      const refName = `refs/heads/${currentBranch}`;
      return { refName, baseRefName: refName };
    }
    const remoteHead = `refs/remotes/${remoteName}/HEAD`;
    if (remoteName !== null && (yield* git.hasCommit({ cwd, refName: remoteHead }))) {
      const { commitSha } = yield* git.resolveRemoteTrackingCommit({
        cwd,
        refName: "HEAD",
        fallbackRemoteName: remoteName,
      });
      // Start from the commit so the thread branch does not track the default branch.
      return { refName: commitSha, baseRefName: remoteHead };
    }
    if (yield* git.hasCommit({ cwd, refName: "HEAD" })) {
      return { refName: "HEAD", baseRefName: undefined };
    }
    return null;
  });

  const resolveGitCommonDir = Effect.fnUntraced(function* (cwd: string) {
    let dir = path.resolve(cwd);
    for (;;) {
      const dotGit = path.join(dir, ".git");
      const info = yield* fileSystem.stat(dotGit).pipe(Effect.option);
      if (Option.isSome(info)) {
        if (info.value.type === "Directory") return dotGit;
        if (info.value.type === "File") {
          const text = yield* fileSystem
            .readFileString(dotGit)
            .pipe(Effect.orElseSucceed(() => ""));
          const match = /^gitdir:\s*(.+)$/mu.exec(text.trim());
          if (!match?.[1]) return null;
          const gitDir = path.resolve(dir, match[1].trim());
          const commonRef = yield* fileSystem
            .readFileString(path.join(gitDir, "commondir"))
            .pipe(Effect.option);
          if (Option.isSome(commonRef) && commonRef.value.trim().length > 0) {
            return path.resolve(gitDir, commonRef.value.trim());
          }
          return gitDir;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const bareRoot = path.resolve(cwd);
    const hasBareWorktrees =
      (yield* fileSystem
        .exists(path.join(bareRoot, "HEAD"))
        .pipe(Effect.orElseSucceed(() => false))) &&
      (yield* fileSystem
        .exists(path.join(bareRoot, "worktrees"))
        .pipe(Effect.orElseSucceed(() => false)));
    return hasBareWorktrees ? bareRoot : null;
  });

  // Remove only the exact stale admin entry for `worktreePath` instead of repo-wide
  // `git worktree prune`, which would wipe an unrelated concurrent `git worktree add`.
  const clearStaleWorktreeRegistration = Effect.fn("restoreMissingWorktree.clearStaleRegistration")(
    function* (cwd: string, worktreePath: string) {
      if (
        yield* fileSystem
          .exists(path.join(worktreePath, ".git"))
          .pipe(Effect.orElseSucceed(() => false))
      ) {
        return;
      }
      const commonDir = yield* resolveGitCommonDir(cwd);
      if (commonDir === null) return;
      const worktreesAdminDir = path.join(commonDir, "worktrees");
      const entries = yield* fileSystem
        .readDirectory(worktreesAdminDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      if (entries.length === 0) return;
      const targetCanonical = yield* canonicalWorkspacePath(
        fileSystem,
        path,
        path.resolve(worktreePath),
      );
      for (const entryName of entries) {
        const entryDir = path.join(worktreesAdminDir, entryName);
        if (Option.isSome(yield* fileSystem.readLink(entryDir).pipe(Effect.option))) continue;
        const entryStat = yield* fileSystem.stat(entryDir).pipe(Effect.option);
        if (Option.isNone(entryStat) || entryStat.value.type !== "Directory") continue;
        const gitdirRaw = yield* fileSystem
          .readFileString(path.join(entryDir, "gitdir"))
          .pipe(Effect.option);
        if (Option.isNone(gitdirRaw) || gitdirRaw.value.trim().length === 0) continue;
        const entryWorktreePath = path.dirname(path.resolve(entryDir, gitdirRaw.value.trim()));
        const entryCanonical = yield* canonicalWorkspacePath(
          fileSystem,
          path,
          path.resolve(entryWorktreePath),
        );
        if (entryCanonical !== targetCanonical) continue;
        // Preserve locked registrations (fail-closed if the lock probe errors).
        const isLocked = yield* fileSystem.stat(path.join(entryDir, "locked")).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            error.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.succeed(true),
          ),
        );
        if (isLocked) continue;
        yield* fileSystem.remove(entryDir, { recursive: true }).pipe(Effect.ignore);
      }
    },
  );

  const recreateMissingWorktree = Effect.fn("restoreMissingWorktree.recreate")(function* (input: {
    readonly cwd: string;
    readonly worktreePath: string;
    readonly branch: string;
  }) {
    const { cwd, worktreePath, branch } = input;
    yield* clearStaleWorktreeRegistration(cwd, worktreePath);
    const localBranchNames = yield* git.listLocalBranchNames(cwd);
    if (localBranchNames.includes(branch)) {
      yield* gitManager.createWorktree({ cwd, refName: branch, path: worktreePath });
      return;
    }
    const remoteName = yield* git
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    // Push keeps the tracking ref current, so recovery reads it without fetching.
    const pushedRef = remoteName === null ? null : `refs/remotes/${remoteName}/${branch}`;
    if (pushedRef !== null && (yield* git.hasCommit({ cwd, refName: pushedRef }))) {
      yield* gitManager.createWorktree({
        cwd,
        refName: pushedRef,
        newRefName: branch,
        path: worktreePath,
      });
      return;
    }
    const base = yield* resolveRecreateBase(cwd, remoteName);
    if (base === null) {
      return yield* new WorktreeRecreateNoBaseError({ worktreePath, branch });
    }
    yield* gitManager.createWorktree({
      cwd,
      refName: base.refName,
      newRefName: branch,
      ...(base.baseRefName === undefined ? {} : { baseRefName: base.baseRefName }),
      path: worktreePath,
    });
  });

  return Effect.fn("restoreMissingWorktree")(function* (
    thread: WorktreeThread,
    reserveMutation = false,
    readLive?: Effect.Effect<WorktreeThread | null, WorktreeRecreateError>,
  ) {
    const { worktreePath, branch } = thread;
    if (worktreePath === null) return;
    // A task folder can miss one repository's worktree while the thread's own folder is there.
    const readFolder =
      branch === null
        ? Effect.succeed(null)
        : taskFolders
            .find(worktreePath)
            .pipe(
              Effect.mapError(
                (cause) => new WorktreeRecreateError({ worktreePath, branch, cause }),
              ),
            );
    const recreate = Effect.fn("restoreMissingWorktree.recreateGuarded")(function* (
      taskFolder: TaskFolder | null,
    ) {
      if (readLive !== undefined) {
        const live = yield* readLive;
        if (
          live === null ||
          live.worktreeCleanupState !== undefined ||
          live.worktreePath !== worktreePath ||
          live.branch !== branch
        ) {
          return yield* new WorktreeRecreateError({
            worktreePath,
            branch: branch ?? "",
            cause: "Thread workspace changed or is fenced for cleanup.",
          });
        }
      }
      if (branch === null) return yield* recreateScratchFolder(thread, worktreePath);
      if (taskFolder !== null) {
        let recreated: RecreatedWorktree | undefined;
        yield* taskFolders
          .restore({
            taskFolder,
            recreate: Effect.fn("restoreMissingWorktree.recreateTaskCheckout")(
              function* (checkout) {
                if (
                  taskFolder.projectIsWorktree &&
                  checkout.worktreePath === taskFolder.projectPath &&
                  worktreePath === taskFolder.projectPath
                ) {
                  const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
                  if (
                    project === undefined ||
                    taskFolder.projectId !== thread.projectId ||
                    path.resolve(project.workspaceRoot) !== taskFolder.projectRoot
                  )
                    return yield* new TaskFolderError({
                      operation: "create",
                      detail: "The project no longer matches the task folder.",
                    });
                  recreated = { project, worktreePath };
                }
                yield* Effect.logWarning("recreating missing worktree", {
                  threadId: thread.id,
                  worktreePath: checkout.worktreePath,
                  branch,
                });
                yield* prepareCheckout(checkout.worktreePath);
                yield* recreateMissingWorktree({
                  cwd: checkout.repositoryPath,
                  worktreePath: checkout.worktreePath,
                  branch,
                });
              },
            ),
          })
          .pipe(
            Effect.mapError((cause) =>
              cause._tag === "WorktreeRecreateNoBaseError"
                ? cause
                : new WorktreeRecreateError({ worktreePath, branch, cause }),
            ),
          );
        return recreated;
      }
      const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
      const leftover = exists && (yield* inspectLeftovers(worktreePath));
      if ((exists && !leftover) || !(yield* isManagedWorktreePath(worktreePath))) return;
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (project === undefined) return;
      yield* Effect.logWarning("recreating missing worktree", {
        threadId: thread.id,
        worktreePath,
        branch,
      });
      yield* (leftover ? clearLeftovers(worktreePath, leftover) : Effect.void).pipe(
        Effect.andThen(
          recreateMissingWorktree({ cwd: project.workspaceRoot, worktreePath, branch }),
        ),
        Effect.mapError((cause) =>
          cause._tag === "WorktreeRecreateNoBaseError"
            ? cause
            : new WorktreeRecreateError({ worktreePath, branch, cause }),
        ),
      );
      return { project, worktreePath };
    });
    if (!reserveMutation) return yield* recreate(yield* readFolder);
    const key = yield* canonicalWorkspacePath(fileSystem, path, path.resolve(worktreePath));
    return yield* withFreshCleanupReservation(
      fileSystem,
      path,
      readFolder.pipe(
        Effect.map((folder) => ({
          folder,
          roots: folder === null ? [worktreePath] : taskFolderWorkspaceRoots(folder),
        })),
      ),
      ({ folder }) => withWorkspaceLease(key, recreate(folder)),
    );
  });
});

export class ThreadWorktreeRestore extends Context.Service<
  ThreadWorktreeRestore,
  {
    readonly restore: (
      thread: WorktreeThread,
      readLive?: Effect.Effect<WorktreeThread | null, WorktreeRecreateError>,
    ) => Effect.Effect<
      void,
      WorktreeRecreateError | WorktreeRecreateNoBaseError | WorkspaceBusyError
    >;
    /** A checkout this service recreated for the thread whose setup has not run yet. */
    readonly takeRecreated: (threadId: ThreadId) => Effect.Effect<RecreatedWorktree | undefined>;
  }
>()("hobotnica/workspace/restoreMissingWorktree/ThreadWorktreeRestore") {}

// Turn start restores under the same lease, so concurrent restores see each other's worktree.
export const layerThreadWorktreeRestore = Layer.effect(
  ThreadWorktreeRestore,
  Effect.gen(function* () {
    const restore = yield* makeRestoreMissingWorktree;
    // Sends restore before dispatch, so turn start finds the checkout present and runs setup from here.
    const recreated = new Map<ThreadId, RecreatedWorktree>();
    const rememberRecreated = (threadId: ThreadId, entry: RecreatedWorktree) => {
      recreated.delete(threadId);
      recreated.set(threadId, entry);
      while (recreated.size > MAX_RECREATED_ENTRIES) {
        const oldest = recreated.keys().next().value;
        if (oldest === undefined) break;
        recreated.delete(oldest);
      }
    };
    return {
      restore: Effect.fn("ThreadWorktreeRestore.restore")(function* (
        thread: WorktreeThread,
        readLive?: Effect.Effect<WorktreeThread | null, WorktreeRecreateError>,
      ) {
        const result = yield* restore(thread, true, readLive);
        if (result !== undefined) rememberRecreated(thread.id, result);
      }),
      takeRecreated: Effect.fn("ThreadWorktreeRestore.takeRecreated")((threadId: ThreadId) =>
        Effect.sync(() => {
          const result = recreated.get(threadId);
          recreated.delete(threadId);
          return result;
        }),
      ),
    };
  }),
);

import {
  linkOriginIsFenced,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type TaskFolder,
  TaskFolderError,
  type ThreadId,
  type VcsCreateWorktreeInput,
} from "@hobotnica/contracts";
import {
  flattenTemporaryWorktreeBranchName,
  isTemporaryWorktreeBranch,
} from "@hobotnica/shared/git";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  removeEmptyDirectory,
  type RemoveEmptyDirectoryError,
} from "../vcs/removeEmptyDirectory.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./pathContainment.ts";
import { type CleanupMerged, makeCleanupMerged } from "./taskFolderCleanupMerged.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import { canonicalWorkspacePath, withWorkspaceLease } from "./workspaceLease.ts";
import { failureDetail } from "./workspaceProcesses.ts";

// Bounds Git work over a legacy multi-repository folder, leaving Git's process slots to threads.
const REPOSITORY_CONCURRENCY = 4;
const BRANCH_NAME_ATTEMPTS = 50;

/** What a new task folder will hold, decided before anything is created. */
export interface TaskFolderPlan {
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly anchor: string;
}

interface TaskFolderRemoval {
  readonly removed: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
}

/** One checkout of a task folder, as removal sees it. */
interface TaskFolderCheckout {
  readonly worktreePath: string;
  /** The checkout this is a worktree of. */
  readonly repositoryPath: string;
}

export class TaskFolders extends Context.Service<
  TaskFolders,
  {
    readonly worktreesDirectory: Effect.Effect<string, TaskFolderError>;
    /**
     * Null unless `forceTaskFolder` asks for one and the project folder is a Git checkout: the
     * worktree is then a single checkout, made as it always was.
     */
    readonly plan: (input: {
      readonly forceTaskFolder?: boolean;
      readonly projectId: ProjectId;
    }) => Effect.Effect<TaskFolderPlan | null, TaskFolderError>;
    /**
     * Creates the folder and the project's worktree on `branch`, or on a free variant of a
     * temporary name. A failure removes what this call created.
     */
    readonly create: (input: {
      readonly plan: TaskFolderPlan;
      readonly branch: string;
      readonly reservationPath?: string;
      /** Where the project folder's branch starts. */
      readonly projectStart: {
        readonly refName: string;
        readonly baseRefName: string;
        readonly pinnedCommit?: string;
      };
      readonly projectProgress?: GitVcsDriver.CreateWorktreeProgress;
      /** Hand off cleanup only once a new checkout has been registered and recorded. */
      readonly onClaimed?: (taskFolder: TaskFolder, branch: string) => Effect.Effect<void>;
    }) => Effect.Effect<
      {
        readonly taskFolder: TaskFolder;
        readonly branch: string;
        readonly createdWorktree: boolean;
        readonly createdBranchIn: ReadonlyMap<string, string>;
      },
      TaskFolderError
    >;
    readonly cleanupMerged: CleanupMerged;
    /** The task folder that is, or contains, `target`. */
    readonly find: (target: string) => Effect.Effect<TaskFolder | null, TaskFolderError>;
    /**
     * Removes legacy repository worktrees, the project folder, legacy links, then the folder.
     * `inspect` may keep a checkout or allow forcing it; without it every checkout is forced.
     * `forget` shrinks the record to what was kept; otherwise it stays for a later restore.
     */
    readonly remove: (input: {
      readonly root: string;
      readonly force: boolean;
      readonly forget: boolean;
      readonly deleteBranch?: string | undefined;
      /** The initial branch commit in each repository where this attempt created it. */
      readonly deleteBranchIn?: ReadonlyMap<string, string> | undefined;
      readonly inspect?: (
        checkout: TaskFolderCheckout,
      ) => Effect.Effect<{ readonly keep: string | null; readonly force: boolean }>;
    }) => Effect.Effect<TaskFolderRemoval, TaskFolderError>;
    /** Renames the branch in every checkout to one name free in all of them. */
    readonly renameBranch: (input: {
      readonly root: string;
      readonly oldBranch: string;
      readonly newBranch: string;
      readonly exactName?: boolean;
    }) => Effect.Effect<{ readonly branch: string }, TaskFolderError>;
    /** Puts back whatever is missing; `recreate` checks a branch out again at a path. */
    readonly restore: <E>(input: {
      readonly taskFolder: TaskFolder;
      readonly recreate: (checkout: TaskFolderCheckout) => Effect.Effect<void, E>;
    }) => Effect.Effect<void, TaskFolderError | E>;
  }
>()("hobotnica/workspace/TaskFolders") {}

const isTaskFolderError = Schema.is(TaskFolderError);

/**
 * Whether the project's own code (its setup scripts) may run for whoever asked. A link paired
 * below full access grants Hobotnica's tools only (see `mcp/linkOrigin.ts`), so work it started
 * never runs any.
 */
export type ProjectCommands = "permitted" | "request-not-permitted" | "agent-below-full-access";

const projectCommandsForLink = (origin: OrchestrationV2LinkOrigin | undefined): ProjectCommands =>
  origin === undefined || !linkOriginIsFenced(origin) ? "permitted" : "request-not-permitted";

/**
 * For work an agent asked for. Below Full access the agent's own commands wait for a person, so
 * the project's do not run for it either.
 */
export const projectCommandsForAgent = (
  origin: OrchestrationV2LinkOrigin | undefined,
  modes: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
): ProjectCommands => {
  const link = projectCommandsForLink(origin);
  if (link !== "permitted") return link;
  return modes.runtimeMode === "full-access" && modes.interactionMode === "default"
    ? "permitted"
    : "agent-below-full-access";
};

// A checkout can take minutes. Read the asking agent's current modes just before setup.
export const projectCommandsForSetup = Effect.fn("TaskFolders.projectCommandsForSetup")(function* <
  E,
>(
  origin: OrchestrationV2LinkOrigin | undefined,
  agentThreadId: ThreadId | undefined,
  getThreadShell: (id: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>,
) {
  if (agentThreadId === undefined) return projectCommandsForLink(origin);
  const asker = yield* getThreadShell(agentThreadId).pipe(Effect.orElseSucceed(() => null));
  return projectCommandsForAgent(
    origin,
    asker !== null && asker.deletedAt === null
      ? asker
      : { runtimeMode: "approval-required", interactionMode: "default" },
  );
});

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const gitManager = yield* GitManager.GitManager;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* TaskFolderStore.TaskFolderStore;

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const isRepository = (folder: string) => exists(path.join(folder, ".git"));
  const occupied = Effect.fnUntraced(function* (target: string) {
    if (!(yield* exists(target))) return false;
    const isDirectory = (yield* fileSystem.stat(target).pipe(Effect.option)).pipe(
      Option.exists((info) => info.type === "Directory"),
    );
    if (!isDirectory) return true;
    return (
      (yield* fileSystem.readDirectory(target).pipe(Effect.orElseSucceed(() => [""]))).length > 0
    );
  });
  const publicFolder = ({
    realRoot: _realRoot,
    primary: _primary,
    tracked: _tracked,
    reservedBranch: _reserved,
    ...folder
  }: TaskFolderStore.StoredTaskFolder): TaskFolder => folder;

  const fail =
    (operation: TaskFolderError["operation"], prefix: string) =>
    (cause: unknown): TaskFolderError =>
      new TaskFolderError({ operation, detail: `${prefix}: ${failureDetail(cause)}`, cause });

  /** Where a folder's `.git` file points, or null when `.git` is a directory or absent. */
  const gitDirPointer = Effect.fnUntraced(function* (folder: string) {
    const pointer = yield* fileSystem
      .readFileString(path.join(folder, ".git"))
      .pipe(Effect.orElseSucceed(() => ""));
    const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1];
    return gitDir === undefined ? null : path.resolve(folder, gitDir);
  });
  // A repository that is itself a linked worktree registers worktrees under the Git dir it shares.
  const commonGitDir = Effect.fnUntraced(function* (repositoryPath: string) {
    const gitDir = yield* gitDirPointer(repositoryPath);
    if (gitDir === null) {
      const dotGit = path.join(repositoryPath, ".git");
      if (yield* exists(dotGit)) return dotGit;
      return yield* git
        .execute({
          operation: "TaskFolders.commonGitDir",
          cwd: repositoryPath,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        })
        .pipe(
          Effect.map(({ stdout }) => stdout.trim()),
          Effect.orElseSucceed(() => dotGit),
        );
    }
    const common = (yield* fileSystem
      .readFileString(path.join(gitDir, "commondir"))
      .pipe(Effect.orElseSucceed(() => ""))).trim();
    return common === "" ? gitDir : path.resolve(gitDir, common);
  });

  /** The checkout's own Git directory when it is a worktree linked to its repository. */
  const linkedGitDir = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
    const real = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    const resolved = yield* gitDirPointer(checkout.worktreePath);
    if (
      resolved === null ||
      !isWithinRoot(
        path,
        yield* real(resolved),
        path.join(yield* real(yield* commonGitDir(checkout.repositoryPath)), "worktrees"),
      )
    )
      return null;
    // Git registers one path per worktree: a copy of the checkout elsewhere points here too.
    const registered = (yield* fileSystem
      .readFileString(path.join(resolved, "gitdir"))
      .pipe(Effect.orElseSucceed(() => ""))).trim();
    return registered !== "" &&
      (yield* real(path.dirname(path.resolve(resolved, registered)))) ===
        (yield* real(checkout.worktreePath))
      ? resolved
      : null;
  });
  const unadoptable = Effect.fnUntraced(function* (checkout: TaskFolderCheckout, branch: string) {
    const resolved = yield* linkedGitDir(checkout);
    if (resolved === null)
      return `${checkout.worktreePath} is not a Git worktree of ${checkout.repositoryPath}`;
    const head = (yield* fileSystem
      .readFileString(path.join(resolved, "HEAD"))
      .pipe(Effect.orElseSucceed(() => ""))).trim();
    return head === `ref: refs/heads/${branch}`
      ? null
      : `${checkout.worktreePath} is not on the branch ${branch}`;
  });

  const mapped = (taskFolder: Pick<TaskFolder, "root" | "anchor">, source: string) =>
    path.join(taskFolder.root, path.relative(taskFolder.anchor, source));
  const depth = (target: string) => path.resolve(target).split(path.sep).length;

  const readProject = Effect.fn("TaskFolders.readProject")(function* (
    operation: TaskFolderError["operation"],
    projectId: ProjectId,
  ) {
    const row = yield* projects
      .get(projectId)
      .pipe(Effect.mapError(fail(operation, "Could not read the project")));
    if (Option.isNone(row)) {
      return yield* new TaskFolderError({
        operation,
        detail: `Project ${projectId} was not found.`,
      });
    }
    return row.value;
  });

  const plan: TaskFolders["Service"]["plan"] = Effect.fn("TaskFolders.plan")(function* (input) {
    if (input.forceTaskFolder !== true) return null;
    const project = yield* readProject("plan", input.projectId);
    const projectRoot = path.resolve(project.workspaceRoot);
    const projectIsRepository =
      (yield* isRepository(projectRoot)) ||
      (yield* git
        .execute({
          operation: "TaskFolders.plan",
          cwd: projectRoot,
          args: ["rev-parse", "--is-inside-work-tree"],
        })
        .pipe(
          Effect.map(({ stdout }) => stdout.trim() === "true"),
          Effect.orElseSucceed(() => false),
        ));
    if (!projectIsRepository) return null;
    return { projectId: project.projectId, projectRoot, anchor: projectRoot };
  });

  const branchNames = (cwds: ReadonlyArray<string>) =>
    Effect.forEach(cwds, (cwd) => git.listLocalBranchNames(cwd), {
      concurrency: REPOSITORY_CONCURRENCY,
    });
  // Git stores branches as files, so a name also collides with one it nests under or contains.
  const collides = (existing: string, candidate: string) =>
    existing === candidate ||
    existing.startsWith(`${candidate}/`) ||
    candidate.startsWith(`${existing}/`);

  const freeBranchName = (
    operation: TaskFolderError["operation"],
    branch: string,
    names: ReadonlyArray<ReadonlyArray<string>>,
  ) => {
    for (let attempt = 1; attempt <= BRANCH_NAME_ATTEMPTS; attempt++) {
      const candidate = attempt === 1 ? branch : `${branch}-${attempt}`;
      if (!names.some((list) => list.some((existing) => collides(existing, candidate))))
        return Effect.succeed(candidate);
    }
    return Effect.fail(
      new TaskFolderError({
        operation,
        detail: `No branch name based on "${branch}" is free in every repository.`,
      }),
    );
  };

  const integrationRef = Effect.fn("TaskFolders.integrationRef")(function* (
    cwd: string,
    branch: string,
  ) {
    const remote = yield* git.resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
    const remoteDefault = remote === null ? null : yield* git.resolveDefaultBranchName(cwd, remote);
    const local = yield* git.currentBranch(cwd);
    for (const ref of [
      remoteDefault === null ? null : `refs/remotes/${remote}/${remoteDefault}`,
      local === null ? null : `refs/heads/${local}`,
    ]) {
      if (
        ref !== null &&
        ref !== `refs/heads/${branch}` &&
        ref !== `refs/remotes/${remote}/${branch}` &&
        (yield* git.hasCommit({ cwd, refName: ref }))
      )
        return ref;
    }
    return undefined;
  });

  /** Best effort: a stale ref only keeps a checkout longer. */
  const refreshIntegrationRef = Effect.fn("TaskFolders.refreshIntegrationRef")(
    function* (cwd: string) {
      const remote = yield* git.resolvePrimaryRemoteName(cwd);
      const remoteBranch = yield* git.resolveDefaultBranchName(cwd, remote);
      if (remoteBranch === null) return;
      yield* git.fetchRemoteTrackingBranch({ cwd, remoteName: remote, remoteBranch });
    },
    (effect) => Effect.ignore(effect),
  );

  const checkoutProof = (ref: string | undefined, name: string, oid: string | undefined) => ({
    ...(ref === undefined ? {} : { integrationRef: ref }),
    ...(oid === undefined ? {} : { createdBranch: { name, oid } }),
  });

  /** Unlinks links and removes the folders that leaves empty; files and checkouts stay. */
  const removeLinks: (
    target: string,
  ) => Effect.Effect<boolean, PlatformError.PlatformError | RemoveEmptyDirectoryError> =
    Effect.fnUntraced(function* (target) {
      if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
        yield* fileSystem.remove(target);
        return true;
      }
      if (!(yield* exists(target))) return true;
      if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
      if (yield* isRepository(target)) return false;
      let empty = true;
      for (const name of yield* fileSystem.readDirectory(target)) {
        if (!(yield* removeLinks(path.join(target, name)))) empty = false;
      }
      return empty && (yield* removeEmptyDirectory(target));
    });

  /** Whether `removeLinks` would leave nothing: only links and folders of links are inside. */
  const holdsOnlyLinks: (target: string) => Effect.Effect<boolean, PlatformError.PlatformError> =
    Effect.fnUntraced(function* (target) {
      if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) return true;
      if (!(yield* exists(target))) return true;
      if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
      if (yield* isRepository(target)) return false;
      for (const name of yield* fileSystem.readDirectory(target)) {
        if (!(yield* holdsOnlyLinks(path.join(target, name)))) return false;
      }
      return true;
    });

  const worktreesDirectory = Effect.fn("TaskFolders.worktreesDirectory")(function* () {
    const { worktreesDirectory: configured } = yield* settings.getSettings.pipe(
      Effect.orElseSucceed(() => ({ worktreesDirectory: "" })),
    );
    const parent = resolveWorktreesDirectory(
      configured,
      config.worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
    if (parent === null) {
      return yield* new TaskFolderError({
        operation: "create",
        detail:
          "The worktree location must be an absolute folder on this machine, not a drive root. Change worktreesDirectory in userdata/settings.json (Settings → General → System).",
      });
    }
    return parent;
  });

  const allocateRoot = Effect.fn("TaskFolders.allocateRoot")(function* (
    taskPlan: TaskFolderPlan,
    branch: string,
  ) {
    const parent = yield* worktreesDirectory();
    const hash = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(`${taskPlan.projectId}\0${taskPlan.anchor}\0${branch}`),
    );
    // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
    let prefix = "";
    for (const character of branch.replace(/\//g, "-")) {
      if (Buffer.byteLength(prefix + character) > 23) break;
      prefix += character;
    }
    const base = path.join(
      parent,
      path.basename(taskPlan.anchor) || "workspace",
      `${prefix}-${Hex.encode(hash).slice(0, 16)}`,
    );
    const allocateFailed = fail("create", "Could not create the worktree folder");
    yield* fileSystem
      .makeDirectory(path.dirname(base), { recursive: true })
      .pipe(Effect.mapError(allocateFailed));
    // Made here, not just found free: two creations on one branch must not share a folder.
    for (let suffix = 1; ; suffix++) {
      const root = suffix === 1 ? base : `${base}-${suffix}`;
      const claimed = yield* fileSystem.makeDirectory(root).pipe(
        Effect.as(true),
        Effect.catchIf(
          (cause) => cause.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
        Effect.mapError(allocateFailed),
      );
      if (claimed) return root;
    }
  });

  const removeCheckout = Effect.fnUntraced(function* (
    checkout: TaskFolderCheckout,
    force: boolean,
    deleteBranch: string | undefined,
  ) {
    yield* git.removeWorktree({
      cwd: checkout.repositoryPath,
      path: checkout.worktreePath,
      force,
    });
    if (deleteBranch !== undefined) {
      yield* git
        .deleteLocalBranch({ cwd: checkout.repositoryPath, refName: deleteBranch, force: true })
        .pipe(Effect.ignoreCause({ log: true }));
    }
  });

  const deleteOwnedBranch = Effect.fnUntraced(function* (
    cwd: string,
    branch: string,
    expectedCommit: string,
  ) {
    const ref = `refs/heads/${branch}`;
    const worktrees = yield* git.execute({
      operation: "TaskFolders.deleteOwnedBranch.listWorktrees",
      cwd,
      args: ["worktree", "list", "--porcelain", "-z"],
    });
    if (worktrees.stdoutTruncated || worktrees.stdout.split("\0").includes(`branch ${ref}`)) return;
    yield* git.execute({
      operation: "TaskFolders.deleteOwnedBranch",
      cwd,
      args: ["update-ref", "--no-deref", "-d", ref, expectedCommit],
    });
    yield* git.invalidateRefs(cwd);
  });

  const removeLocked = Effect.fn("TaskFolders.remove")(function* (
    taskFolder: TaskFolder,
    input: Omit<Parameters<TaskFolders["Service"]["remove"]>[0], "root">,
  ) {
    const removed: string[] = [];
    const kept: Array<{ path: string; reason: string }> = [];
    let remaining = taskFolder.repositories;
    const verdicts = new Map<string, { readonly keep: string | null; readonly force: boolean }>();
    const verdict = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
      const known = verdicts.get(checkout.worktreePath);
      if (known !== undefined) return known;
      const decided =
        input.inspect === undefined
          ? { keep: null, force: input.force }
          : yield* input.inspect(checkout);
      verdicts.set(checkout.worktreePath, decided);
      return decided;
    });
    const removeOne = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
      const expectedCommit = input.deleteBranchIn?.get(checkout.repositoryPath);
      const deleteOwned =
        input.deleteBranch === undefined || expectedCommit === undefined
          ? Effect.void
          : deleteOwnedBranch(checkout.repositoryPath, input.deleteBranch, expectedCommit).pipe(
              Effect.ignoreCause({ log: true }),
            );
      // Git can remove a missing checkout's registration by path. Pruning here could
      // also remove a sibling's registration before git worktree add locks it.
      const present = yield* exists(checkout.worktreePath);
      if (!present) {
        // A legacy repository has its own root. A project can instead start inside a repository.
        const sourceGone = yield* Effect.gen(function* () {
          if (!(yield* fileSystem.exists(checkout.repositoryPath))) return true;
          if (yield* fileSystem.exists(path.join(checkout.repositoryPath, ".git"))) return false;
          if (checkout.worktreePath !== taskFolder.projectPath) return true;
          return (yield* git.detectRepository(checkout.repositoryPath)) === null;
        }).pipe(Effect.orElseSucceed(() => false));
        if (sourceGone) return true;
      }
      const { keep, force } = present ? yield* verdict(checkout) : { keep: null, force: false };
      if (keep !== null) {
        kept.push({ path: checkout.worktreePath, reason: keep });
        return false;
      }
      return yield* removeCheckout(
        checkout,
        force,
        present && input.deleteBranchIn === undefined ? input.deleteBranch : undefined,
      ).pipe(
        Effect.andThen(deleteOwned),
        Effect.match({
          onSuccess: () => {
            if (present) removed.push(checkout.worktreePath);
            return true;
          },
          onFailure: (cause) => {
            kept.push({ path: checkout.worktreePath, reason: failureDetail(cause) });
            return false;
          },
        }),
      );
    });
    // Children first: a worktree nested in another must go before the one that holds it.
    for (const repository of taskFolder.repositories.toSorted(
      (left, right) => depth(right.worktreePath) - depth(left.worktreePath),
    )) {
      const holdsKept = kept.some((entry) =>
        isWithinRoot(path, entry.path, repository.worktreePath),
      );
      if (holdsKept) {
        kept.push({ path: repository.worktreePath, reason: "holds a repository that was kept" });
        continue;
      }
      if (!(yield* removeOne(repository))) continue;
      remaining = remaining.filter((entry) => entry.worktreePath !== repository.worktreePath);
      // After each one, so a crash leaves a record that matches the disk.
      if (input.forget) yield* store.put({ ...taskFolder, repositories: remaining });
    }
    const projectPath = taskFolder.projectPath;
    const projectHoldsKept = kept.some((entry) => isWithinRoot(path, entry.path, projectPath));
    let projectGone = false;
    if (taskFolder.projectIsWorktree) {
      if (projectHoldsKept) {
        if (yield* exists(projectPath))
          kept.push({ path: projectPath, reason: "holds a repository that was kept" });
      } else {
        projectGone = yield* removeOne({
          worktreePath: projectPath,
          repositoryPath: taskFolder.projectRoot,
        });
      }
    } else if (!projectHoldsKept) {
      // A folder that stays keeps its links: restoring relinks only a folder that is gone.
      projectGone = yield* holdsOnlyLinks(projectPath).pipe(
        Effect.flatMap((onlyLinks) =>
          onlyLinks ? removeLinks(projectPath) : Effect.succeed(false),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (!projectGone && input.force && input.inspect === undefined) {
        // Forced: what is left are files the thread wrote beside the links.
        projectGone = yield* fileSystem.remove(projectPath, { recursive: true, force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }
      if (projectGone) removed.push(projectPath);
      else kept.push({ path: projectPath, reason: "has files that exist only in this folder" });
    }
    if (kept.length === 0) {
      let rootGone = yield* removeLinks(taskFolder.root).pipe(Effect.orElseSucceed(() => false));
      if (!rootGone && input.force && input.inspect === undefined) {
        rootGone = yield* fileSystem.remove(taskFolder.root, { recursive: true, force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      }
      if (!rootGone) {
        kept.push({ path: taskFolder.root, reason: "has files that exist only in this folder" });
      } else if (input.forget) {
        yield* store.remove(taskFolder.root);
      }
    }
    return { removed, kept } satisfies TaskFolderRemoval;
  });

  const requireTaskFolder = Effect.fnUntraced(function* (
    operation: TaskFolderError["operation"],
    target: string,
  ) {
    const taskFolder = yield* store.findContaining(target);
    if (taskFolder === null) {
      return yield* new TaskFolderError({
        operation,
        detail: `"${target}" is not inside a task folder.`,
      });
    }
    return taskFolder;
  });
  // The same lease storage cleanup takes: the thread's worktree path.
  const locked = <A, E>(taskFolder: Pick<TaskFolder, "projectPath">, effect: Effect.Effect<A, E>) =>
    canonicalWorkspacePath(fileSystem, path, path.resolve(taskFolder.projectPath)).pipe(
      Effect.flatMap((cwd) => withWorkspaceLease(cwd, effect)),
    );

  const createOwnedWorktree = Effect.fnUntraced(function* (
    input: VcsCreateWorktreeInput & { readonly path: string; readonly newRefName: string },
    createdBranchIn: Map<string, string>,
    progress?: GitVcsDriver.CreateWorktreeProgress,
    resumeReservedBranch = false,
  ) {
    return yield* gitManager.createWorktree(input, {
      resumeReservedBranch,
      progress: {
        ...progress,
        onBranchCreated: (commit) =>
          Effect.sync(() => {
            createdBranchIn.set(input.cwd, commit);
          }).pipe(Effect.andThen(progress?.onBranchCreated?.(commit) ?? Effect.void)),
      },
    });
  });

  const create: TaskFolders["Service"]["create"] = Effect.fn("TaskFolders.create")(
    function* (input) {
      const taskPlan = input.plan;
      const reservationPath = input.reservationPath;
      const reservation =
        reservationPath === undefined ? null : yield* store.findContaining(reservationPath);
      const conflict = new TaskFolderError({
        operation: "create",
        detail: `Cannot recover the reserved worktree at "${reservationPath}". Its folder or checkouts do not match the reservation.`,
      });
      if (
        reservation !== null &&
        (reservation.root !== reservationPath ||
          reservation.projectId !== taskPlan.projectId ||
          reservation.projectRoot !== taskPlan.projectRoot ||
          reservation.anchor !== taskPlan.anchor ||
          reservation.projectPath !== mapped(reservation, taskPlan.projectRoot) ||
          reservation.repositories.length > 0 ||
          reservation.reservedBranch == null ||
          (reservation.reservedBranch !== input.branch &&
            (!reservation.reservedBranch.startsWith(`${input.branch}-`) ||
              !/^\d+$/u.test(reservation.reservedBranch.slice(input.branch.length + 1)))) ||
          Option.isSome(yield* fileSystem.readLink(reservation.root).pipe(Effect.option)))
      )
        return yield* conflict;
      const projectNames = yield* git
        .listLocalBranchNames(taskPlan.projectRoot)
        .pipe(Effect.mapError(fail("create", "Could not list branches")));
      // A temporary name nests under its prefix, which the repository may hold as a branch. A
      // name the project folder already has is Git's to refuse, as for a single worktree.
      const branch =
        reservation?.reservedBranch ??
        (reservationPath === undefined &&
        isTemporaryWorktreeBranch(input.branch) &&
        projectNames.some((existing) => input.branch.startsWith(`${existing}/`))
          ? flattenTemporaryWorktreeBranchName(input.branch)
          : input.branch);
      const root = reservationPath ?? (yield* allocateRoot(taskPlan, branch));
      if (
        reservationPath !== undefined &&
        reservation === null &&
        ((yield* occupied(root)) ||
          Option.isSome(yield* fileSystem.readLink(root).pipe(Effect.option)) ||
          projectNames.some((existing) => collides(existing, branch)))
      )
        return yield* conflict;
      const empty = {
        root,
        projectId: taskPlan.projectId,
        projectRoot: taskPlan.projectRoot,
        anchor: taskPlan.anchor,
        projectPath: path.join(root, path.relative(taskPlan.anchor, taskPlan.projectRoot)),
        projectIsWorktree: true,
        repositories: [],
        ...(reservationPath === undefined ? {} : { reservedBranch: branch }),
      } satisfies TaskFolder & { readonly reservedBranch?: string };
      let primary = reservation?.primary;
      const current = (): TaskFolderStore.StoredTaskFolder => ({
        ...empty,
        ...(primary === undefined ? {} : { primary }),
      });
      const createdBranchIn = new Map<string, string>();
      const projectCheckout = {
        repositoryPath: taskPlan.projectRoot,
        worktreePath: empty.projectPath,
      };
      let releaseReservation: Effect.Effect<void, TaskFolderError> | undefined;
      let checkoutClaimed = false;
      return yield* Effect.gen(function* () {
        if (reservation === null) {
          yield* store.reserve(empty).pipe(
            Effect.map((release) => {
              releaseReservation = release;
            }),
            Effect.uninterruptible,
          );
        }
        yield* fileSystem.makeDirectory(root, { recursive: true });
        const recoveredProject =
          reservation !== null &&
          (yield* Effect.gen(function* () {
            const actual = yield* canonicalWorkspacePath(fileSystem, path, empty.projectPath);
            const canonicalRoot = yield* fileSystem.realPath(root);
            const expected = path.resolve(canonicalRoot, path.relative(root, empty.projectPath));
            if (
              path.relative(expected, actual) !== "" ||
              Option.isSome(yield* fileSystem.readLink(empty.projectPath).pipe(Effect.option))
            )
              return yield* conflict;
            if (!(yield* occupied(empty.projectPath))) return false;
            if ((yield* unadoptable(projectCheckout, branch)) !== null) return yield* conflict;
            return true;
          }));
        if (recoveredProject && input.projectStart.pinnedCommit !== undefined) {
          const { commitSha } = yield* git.resolveCommit({
            cwd: empty.projectPath,
            revision: "HEAD",
          });
          if (commitSha !== input.projectStart.pinnedCommit) return yield* conflict;
        }
        yield* fileSystem.makeDirectory(path.dirname(empty.projectPath), { recursive: true });
        if (!recoveredProject) {
          const ref = yield* integrationRef(taskPlan.projectRoot, branch);
          yield* createOwnedWorktree(
            {
              cwd: taskPlan.projectRoot,
              refName: input.projectStart.refName,
              newRefName: branch,
              baseRefName: input.projectStart.baseRefName,
              path: empty.projectPath,
            },
            createdBranchIn,
            reservation !== null
              ? input.projectProgress
              : {
                  ...input.projectProgress,
                  onWorktreeClaimed: (target) =>
                    Effect.sync(() => {
                      checkoutClaimed = true;
                    }).pipe(
                      Effect.andThen(
                        input.projectProgress?.onWorktreeClaimed?.(target) ?? Effect.void,
                      ),
                    ),
                },
            reservation !== null,
          );
          primary = checkoutProof(ref, branch, createdBranchIn.get(taskPlan.projectRoot));
        }
        const taskFolder = current();
        yield* store.put(taskFolder);
        if (reservation === null && input.onClaimed !== undefined)
          yield* input.onClaimed(empty, branch);
        return {
          taskFolder: publicFolder(taskFolder),
          branch,
          createdWorktree: !recoveredProject,
          createdBranchIn,
        };
      }).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            if (releaseReservation === undefined) return;
            const createdCommit = createdBranchIn.get(taskPlan.projectRoot);
            const registered =
              createdCommit !== undefined && (yield* unadoptable(projectCheckout, branch)) === null;
            if (!checkoutClaimed || !registered) {
              // A failed hook can leave a registration before Git hands it off. Only
              // accept a clean removal in that case, never force out another checkout.
              if (registered)
                yield* removeCheckout(projectCheckout, false, undefined).pipe(Effect.ignore);
              yield* removeEmptyDirectory(root).pipe(Effect.ignore);
              yield* releaseReservation.pipe(Effect.ignoreCause({ log: true }));
            } else {
              yield* store.put(current()).pipe(
                Effect.ignoreCause({ log: true }),
                Effect.andThen(removeLocked(current(), { force: true, forget: true })),
                Effect.tap(({ kept }) =>
                  kept.length === 0
                    ? Effect.void
                    : Effect.logWarning("A failed task folder was not fully removed", {
                        root,
                        kept,
                      }),
                ),
                Effect.ignoreCause({ log: true }),
              );
            }
            if (createdCommit !== undefined)
              yield* deleteOwnedBranch(taskPlan.projectRoot, branch, createdCommit).pipe(
                Effect.ignore,
              );
          }),
        ),
        Effect.mapError((cause) =>
          isTaskFolderError(cause)
            ? cause
            : fail("create", "Could not create the worktrees")(cause),
        ),
      );
    },
  );

  const cleanupMerged = yield* makeCleanupMerged({
    commonGitDir,
    depth,
    fail,
    integrationRef,
    linkedGitDir,
    readProject,
    refreshIntegrationRef,
    removeLinks,
  });

  const remove: TaskFolders["Service"]["remove"] = Effect.fnUntraced(function* (input) {
    const taskFolder = yield* store.findContaining(input.root);
    if (taskFolder === null || taskFolder.root !== input.root) return { removed: [], kept: [] };
    return yield* removeLocked(taskFolder, input);
  });

  const renameBranch: TaskFolders["Service"]["renameBranch"] = Effect.fn(
    "TaskFolders.renameBranch",
  )(function* (input) {
    const found = yield* requireTaskFolder("create", input.root);
    return yield* locked(
      found,
      Effect.gen(function* () {
        const taskFolder = yield* requireTaskFolder("create", input.root);
        const cwds = [
          ...(taskFolder.projectIsWorktree ? [taskFolder.projectPath] : []),
          ...taskFolder.repositories.map((repository) => repository.worktreePath),
        ];
        if (cwds.length === 0 || input.oldBranch === input.newBranch)
          return { branch: input.oldBranch };
        const renameFailed = fail("create", "Could not rename the branch");
        const branch =
          input.exactName === true
            ? input.newBranch
            : yield* freeBranchName(
                "create",
                input.newBranch,
                (yield* branchNames(cwds).pipe(Effect.mapError(renameFailed))).map((list) =>
                  list.filter((existing) => existing !== input.oldBranch),
                ),
              );
        const moveProof = (proof: TaskFolderStore.CheckoutProof | undefined) =>
          proof?.createdBranch?.name === input.oldBranch
            ? { ...proof, createdBranch: { ...proof.createdBranch, name: branch } }
            : proof;
        const primary = moveProof(taskFolder.primary);
        const tracked = Object.fromEntries(
          Object.entries(taskFolder.tracked ?? {}).map(([repositoryPath, proof]) => [
            repositoryPath,
            moveProof(proof) ?? proof,
          ]),
        );
        const renamed: string[] = [];
        yield* Effect.forEach(
          cwds,
          (cwd) =>
            git
              .renameBranch({ cwd, oldBranch: input.oldBranch, newBranch: branch, exactName: true })
              .pipe(Effect.tap(() => Effect.sync(() => renamed.push(cwd)))),
          { discard: true },
        ).pipe(
          Effect.andThen(
            store.put({
              ...taskFolder,
              ...(primary === undefined ? {} : { primary }),
              ...(taskFolder.tracked === undefined ? {} : { tracked }),
            }),
          ),
          // One name everywhere or the old one everywhere.
          Effect.onError(() =>
            Effect.forEach(
              renamed,
              (cwd) =>
                git
                  .renameBranch({
                    cwd,
                    oldBranch: branch,
                    newBranch: input.oldBranch,
                    exactName: true,
                  })
                  .pipe(Effect.ignoreCause({ log: true })),
              { discard: true },
            ),
          ),
          Effect.mapError(renameFailed),
        );
        return { branch };
      }).pipe(Effect.uninterruptible),
    );
  });

  const restore: TaskFolders["Service"]["restore"] = Effect.fn("TaskFolders.restore")(function* ({
    taskFolder,
    recreate,
  }) {
    const restoreFailed = fail("create", "Could not restore the worktrees");
    const recreateMissing = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
      if (yield* isRepository(checkout.worktreePath)) {
        // Another checkout in its place is not the thread's: resuming there would work on it.
        if ((yield* linkedGitDir(checkout)) !== null) return;
        return yield* new TaskFolderError({
          operation: "create",
          detail: `${checkout.worktreePath} holds a checkout that is not a worktree of ${checkout.repositoryPath}. Move it away to restore the thread's worktree.`,
        });
      }
      yield* fileSystem
        .makeDirectory(path.dirname(checkout.worktreePath), { recursive: true })
        .pipe(Effect.mapError(restoreFailed));
      yield* recreate(checkout);
    });
    if (taskFolder.projectIsWorktree) {
      yield* recreateMissing({
        worktreePath: taskFolder.projectPath,
        repositoryPath: taskFolder.projectRoot,
      });
    } else if (!(yield* exists(taskFolder.projectPath))) {
      // Only a folder recorded before multi-repository worktrees were removed links a plain
      // project folder, and nothing lays those links out any more.
      return yield* new TaskFolderError({
        operation: "create",
        detail: `${taskFolder.projectPath} linked a plain project folder, which Hobotnica no longer lays out. Start a new thread to keep working.`,
      });
    }
    // Repository worktrees exist only in folders recorded before multi-repository worktrees
    // were removed; they come back as they were.
    for (const repository of taskFolder.repositories.toSorted(
      (left, right) => depth(left.worktreePath) - depth(right.worktreePath),
    )) {
      yield* recreateMissing(repository);
    }
  });

  return TaskFolders.of({
    plan,
    create,
    cleanupMerged,
    worktreesDirectory: Effect.suspend(worktreesDirectory),
    find: Effect.fn("TaskFolders.find")((target) =>
      store
        .findContaining(target)
        .pipe(Effect.map((folder) => (folder === null ? null : publicFolder(folder)))),
    ),
    remove,
    renameBranch,
    restore,
  });
});

export const layer = Layer.effect(TaskFolders, make);

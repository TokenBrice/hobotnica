// @effect-diagnostics nodeBuiltinImport:off -- readdir reports entry types, sparing a stat per file.
import * as NodeFSP from "node:fs/promises";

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
  type WorktreeCleanupOutcome,
  type WorktreeCleanupState,
  type WorktreeMcpCleanupResult,
  type VcsCreateWorktreeInput,
} from "@hobotnica/contracts";
import {
  flattenTemporaryWorktreeBranchName,
  isTemporaryWorktreeBranch,
} from "@hobotnica/shared/git";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveWorktreeCleanup } from "@hobotnica/shared/projectSettings";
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
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  removeEmptyDirectory,
  type RemoveEmptyDirectoryError,
} from "../vcs/removeEmptyDirectory.ts";
import {
  isFilesystemRoot,
  managedWorktreesDirectories,
  resolveWorktreesDirectory,
} from "../worktreesDirectory.ts";
import { isWithinRoot } from "./pathContainment.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import {
  canonicalWorkspacePath,
  tryWorkspaceCleanupReservation,
  tryWorkspaceLeases,
  workspaceRootsOverlap,
  withWorkspaceLease,
} from "./workspaceLease.ts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";

// Bounds Git work over a legacy multi-repository folder, leaving Git's process slots to threads.
const REPOSITORY_CONCURRENCY = 4;
const BRANCH_NAME_ATTEMPTS = 50;

// Ignored output that installs, builds and tests recreate. Any other ignored path may be the only
// copy of something, such as an .env file or a local database, so it keeps the checkout.
const GENERATED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  ".pnpm-store",
  "dist",
  "build",
  "target",
  "coverage",
  ".turbo",
  ".vite",
  ".vite-plus",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".parcel-cache",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);
/** Generated folders whose own name says too little, by their path in the checkout. */
const GENERATED_PATHS: ReadonlySet<string> = new Set([".vite-hooks/_", ".husky/_"]);
const GENERATED_FILE = /^(?:\.hobotnica\/setup-[^/]+|(?:.*\/)?(?:[^/]*\.tsbuildinfo|\.DS_Store))$/u;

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
    readonly cleanupMerged: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly worktreePath: string;
      readonly branch: string;
      readonly deleteBranch: boolean;
      readonly previous?: WorktreeCleanupState;
      readonly authorize: Effect.Effect<void, TaskFolderError>;
      readonly record: (state: WorktreeCleanupState) => Effect.Effect<void, TaskFolderError>;
    }) => Effect.Effect<WorktreeMcpCleanupResult, TaskFolderError>;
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

const failureDetail = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "detail" in cause &&
  typeof cause.detail === "string"
    ? cause.detail
    : cause instanceof Error
      ? cause.message
      : String(cause);

export const makeCheckWorkspaceProcesses = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  const refuse = (detail: string) => new TaskFolderError({ operation: "remove", detail });
  const processInspectionFailed = (cause: unknown) =>
    new TaskFolderError({
      operation: "remove",
      detail: `Could not verify process quiescence: ${failureDetail(cause)}`,
      cause,
    });
  const skipUnavailable = <A>(effect: Effect.Effect<A, PlatformError.PlatformError>) =>
    effect.pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) =>
          error.reason._tag === "NotFound" ||
          error.reason._tag === "PermissionDenied" ||
          (typeof error.reason.cause === "object" &&
            error.reason.cause !== null &&
            "code" in error.reason.cause &&
            error.reason.cause.code === "ESRCH"),
        () => Effect.succeedNone,
      ),
      Effect.mapError(processInspectionFailed),
    );
  return Effect.fn("TaskFolders.checkWorkspaceProcesses")(function* (canonicalRoot: string) {
    if (hostPlatform !== "linux")
      return yield* refuse("Process quiescence verification is unavailable on this platform.");
    const uid = yield* HostProcess.UserId;
    if (uid === undefined)
      return yield* refuse("Could not verify process quiescence: own UID is unavailable.");
    const pids = yield* fileSystem
      .readDirectory("/proc")
      .pipe(Effect.mapError(processInspectionFailed));
    yield* Effect.forEach(
      pids,
      Effect.fnUntraced(function* (pid: string) {
        if (!/^\d+$/u.test(pid)) return;
        const proc = path.join("/proc", pid);
        const info = yield* skipUnavailable(fileSystem.stat(proc));
        if (Option.isNone(info)) return;
        if (Option.isNone(info.value.uid))
          return yield* refuse("Could not verify process quiescence: process UID is unavailable.");
        if (info.value.uid.value !== uid) return;
        const cwd = yield* skipUnavailable(fileSystem.readLink(path.join(proc, "cwd")));
        if (
          Option.isSome(cwd) &&
          isWithinRoot(path, cwd.value.replace(/ \(deleted\)$/u, ""), canonicalRoot)
        ) {
          const comm = (yield* fileSystem
            .readFileString(path.join(proc, "comm"))
            .pipe(Effect.orElseSucceed(() => "")))
            .replace(/\s+/gu, " ")
            .trim()
            .slice(0, 32);
          return yield* refuse(
            `A process or terminal is still in the workspace: pid ${pid}${comm === "" ? "" : ` (${comm})`}.`,
          );
        }
      }),
      { concurrency: 16, discard: true },
    );
  });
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
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const checkWorkspaceProcesses = yield* makeCheckWorkspaceProcesses;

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

  const cleanupMerged: TaskFolders["Service"]["cleanupMerged"] = Effect.fn(
    "TaskFolders.cleanupMerged",
  )(
    function* (input) {
      const { threadId, worktreePath, branch, projectId, record, authorize } = input;
      const initial = yield* store.findContaining(worktreePath);
      const root = initial?.root ?? input.previous?.root ?? worktreePath;
      let observed: Pick<WorktreeCleanupState, "checkouts" | "branches"> | undefined =
        input.previous;
      const kept = (reason: string, paths = [worktreePath]) => {
        const retain = (outcomes: ReadonlyArray<WorktreeCleanupOutcome> = []) => [
          ...outcomes.filter(({ status }) => status !== "kept"),
          ...paths
            .filter(
              (path) => !outcomes.some((entry) => entry.path === path && entry.status !== "kept"),
            )
            .map((path): WorktreeCleanupOutcome => ({ path, status: "kept", reason })),
        ];
        return { checkouts: retain(observed?.checkouts), branches: retain(observed?.branches) };
      };
      const refuse = (detail: string) => new TaskFolderError({ operation: "remove", detail });
      const checkoutPaths = [
        worktreePath,
        ...(initial?.repositories.map(({ worktreePath }) => worktreePath) ?? []),
      ];
      let pending = input.previous?.status === "pending";
      const operation = Effect.gen(function* () {
        yield* authorize;
        const thread = yield* projections.getThreadShell(threadId);
        if (
          thread === null ||
          thread.worktreePath !== worktreePath ||
          thread.branch !== branch ||
          thread.projectId !== projectId
        )
          return kept("The child workspace changed.");
        const previous = thread.worktreeCleanupState;
        pending = previous?.status === "pending";
        observed = previous;
        if (previous?.status === "completed") {
          const replay = (outcome: WorktreeCleanupOutcome): WorktreeCleanupOutcome =>
            outcome.status === "removed" ? { ...outcome, status: "already_removed" } : outcome;
          return {
            checkouts: previous.checkouts.map(replay),
            branches: previous.branches.map(replay),
          };
        }
        if (previous?.status === "pending" && previous.deleteBranch !== input.deleteBranch)
          return kept("Pending cleanup uses a different deleteBranch setting.");
        const folder = yield* store.findContaining(worktreePath);
        if (
          (folder?.root ?? previous?.root ?? worktreePath) !== root ||
          (folder !== null &&
            (folder.projectId !== projectId ||
              folder.projectPath !== worktreePath ||
              folder.repositories.length + 1 !== checkoutPaths.length ||
              folder.repositories.some(
                ({ worktreePath }, i) => worktreePath !== checkoutPaths[i + 1],
              )))
        )
          return kept("The task folder changed.");
        const project = yield* readProject("remove", projectId);
        const canonicalRoot = yield* assertNotStockT3Home(root);
        const managed = managedWorktreesDirectories(
          yield* settings.getSettings,
          config.worktreesDir,
          path,
          yield* HostProcess.HomeDirectory,
        );
        let owned = false;
        for (const directory of managed) {
          const resolved = yield* fileSystem.realPath(directory).pipe(Effect.option);
          if (Option.isNone(resolved) || isFilesystemRoot(resolved.value, path)) continue;
          if (isWithinRoot(path, resolved.value, canonicalRoot))
            return kept("The checkout contains a managed worktrees directory.");
          if (isWithinRoot(path, canonicalRoot, resolved.value)) owned = true;
        }
        if (!owned || (folder !== null && canonicalRoot !== folder.realRoot))
          return kept("The checkout is outside managed worktrees.");

        const lstat = (target: string) =>
          fileSystem.lstat(target).pipe(
            Effect.asSome,
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
          );
        const confined = Effect.fnUntraced(function* (target: string) {
          if (path.resolve(target) !== target || !isWithinRoot(path, target, root)) return false;
          const expected = path.resolve(canonicalRoot, path.relative(root, target));
          const real = yield* assertNotStockT3Home(target);
          if (expected !== real) return false;
          for (let candidate = target; ; candidate = path.dirname(candidate)) {
            const entry = yield* lstat(candidate);
            if (Option.isSome(entry) && entry.value.type !== "Directory") return false;
            if (candidate === root) return true;
          }
        });
        if (!(yield* confined(root)) || !(yield* confined(worktreePath)))
          return kept("The task folder has an unsafe path.");
        const checkBindings = Effect.gen(function* () {
          const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
          for (const binding of bindings) {
            if (
              binding.threadId !== threadId &&
              workspaceRootsOverlap(
                path,
                [canonicalRoot],
                [yield* assertNotStockT3Home(binding.worktreePath)],
              )
            )
              return yield* refuse("Another thread binds this worktree.");
          }
          for (const row of yield* projects.listShells()) {
            if (
              workspaceRootsOverlap(
                path,
                [canonicalRoot],
                [yield* assertNotStockT3Home(row.workspaceRoot)],
              )
            )
              return yield* refuse("The task folder overlaps a project checkout.");
          }
        });
        const checkProcesses = checkWorkspaceProcesses(canonicalRoot);
        yield* checkBindings;
        yield* checkProcesses;

        let state: WorktreeCleanupState = previous ?? {
          status: "pending",
          root,
          deleteBranch: input.deleteBranch,
          checkouts: [],
          branches: [],
        };
        if (state.reconciled === true) {
          if (Option.isSome(yield* lstat(root)))
            return kept("A path appeared at the reconciled task folder.");
          if (folder !== null) yield* store.remove(root);
          yield* record({ ...state, status: "completed" });
          pending = false;
          return { checkouts: state.checkouts, branches: state.branches };
        }

        const command = Effect.fnUntraced(function* (
          cwd: string,
          args: ReadonlyArray<string>,
          allowNonZeroExit = false,
          validateStdoutRecord?: GitVcsDriver.ExecuteGitInput["validateStdoutRecord"],
        ) {
          const result = yield* git.execute({
            ...(validateStdoutRecord ? { validateStdoutRecord } : {}),
            operation: "TaskFolders.cleanupMerged",
            cwd,
            args: [
              "--no-replace-objects",
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "core.fsmonitor=false",
              ...args,
            ],
            env: { GIT_OPTIONAL_LOCKS: "0" },
            allowNonZeroExit,
          });
          if (result.stdoutTruncated || result.stderrTruncated)
            return yield* refuse("Git output was truncated.");
          return result;
        });
        const checkoutList = [
          ...(folder?.repositories ?? []).map((entry) => ({
            ...entry,
            proof: folder?.tracked?.[entry.repositoryPath],
          })),
          ...(folder?.projectIsWorktree === false
            ? []
            : [
                {
                  repositoryPath: folder?.projectRoot ?? project.workspaceRoot,
                  worktreePath,
                  proof: folder?.primary,
                },
              ]),
        ].toSorted((a, b) => depth(b.worktreePath) - depth(a.worktreePath));
        const paths = checkoutList.map((entry) => entry.worktreePath);
        const branchRef = `refs/heads/${branch}`;
        const { worktreeKeepWhen } = resolveWorktreeCleanup(yield* settings.getSettings, projectId);
        const parentId = thread.lineage.parentThreadId;
        const parent = parentId === null ? null : yield* projections.getThreadShell(parentId);
        const parentRef =
          parent === null || parent.branch === null || parent.projectId !== projectId
            ? undefined
            : `refs/heads/${parent.branch}`;
        const refreshed = new Set<string>();
        /**
         * Whether merging `head` into `tip` changes nothing. Patch IDs ignore whitespace and still
         * match a commit that was reverted later, so a patch match alone does not prove the work is
         * there. Attributes and merge defaults are neutralized: a `merge=ours` driver would hide a
         * difference.
         */
        const mergesToNothing = Effect.fnUntraced(function* (
          source: string,
          tip: string,
          head: string,
        ) {
          const emptyTree = yield* command(source, ["hash-object", "-t", "tree", "/dev/null"]);
          const tipTree = yield* command(source, ["rev-parse", "--verify", `${tip}^{tree}`]);
          const merged = yield* command(
            source,
            [
              `--attr-source=${emptyTree.stdout.trim()}`,
              "-c",
              "core.attributesFile=/dev/null",
              "-c",
              "merge.default=text",
              "-c",
              "merge.renormalize=false",
              "merge-tree",
              "--write-tree",
              "--no-messages",
              "--name-only",
              tip,
              head,
            ],
            true,
          );
          return merged.exitCode === 0 && merged.stdout.trim() === tipTree.stdout.trim();
        });
        /**
         * Whether `ref` holds the work at `head`: as an ancestor, commit by commit under other IDs
         * (rebase, cherry-pick), or as one commit with the branch's whole diff (squash merge). Work
         * under other IDs must also still be in the tree at `ref`.
         */
        const holdsWork = Effect.fnUntraced(function* (source: string, ref: string, head: string) {
          const resolved = yield* command(
            source,
            ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
            true,
          );
          if (resolved.exitCode !== 0) return false;
          const tip = resolved.stdout.trim();
          const ancestor = yield* command(source, ["merge-base", "--is-ancestor", head, tip], true);
          if (ancestor.exitCode === 0) return true;
          const mergeBase = yield* command(source, ["merge-base", tip, head], true);
          if (mergeBase.exitCode !== 0) return false;
          const base = mergeBase.stdout.trim();
          const landed = Effect.fnUntraced(function* (commit: string) {
            const { stdout } = yield* command(source, ["cherry", tip, commit]);
            const lines = stdout.split("\n").filter(Boolean);
            return lines.length > 0 && lines.every((line) => line.startsWith("- "));
          });
          // `git cherry` skips merge commits, which can hold work of their own.
          const merges = yield* command(source, [
            "rev-list",
            "--merges",
            "--max-count=1",
            head,
            `^${tip}`,
          ]);
          if (merges.stdout.trim() === "" && (yield* landed(head)))
            return yield* mergesToNothing(source, tip, head);
          const unchanged = yield* command(source, ["diff-tree", "--quiet", base, head], true);
          if (unchanged.exitCode !== 1) return false;
          // An unreferenced commit with the branch's combined diff, for Git to compare and later prune.
          const squashed = yield* command(source, [
            "-c",
            "user.name=Hobotnica",
            "-c",
            "user.email=hobotnica@localhost",
            "commit-tree",
            `${head}^{tree}`,
            "-p",
            base,
            "-m",
            "squash probe",
          ]);
          return (
            (yield* landed(squashed.stdout.trim())) && (yield* mergesToNothing(source, tip, head))
          );
        });
        const integrationRefs = Effect.fnUntraced(function* (
          source: string,
          recorded: string | undefined,
        ) {
          const local = yield* git.currentBranch(source);
          return [
            ...new Set([
              recorded,
              yield* integrationRef(source, branch),
              parentRef,
              local === null ? undefined : `refs/heads/${local}`,
            ]),
          ].filter(
            (ref): ref is string =>
              ref !== undefined &&
              ref.startsWith("refs/") &&
              ref !== branchRef &&
              !(
                ref.startsWith("refs/remotes/") &&
                ref.slice("refs/remotes/".length).replace(/^[^/]+\//u, "") === branch
              ),
          );
        });
        /** Refuses a folder that holds another repository, which Git never reports when ignored. */
        const refuseNestedRepository = Effect.fnUntraced(function* (folder: string) {
          const queue = [folder];
          while (queue.length > 0) {
            const found = yield* Effect.forEach(
              queue.splice(-16),
              (directory) =>
                Effect.tryPromise({
                  try: () => NodeFSP.readdir(directory, { withFileTypes: true }),
                  catch: fail("remove", `Could not inspect ${directory}`),
                }).pipe(Effect.map((entries) => ({ directory, entries }))),
              { concurrency: 16 },
            );
            for (const { directory, entries } of found) {
              const names = new Set(entries.map(({ name }) => name.toLowerCase()));
              if (
                names.has(".git") ||
                (names.has("head") && names.has("objects") && names.has("refs"))
              )
                return yield* refuse(`The checkout contains another repository: ${directory}`);
              for (const entry of entries)
                if (entry.isDirectory()) queue.push(path.join(directory, entry.name));
            }
          }
        });
        /** Refuses an ignored path that removal would delete, unless setup or a build makes it again. */
        const inspectIgnored = Effect.fnUntraced(function* visit(
          target: string,
          ignored: string,
          children: ReadonlyArray<string>,
        ): Effect.fn.Return<void, TaskFolderError | PlatformError.PlatformError> {
          if (children.some((child) => isWithinRoot(path, ignored, child))) return;
          const info = yield* lstat(ignored);
          if (Option.isNone(info)) return;
          const { type } = info.value;
          const relative = path.relative(target, ignored);
          const name = path.basename(ignored);
          const keepsAll = worktreeKeepWhen === "any-local-files";
          if (
            type === "Directory" &&
            (children.some((child) => isWithinRoot(path, child, ignored)) ||
              (relative === ".hobotnica" && !keepsAll))
          ) {
            for (const entry of yield* fileSystem.readDirectory(ignored))
              yield* visit(target, path.join(ignored, entry), children);
            return;
          }
          const generatedFolder = keepsAll
            ? name === "node_modules"
            : GENERATED_DIRECTORIES.has(name) || GENERATED_PATHS.has(relative);
          if (type === "Directory" && generatedFolder)
            return yield* refuseNestedRepository(ignored);
          // Removing a link leaves what it points to.
          if (type === "SymbolicLink" && (generatedFolder || (relative === ".repos" && !keepsAll)))
            return;
          if (type === "File" && !keepsAll && GENERATED_FILE.test(relative)) return;
          return yield* refuse(`The checkout has ignored files: ${ignored}`);
        });
        const inspect = Effect.fnUntraced(function* (entry: (typeof checkoutList)[number]) {
          const { worktreePath: target, repositoryPath: source, proof } = entry;
          if (!(yield* confined(target))) return yield* refuse(`Unsafe checkout path: ${target}`);
          const topLevel = (yield* command(source, [
            "rev-parse",
            "--show-toplevel",
          ])).stdout.replace(/\n$/u, "");
          const realSource = yield* fileSystem.realPath(topLevel);
          if (
            workspaceRootsOverlap(path, [canonicalRoot], [yield* assertNotStockT3Home(realSource)])
          )
            return yield* refuse(`The source repository overlaps the checkout: ${source}`);
          const expected = path.resolve(canonicalRoot, path.relative(root, target));
          const { stdout } = yield* command(source, ["worktree", "list", "--porcelain", "-z"]);
          const registrations = stdout.split("\0\0").map((record) => record.split("\0"));
          if (
            !registrations.some(
              ([line]) => line === `worktree ${realSource}` || line === `worktree ${topLevel}`,
            )
          )
            return yield* refuse(`Git does not recognize the source checkout: ${source}`);
          const common = yield* fileSystem.realPath(yield* commonGitDir(source));
          yield* assertNotStockT3Home(common);
          // An ignored folder can hold another worktree, whose files Git status never reports.
          for (const [line] of registrations) {
            const other = line?.startsWith("worktree ")
              ? line.slice("worktree ".length)
              : undefined;
            if (
              other !== undefined &&
              other !== target &&
              other !== expected &&
              (isWithinRoot(path, other, expected) || isWithinRoot(path, other, target)) &&
              !paths.some(
                (known) =>
                  known === other ||
                  path.resolve(canonicalRoot, path.relative(root, known)) === other,
              ) &&
              Option.isSome(yield* lstat(other))
            )
              return yield* refuse(`The checkout contains another worktree: ${other}`);
          }
          const registered = registrations.filter(
            ([line]) => line === `worktree ${expected}` || line === `worktree ${target}`,
          );
          const priorCheckout = state.checkouts.find((outcome) => outcome.path === target);
          const priorBranch = state.branches.find((outcome) => outcome.path === target);
          const checkoutDone =
            priorCheckout?.status === "removed" || priorCheckout?.status === "already_removed";
          const branchDone =
            priorBranch?.status === "removed" || priorBranch?.status === "already_removed";
          const present = Option.isSome(yield* lstat(target));
          if (checkoutDone && present)
            return yield* refuse(`A path reappeared at a previously removed checkout: ${target}`);
          if (
            registered.length > 1 ||
            registered.some((record) =>
              record.some((line) => line === "locked" || line.startsWith("locked ")),
            )
          )
            return yield* refuse(`Locked or ambiguous worktree: ${target}`);
          if (present) {
            const dotGit = yield* lstat(path.join(target, ".git"));
            const dir = yield* linkedGitDir(entry);
            if (
              Option.isNone(dotGit) ||
              dotGit.value.type !== "File" ||
              dir === null ||
              registered.length !== 1 ||
              !registered[0]!.includes(`branch ${branchRef}`)
            )
              return yield* refuse(`Unrecognized Git worktree: ${target}`);
            const realDir = yield* fileSystem.realPath(dir);
            yield* assertNotStockT3Home(realDir);
            if (
              path.dirname(realDir) !== path.join(common, "worktrees") ||
              (yield* fileSystem.lstat(dir)).type !== "Directory"
            )
              return yield* refuse(`Unrecognized Git administrative path: ${dir}`);
            const backPointer = yield* fileSystem.readFileString(path.join(realDir, "gitdir"));
            if (
              path.resolve(realDir, backPointer.trimEnd()) !== path.join(expected, ".git") &&
              path.resolve(realDir, backPointer.trimEnd()) !== path.join(target, ".git")
            )
              return yield* refuse(`Git administrative pointer does not match ${target}.`);
            for (const name of yield* fileSystem.readDirectory(realDir)) {
              // With rerere enabled, Git leaves an empty MERGE_RR even after a clean commit.
              if (name === "MERGE_RR") {
                const record = yield* fileSystem.lstat(path.join(realDir, name));
                if (record.type === "File" && record.size === 0n) continue;
              }
              if (
                name.endsWith(".lock") ||
                /^(?:MERGE_|REBASE_|CHERRY_PICK_|REVERT_|BISECT_|rebase-|sequencer|AUTO_MERGE|SQUASH_MSG)/u.test(
                  name,
                )
              )
                return yield* refuse(`A Git operation is in progress at ${target}.`);
            }
            yield* command(target, ["ls-files", "-v", "--stage", "-z"], false, (record) =>
              /^H (?:100644|100755|120000) (?:[0-9a-f]{40}|[0-9a-f]{64}) 0\t[\s\S]/u.test(record)
                ? null
                : `The checkout has submodules, unmerged or hidden index entries: ${target}`,
            );
            const children = paths.filter(
              (child) => child !== target && isWithinRoot(path, child, target),
            );
            const ignored: Array<string> = [];
            yield* command(
              target,
              [
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--ignore-submodules=none",
                "--untracked-files=all",
                "--ignored=matching",
              ],
              false,
              (record) => {
                if (record.startsWith("!! ")) {
                  ignored.push(path.resolve(target, record.slice(3)));
                  return null;
                }
                if (record.startsWith("?? ")) {
                  const changed = path.resolve(target, record.slice(3));
                  if (children.some((child) => isWithinRoot(path, changed, child))) return null;
                }
                return `The checkout has local or untracked files: ${target}`;
              },
            );
            for (const record of ignored) yield* inspectIgnored(target, record, children);
          } else if (registered.length !== 0) {
            return yield* refuse(`The missing checkout still has a Git registration: ${target}`);
          }
          const tip = yield* command(
            source,
            ["show-ref", "--verify", "--quiet", "--", branchRef],
            true,
          );
          if (tip.exitCode !== 0 && tip.exitCode !== 1)
            return yield* refuse(`Git could not read the branch ref in ${source}.`);
          if (branchDone) {
            if (tip.exitCode === 0)
              return yield* refuse(`A branch reappeared after cleanup removed it: ${branchRef}`);
            return { ...entry, present: false, oid: undefined };
          }
          const oid =
            tip.exitCode === 0
              ? (yield* command(source, [
                  "rev-parse",
                  "--verify",
                  `${branchRef}^{commit}`,
                ])).stdout.trim()
              : undefined;
          if (
            present ||
            (oid !== undefined &&
              state.deleteBranch &&
              proof?.deletionIntentOid === undefined &&
              state.checkoutPathsToRemove?.includes(target) === true)
          ) {
            const refs = yield* integrationRefs(source, proof?.integrationRef);
            if (refs.length === 0)
              return yield* refuse(`No independent integration ref for ${target}.`);
            const head = present
              ? (yield* command(target, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim()
              : oid;
            if (head === undefined || oid !== head)
              return yield* refuse(`The checkout tip is not integrated: ${target}`);
            const integrated = Effect.gen(function* () {
              for (const ref of refs) if (yield* holdsWork(source, ref, head)) return true;
              return false;
            });
            let merged = yield* integrated;
            if (!merged && !refreshed.has(source)) {
              refreshed.add(source);
              yield* refreshIntegrationRef(source);
              merged = yield* integrated;
            }
            if (!merged) return yield* refuse(`The checkout tip is not integrated: ${target}`);
          }
          return { ...entry, present, oid };
        });
        const layoutOnly = Effect.fnUntraced(function* inspectLayout(
          target: string,
        ): Effect.fn.Return<boolean, PlatformError.PlatformError> {
          if (paths.includes(target)) return true;
          const info = yield* lstat(target);
          if (Option.isNone(info)) return true;
          if (info.value.type === "SymbolicLink") {
            if (folder === null) return false;
            const original = path.resolve(folder.anchor, path.relative(root, target));
            return (
              path.resolve(path.dirname(target), yield* fileSystem.readLink(target)) === original
            );
          }
          if (info.value.type !== "Directory") return false;
          for (const name of yield* fileSystem.readDirectory(target)) {
            if (!(yield* inspectLayout(path.join(target, name)))) return false;
          }
          return true;
        });
        if (!(yield* layoutOnly(root)))
          return kept("The task folder contains files outside its recorded checkouts.", paths);
        const inspection = yield* Effect.result(Effect.forEach(checkoutList, inspect));
        if (inspection._tag === "Failure") {
          const reason = failureDetail(inspection.failure);
          return state.checkouts.some((outcome) => outcome.status !== "kept") ||
            state.branches.some((outcome) => outcome.status !== "kept")
            ? {
                checkouts: [...state.checkouts],
                branches: [...state.branches],
                reconciliationReason: reason,
              }
            : kept(reason, paths);
        }
        yield* authorize;
        yield* checkBindings;
        yield* checkProcesses;
        // Keep the store record through every Git step, including interrupted or failed removals.
        state = {
          ...state,
          checkoutPathsToRemove:
            state.checkoutPathsToRemove ??
            inspection.success
              .filter(({ present }) => present)
              .map(({ worktreePath }) => worktreePath),
        };
        yield* record(state);
        pending = true;
        const checkouts: WorktreeCleanupOutcome[] = [...state.checkouts];
        const branches: WorktreeCleanupOutcome[] = [...state.branches];
        for (const target of paths) {
          if (!checkouts.some((outcome) => outcome.path === target))
            checkouts.push({
              path: target,
              status: "kept",
              reason: "Checkout removal is pending.",
            });
          if (!branches.some((outcome) => outcome.path === target))
            branches.push({ path: target, status: "kept", reason: "Checkout removal is pending." });
        }
        const update = (outcomes: WorktreeCleanupOutcome[], outcome: WorktreeCleanupOutcome) => {
          const index = outcomes.findIndex((previous) => previous.path === outcome.path);
          if (index === -1) outcomes.push(outcome);
          else outcomes[index] = outcome;
        };
        observed = { checkouts, branches };
        let recordedFolder = folder;
        for (const entry of inspection.success) {
          yield* authorize;
          yield* checkBindings;
          yield* checkProcesses;
          const { worktreePath: target, repositoryPath: source, present, oid, proof } = entry;
          const priorCheckout = checkouts.find((outcome) => outcome.path === target);
          const priorBranch = branches.find((outcome) => outcome.path === target);
          const checkoutDone =
            priorCheckout?.status === "removed" || priorCheckout?.status === "already_removed";
          const branchDone =
            priorBranch?.status === "removed" || priorBranch?.status === "already_removed";
          if (checkoutDone) {
            if (Option.isSome(yield* lstat(target)))
              return {
                checkouts,
                branches,
                reconciliationReason: `A path reappeared at a previously removed checkout: ${target}`,
              };
          } else {
            const mutation = yield* Effect.result(
              Effect.gen(function* () {
                if (present) {
                  const rechecked = yield* inspect(entry);
                  if (!rechecked.present || rechecked.oid !== oid)
                    return yield* refuse("The checkout changed during cleanup.");
                  yield* command(source, ["worktree", "remove", "--", target]);
                }
              }),
            );
            if (mutation._tag === "Failure") {
              update(checkouts, {
                path: target,
                status: present && Option.isNone(yield* lstat(target)) ? "removed" : "kept",
                reason: failureDetail(mutation.failure),
              });
              update(branches, {
                path: target,
                status: "kept",
                reason: "Checkout removal failed.",
              });
              yield* record({ ...state, checkouts: [...checkouts], branches: [...branches] });
              return { checkouts, branches };
            }
            update(checkouts, { path: target, status: present ? "removed" : "already_removed" });
            yield* record({ ...state, checkouts: [...checkouts], branches: [...branches] });
          }
          if (branchDone) {
            const recheckTip = yield* command(
              source,
              ["show-ref", "--verify", "--quiet", "--", branchRef],
              true,
            );
            if (recheckTip.exitCode === 0)
              return {
                checkouts,
                branches,
                reconciliationReason: `A branch reappeared after cleanup removed it: ${branchRef}`,
              };
            if (recheckTip.exitCode !== 1)
              return {
                checkouts,
                branches,
                reconciliationReason: `Git could not read the branch ref in ${source}.`,
              };
            continue;
          }
          const ownedRemoval = state.checkoutPathsToRemove?.includes(target) === true;
          const outcome = yield* Effect.gen(function* () {
            const retain = (reason: string): WorktreeCleanupOutcome => ({
              path: target,
              status: "kept",
              reason,
            });
            if (!state.deleteBranch) return retain("Branch deletion was not requested.");
            if (recordedFolder === null || proof?.createdBranch?.name !== branch)
              return retain("No branch creation proof.");
            if (!ownedRemoval) return retain("Checkout was already absent before cleanup.");
            if (oid === undefined) return { path: target, status: "already_removed" as const };
            // Even the same OID may be a new branch after a crash between Git and the receipt.
            if (proof.deletionIntentOid !== undefined)
              return retain("Branch exists after an interrupted deletion attempt.");
            if (
              (yield* command(
                source,
                ["merge-base", "--is-ancestor", proof.createdBranch.oid, oid],
                true,
              )).exitCode !== 0
            )
              return retain("Branch tip does not descend from its recorded creation commit.");
            const listed = yield* command(source, ["worktree", "list", "--porcelain", "-z"]);
            if (listed.stdout.split("\0").includes(`branch ${branchRef}`))
              return retain("Branch is checked out elsewhere.");
            const { threads, archivedThreads } = yield* projections.getShellSnapshot();
            if (
              [...threads, ...archivedThreads].some(
                (other) => other.id !== threadId && other.branch === branch,
              )
            )
              return retain("Another thread uses this branch name.");
            const intent = { ...proof, deletionIntentOid: oid };
            recordedFolder =
              target === recordedFolder.projectPath
                ? { ...recordedFolder, primary: intent }
                : { ...recordedFolder, tracked: { ...recordedFolder.tracked, [source]: intent } };
            yield* store.put(recordedFolder);
            const deleted = yield* command(
              source,
              ["update-ref", "--no-deref", "-d", branchRef, oid],
              true,
            );
            if (deleted.exitCode !== 0)
              return retain(
                `Git update-ref compare-and-delete failed for ${branchRef}: ${deleted.stderr.trim() || deleted.exitCode}`,
              );
            yield* git.invalidateRefs(source);
            return { path: target, status: "removed" as const };
          }).pipe(
            Effect.catch((cause) =>
              Effect.succeed({
                path: target,
                status: "kept" as const,
                reason: failureDetail(cause),
              }),
            ),
          );
          update(branches, outcome);
          yield* record({ ...state, checkouts: [...checkouts], branches: [...branches] });
        }
        if (folder !== null && (!(yield* layoutOnly(root)) || !(yield* removeLinks(root)))) {
          yield* record({ ...state, checkouts, branches });
          return { checkouts, branches, reconciliationReason: "Task folder still contains files." };
        }
        const reconciled = { ...state, checkouts, branches, reconciled: true };
        yield* record(reconciled);
        if (folder !== null) yield* store.remove(root);
        yield* record({ ...reconciled, status: "completed" });
        pending = false;
        return { checkouts, branches };
      });
      const result = yield* tryWorkspaceCleanupReservation(
        fileSystem,
        path,
        [root, ...checkoutPaths],
        Effect.forEach(checkoutPaths, (target) =>
          canonicalWorkspacePath(fileSystem, path, target),
        ).pipe(Effect.flatMap((directories) => tryWorkspaceLeases(directories, operation))),
      ).pipe(
        Effect.catch((cause) => {
          const reason = cause._tag === "WorkspaceBusyError" ? "busy" : failureDetail(cause);
          return Effect.succeed(
            observed === undefined || observed.checkouts.length === 0
              ? kept(reason, checkoutPaths)
              : {
                  checkouts: observed.checkouts,
                  branches: observed.branches,
                  reconciliationReason: reason,
                },
          );
        }),
      );
      return pending ? { ...result, reconciliationPending: true as const } : result;
    },
    Effect.mapError(fail("remove", "Could not read cleanup state")),
  );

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

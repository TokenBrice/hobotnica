import {
  isRuntimeModeAbove,
  linkOriginIsFenced,
  managedPolicyDeniedMessage,
  type OrchestrationV2LinkOrigin,
  type ProjectId,
  type ProjectTrackedFolder,
  type ProviderInteractionMode,
  type RuntimeMode,
  TASK_FOLDER_DEFAULT_REPOSITORIES_MAX,
  type TaskFolder,
  TaskFolderError,
  type TaskFolderRepository,
  type ThreadId,
  type WorktreeCleanupOutcome,
  type WorktreeCleanupState,
  type WorktreeMcpCleanupResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type WorkspaceLayoutCommandsResult,
  type WorktreeLayoutCommandKind,
  PROJECT_FILE_NAMES,
} from "@hobotnica/contracts";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";
import {
  flattenTemporaryWorktreeBranchName,
  projectFolderId,
  isTemporaryWorktreeBranch,
} from "@hobotnica/shared/git";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { windowsSystem32Path } from "@hobotnica/shared/windowsSystem";
import * as KeyedLock from "@hobotnica/shared/KeyedLock";
import { parseProjectFile } from "@hobotnica/shared/projectFile";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  removeEmptyDirectory,
  type RemoveEmptyDirectoryError,
} from "../vcs/removeEmptyDirectory.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { isWithinRoot } from "./KnownWorkspaces.ts";
import * as LayoutCommandApprovals from "./LayoutCommandApprovals.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import { projectFolders, parseGitmodulesPaths } from "./WorkspaceFolders.ts";
import {
  canonicalWorkspacePath,
  taskFolderWorkspaceRoots,
  tryWorkspaceCleanupReservation,
  tryWorkspaceLeases,
  workspaceRootsOverlap,
  withFreshLayoutReservation,
  withWorkspaceLease,
} from "./workspaceLease.ts";
import { assertNotStockT3Home } from "@hobotnica/shared/devHome";

// Each worktree is a checkout: enough at once to finish four repositories together, few enough
// to leave Git's server-wide process slots to running threads.
const REPOSITORY_CONCURRENCY = 4;
const LAYOUT_COMMAND_TIMEOUT_MS = 600_000;
const BRANCH_NAME_ATTEMPTS = 50;

/** What a new task folder will hold, decided before anything is created. */
export interface TaskFolderPlan {
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly projectIsRepository: boolean;
  readonly anchor: string;
  /** The tracked Git folders that get a worktree. */
  readonly repositories: ReadonlyArray<ProjectTrackedFolder>;
  /** Every tracked Git folder. None is linked into a plain project folder: a link is the original. */
  readonly trackedRepositories: ReadonlyArray<string>;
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
     * Null when the project tracks no Git folder: its worktree is then a single checkout, made as
     * it always was. Omitted `repositories` selects every tracked Git folder up to
     * `TASK_FOLDER_DEFAULT_REPOSITORIES_MAX`, and none beyond that.
     */
    readonly plan: (input: {
      readonly forceTaskFolder?: boolean;
      readonly projectId: ProjectId;
      readonly repositories?: ReadonlyArray<{ readonly path: string }> | undefined;
    }) => Effect.Effect<TaskFolderPlan | null, TaskFolderError>;
    /**
     * Creates the folder and every worktree on one branch name, which is `branch` unless a
     * selected repository already has it. A failure removes what this call created.
     */
    readonly create: (input: {
      readonly plan: TaskFolderPlan;
      readonly branch: string;
      readonly reservationPath?: string;
      /** Where the project folder's branch starts; unused when it is not a repository. */
      readonly projectStart: {
        readonly refName: string;
        readonly baseRefName: string;
        readonly pinnedCommit?: string;
      };
      /**
       * The branch the thread starts from. A repository that has it starts there; one that does
       * not starts from its own default branch.
       */
      readonly baseBranch?: string | undefined;
      readonly startFromOrigin: boolean;
      /**
       * Whether the project's own layout command may run for whoever asks. A project that
       * declares one gets no worktree without it: the default layout is not what it asked for.
       */
      readonly projectCommands: ProjectCommandsNow;
      readonly projectProgress?: GitVcsDriver.CreateWorktreeProgress;
      /** As soon as the folder is recorded, so a cancelled caller knows what to remove. */
      readonly onClaimed?: (taskFolder: TaskFolder, branch: string) => Effect.Effect<void>;
      readonly onRepository?: (progress: {
        readonly name: string;
        readonly done: number;
        readonly total: number;
      }) => Effect.Effect<void>;
    }) => Effect.Effect<
      {
        readonly taskFolder: TaskFolder;
        readonly branch: string;
        readonly createdBranchIn: ReadonlyMap<string, string>;
        /** The project's own command made the checkouts, from whatever start it chose. */
        readonly laidOutByProject: boolean;
        /** A repository's worktree starts from the commit just fetched from its remote. */
        readonly repositoriesStartedFromOrigin: boolean;
      },
      TaskFolderError
    >;
    /**
     * The worktree an existing thread asks for in its project folder: a task folder with the
     * default repositories when the project there tracks Git folders. Null otherwise, and for a
     * request that names its path or checks out an existing branch, which stay a single worktree.
     */
    readonly createForProjectFolder: (
      input: VcsCreateWorktreeInput,
      options: { readonly projectCommands: ProjectCommandsNow },
    ) => Effect.Effect<VcsCreateWorktreeResult | null, TaskFolderError>;
    /**
     * Gives a tracked Git folder its worktree in a thread's task folder, on the thread's branch.
     * `startFromOrigin` defaults to the project's setting for new worktrees.
     */
    readonly addRepository: (input: {
      readonly threadId: ThreadId;
      readonly folderId: string;
      readonly authorize?: Effect.Effect<void, TaskFolderError>;
      readonly startFromOrigin?: boolean | undefined;
    }) => Effect.Effect<TaskFolder, TaskFolderError>;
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
     * Removes repository worktrees, then the project folder, then the links and the folder.
     * `inspect` may keep a checkout, with the reason to report, or allow forcing it; without it
     * every checkout is removed with `force`. `forget` drops the record, shrinking it to what was
     * kept; otherwise the record stays so the folder can be restored when its thread resumes.
     */
    readonly remove: (input: {
      readonly root: string;
      readonly force: boolean;
      readonly forget: boolean;
      /** Anything but permitted leaves the project's teardown command out. */
      readonly projectCommands: ProjectCommandsNow;
      readonly deleteBranch?: string | undefined;
      /** The initial branch commit in each repository where this attempt created it. */
      readonly deleteBranchIn?: ReadonlyMap<string, string> | undefined;
      readonly inspect?: (
        checkout: TaskFolderCheckout,
      ) => Effect.Effect<{ readonly keep: string | null; readonly force: boolean }>;
    }) => Effect.Effect<TaskFolderRemoval, TaskFolderError>;
    /**
     * Removes the task folder `path` is the root or the project folder of, for good. False when
     * it is neither, and a failure naming what could not be removed.
     */
    readonly removeIfTaskFolder: (input: {
      readonly path: string;
      readonly force: boolean;
      readonly projectCommands: ProjectCommandsNow;
    }) => Effect.Effect<boolean, TaskFolderError>;
    /** Renames the branch in every checkout to one name free in all of them. */
    readonly renameBranch: (input: {
      readonly root: string;
      readonly oldBranch: string;
      readonly newBranch: string;
      readonly exactName?: boolean;
    }) => Effect.Effect<{ readonly branch: string }, TaskFolderError>;
    /**
     * Puts back whatever is missing; `recreate` checks a branch out again at a path. When the
     * project's layout command may not run, every missing checkout comes back plain.
     */
    readonly restore: <E>(input: {
      readonly taskFolder: TaskFolder;
      readonly projectCommands: ProjectCommandsNow;
      /** The thread's branch, for a project that lays its folder out with its own command. */
      readonly branch: string;
      readonly recreate: (checkout: TaskFolderCheckout) => Effect.Effect<void, E>;
    }) => Effect.Effect<void, TaskFolderError | E>;
    /** The project's layout commands as its `hobotnica.json` (or `t3.json`) holds them now, and whether each is approved. */
    readonly layoutCommands: (
      projectId: ProjectId,
    ) => Effect.Effect<WorkspaceLayoutCommandsResult, TaskFolderError>;
  }
>()("hobotnica/workspace/TaskFolders") {}

const isTaskFolderError = Schema.is(TaskFolderError);

/**
 * A caller's answer for who asked. Whether a person approved the command's text and whether
 * policy allows it are not the caller's to answer: this service checks both at every run.
 */
export type ProjectCommands = "permitted" | "request-not-permitted" | "agent-below-full-access";

/**
 * The answer as a caller hands it over: settled when it cannot change while the request lasts,
 * or one to ask again each time a command's turn comes, as for a thread whose modes can change.
 */
export type ProjectCommandsNow = ProjectCommands | Effect.Effect<ProjectCommands>;

/**
 * A layout command is the project owner's own code. A link paired below full access grants T3's
 * tools only (see `mcp/linkOrigin.ts`), so work it started never runs one.
 */
export const projectCommandsForLink = (
  origin: OrchestrationV2LinkOrigin | undefined,
): ProjectCommands =>
  origin === undefined || !linkOriginIsFenced(origin) ? "permitted" : "request-not-permitted";

/**
 * For a worktree an agent asked for. Below Full access the agent's own commands wait for a
 * person, so the project's do not run for it either, approved or not. `maxRuntimeMode` is the
 * administrator's limit: a thread recorded above it starts no work in that mode, so it is not in
 * Full access here whatever it records.
 */
export const projectCommandsForAgent = (
  origin: OrchestrationV2LinkOrigin | undefined,
  modes: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
  maxRuntimeMode: RuntimeMode | undefined,
): ProjectCommands => {
  const link = projectCommandsForLink(origin);
  if (link !== "permitted") return link;
  return modes.runtimeMode === "full-access" &&
    !isRuntimeModeAbove(modes.runtimeMode, maxRuntimeMode) &&
    modes.interactionMode === "default"
    ? "permitted"
    : "agent-below-full-access";
};

/** Only `layoutCommand` makes one, so nothing runs that was not checked there. */
const cleared: unique symbol = Symbol("t3/workspace/TaskFolders/cleared");
interface ClearedLayoutCommand {
  readonly [cleared]: true;
  readonly text: string;
  /** The same check again, for the moment the command's turn comes. */
  readonly recheck: Effect.Effect<
    { readonly command: ClearedLayoutCommand } | { readonly refusal: string } | null
  >;
}

const layoutRefusedDetail = (refusal: string) =>
  `This project lays out its worktrees with its own command (worktreeLayout in ${PROJECT_FILE_NAMES.join(" or ")}), ${refusal}`;

const failureDetail = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "detail" in cause &&
  typeof cause.detail === "string"
    ? cause.detail
    : cause instanceof Error
      ? cause.message
      : String(cause);

/** The deepest folder that holds every one of `folders`, or null when they share none. */
export const commonAncestor = (path: Path.Path, folders: ReadonlyArray<string>) => {
  let ancestor = folders[0]!;
  for (const folder of folders.slice(1)) {
    while (!isWithinRoot(path, folder, ancestor)) {
      const parent = path.dirname(ancestor);
      // Two Windows drives meet nowhere, and a drive root is its own parent.
      if (parent === ancestor) return null;
      ancestor = parent;
    }
  }
  return ancestor;
};

/**
 * The folder a task folder mirrors: the deepest one holding the project and every tracked
 * repository that shares a root with it. The rest are `unreachable` and cannot be laid out.
 */
export const layoutAnchor = (
  path: Path.Path,
  projectRoot: string,
  repositories: ReadonlyArray<string>,
) => {
  let anchor = projectRoot;
  const unreachable: string[] = [];
  for (const repository of repositories) {
    const shared = commonAncestor(path, [anchor, repository]);
    if (shared === null) unreachable.push(repository);
    else anchor = shared;
  }
  return { anchor, unreachable };
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* TaskFolderStore.TaskFolderStore;
  const processes = yield* VcsProcess.VcsProcess;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const onWindows = yield* HostProcess.isWindows;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const approvals = yield* LayoutCommandApprovals.LayoutCommandApprovals;
  const layoutCommandsOffBy: string | undefined = undefined;
  const fullAccessOff: string | undefined = undefined;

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

  const trackedFolders = (project: {
    readonly workspaceRoot: string;
    readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  }) =>
    projectFolders(project).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // The repository that pins a submodule owns its checkout: Git, a hook or a setup script puts it
  // in that repository's worktree, so it never gets one of its own here.
  const isSubmodule = Effect.fnUntraced(function* (folder: string) {
    for (let owner = path.dirname(folder); ; owner = path.dirname(owner)) {
      const dotGit = path.join(owner, ".git");
      const gitEntry = yield* fileSystem.lstat(dotGit).pipe(
        Effect.asSome,
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      );
      if (
        Option.isSome(gitEntry) &&
        (gitEntry.value.type !== "Directory" ||
          (yield* fileSystem.readDirectory(dotGit)).length > 0)
      ) {
        const relative = path.relative(owner, folder).split(path.sep).join("/");
        const index = yield* gitDriver.execute({
          operation: "TaskFolders.isSubmodule",
          cwd: owner,
          args: ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", relative],
        });
        if (index.stdoutTruncated || index.stderrTruncated)
          return yield* new TaskFolderError({
            operation: "read",
            detail: "Git index output was truncated during submodule inspection.",
          });
        if (
          index.stdout
            .split("\0")
            .some(
              (line) =>
                line.startsWith("160000 ") && line.slice(line.indexOf("\t") + 1) === relative,
            )
        )
          return true;
        const declared = yield* fileSystem
          .readFileString(path.join(owner, ".gitmodules"))
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
        return parseGitmodulesPaths(declared).includes(relative);
      }
      if (owner === path.dirname(owner)) return false;
    }
  });
  const fail =
    (operation: TaskFolderError["operation"], prefix: string) =>
    (cause: unknown): TaskFolderError =>
      new TaskFolderError({ operation, detail: `${prefix}: ${failureDetail(cause)}`, cause });

  // A project that lays its own thread folder out says so in hobotnica.json (or t3.json).
  const projectFile = Effect.fnUntraced(function* (projectRoot: string) {
    for (const fileName of PROJECT_FILE_NAMES) {
      const contents = yield* fileSystem
        .readFileString(path.join(projectRoot, fileName))
        .pipe(Effect.option);
      if (Option.isSome(contents)) return parseProjectFile(contents.value);
    }
    return null;
  });
  const worktreeLayout = (projectRoot: string) =>
    projectFile(projectRoot).pipe(Effect.map((config) => config?.worktreeLayout ?? null));
  /**
   * The project's command for `kind` as its file holds it now: cleared to run, or the reason it
   * stays unrun, worded to end a sentence about the command. Null when the project declares none.
   * The text checked is the text run, so a file that changes in between changes nothing.
   * Untraced: every caller is a traced operation, and its span covers these reads.
   */
  const layoutCommand: (
    project: { readonly projectId: ProjectId; readonly projectRoot: string },
    kind: WorktreeLayoutCommandKind,
    projectCommands: ProjectCommandsNow,
  ) => ClearedLayoutCommand["recheck"] = Effect.fnUntraced(
    function* (project, kind, projectCommands) {
      const text = (yield* worktreeLayout(project.projectRoot))?.[kind];
      if (text === undefined) return null;
      const refuse = (refusal: string) => ({ refusal }) as const;
      const asked = typeof projectCommands === "string" ? projectCommands : yield* projectCommands;
      if (asked === "request-not-permitted")
        return refuse("which this request is not permitted to run.");
      if (asked === "agent-below-full-access")
        return refuse(
          `which an agent can only have run from a thread in Full access. ${
            fullAccessOff === undefined
              ? "Switch the calling thread to Full access, or start the worktree thread yourself."
              : `${fullAccessOff} Start the worktree thread yourself.`
          }`,
        );
      if (layoutCommandsOffBy !== undefined)
        return refuse(
          `and ${managedPolicyDeniedMessage(layoutCommandsOffBy, "project worktree layout commands")}`,
        );
      const approved = yield* (
        approvals
          .isApproved({ projectId: project.projectId, kind, command: text })
          // An approval that cannot be read is not one.
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(cause.detail, { cause }).pipe(Effect.as(false)),
            ),
          )
      );
      if (!approved)
        return refuse(
          "which nobody has approved as it is written now. Review and approve it in the web or desktop app, under Worktree layout in the project's settings or when starting a worktree thread there.",
        );
      const command: ClearedLayoutCommand = {
        [cleared]: true,
        text,
        recheck: Effect.suspend(() => layoutCommand(project, kind, projectCommands)),
      };
      return { command } as const;
    },
  );
  // One at a time per project: the commands share the project folder, and its workspace files.
  const layoutLocks = yield* KeyedLock.make<string>();
  const runLayoutCommand = (
    operation: TaskFolderError["operation"],
    command: ClearedLayoutCommand,
    taskFolder: Pick<TaskFolder, "root" | "projectRoot" | "projectPath">,
    branch: string,
    baseBranch: string | undefined,
    repositories: ReadonlyArray<string>,
    /**
     * What the caller does once the command's turn has come, before the check below. It answers
     * with what to note when the command is cleared to start, or null when the command is no
     * longer wanted: it is then left unrun.
     */
    inItsTurn: Effect.Effect<(() => void) | null, TaskFolderError> = Effect.succeed(() => {}),
  ) =>
    layoutLocks.withLock(
      taskFolder.projectRoot,
      Effect.gen(function* () {
        const noteStart = yield* inItsTurn;
        if (noteStart === null) return null;
        // The wait for a turn can be long: who asked, the file and the approval are read again
        // once it comes, and only the text that passes then is run. Nothing else comes between
        // this check and the command's start, so no other work can outlast what it read.
        const now = yield* command.recheck;
        if (now === null || !("command" in now) || now.command.text !== command.text) {
          return yield* new TaskFolderError({
            operation,
            detail: layoutRefusedDetail(
              now !== null && "refusal" in now
                ? now.refusal
                : "which changed while this request waited for its turn. Try again.",
            ),
          });
        }
        noteStart();
        return yield* processes
          .run({
            operation: "TaskFolders.worktreeLayout",
            command: onWindows ? windowsSystem32Path(hostEnvironment, "cmd.exe") : "sh",
            args: onWindows ? ["/d", "/s", "/c", now.command.text] : ["-c", now.command.text],
            cwd: taskFolder.projectRoot,
            env: {
              ...hostEnvironment,
              // A `GIT_DIR` the server inherited would point the command's Git at another repository.
              ...VcsProcess.unsetInheritedRepositoryEnv(hostEnvironment, hostPlatform),
              HOBOTNICA_PROJECT_ROOT: taskFolder.projectRoot,
              HOBOTNICA_WORKTREE_ROOT: taskFolder.root,
              HOBOTNICA_WORKTREE_PROJECT_PATH: taskFolder.projectPath,
              HOBOTNICA_WORKTREE_BRANCH: branch,
              HOBOTNICA_WORKTREE_BASE: baseBranch ?? "",
              HOBOTNICA_WORKTREE_REPOSITORIES: repositories.join("\n"),
            },
            timeoutMs: LAYOUT_COMMAND_TIMEOUT_MS,
          })
          .pipe(Effect.mapError(fail(operation, "The project's worktree layout command failed")));
      }),
    );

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
      return yield* gitDriver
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

  // What a layout command leaves must be a checkout this service can later remove, restore and
  // rename: a worktree linked to the repository, on the thread's branch. Null when it is.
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
      (yield* real(path.dirname(registered))) === (yield* real(checkout.worktreePath))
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
    const project = yield* readProject("plan", input.projectId);
    const projectRoot = path.resolve(project.workspaceRoot);
    const projectIsRepository =
      (yield* isRepository(projectRoot)) ||
      (input.forceTaskFolder === true &&
        (yield* gitDriver
          .execute({
            operation: "TaskFolders.plan",
            cwd: projectRoot,
            args: ["rev-parse", "--is-inside-work-tree"],
          })
          .pipe(
            Effect.map(({ stdout }) => stdout.trim() === "true"),
            Effect.orElseSucceed(() => false),
          )));
    const classified = yield* Effect.forEach(
      yield* trackedFolders(project),
      (folder) => {
        const folderPath = path.resolve(folder.path);
        return Effect.gen(function* () {
          const git = yield* isRepository(folderPath);
          return {
            name: folder.name,
            path: folderPath,
            git,
            submodule: git && (yield* isSubmodule(folderPath)),
          };
        }).pipe(Effect.mapError(fail("plan", "Could not inspect tracked repository")));
      },
      { concurrency: 8 },
    );
    const tracked = classified.filter(
      (folder) => folder.git && !folder.submodule && folder.path !== projectRoot,
    );
    // A project that lays its own thread folder out gets one even with nothing else to check out.
    // An explicit choice still goes through the checks below, so it is refused, not dropped.
    if (
      !(input.forceTaskFolder === true && projectIsRepository) &&
      tracked.length === 0 &&
      (input.repositories ?? []).length === 0 &&
      (yield* worktreeLayout(projectRoot)) === null
    )
      return null;
    // A repository on another Windows drive has no place in the folder; only choosing it fails.
    const { anchor, unreachable } = layoutAnchor(
      path,
      projectRoot,
      tracked.map((folder) => folder.path),
    );
    const reachable = tracked.filter((folder) => !unreachable.includes(folder.path));
    let repositories: ReadonlyArray<ProjectTrackedFolder>;
    if (input.repositories === undefined) {
      repositories = reachable.length <= TASK_FOLDER_DEFAULT_REPOSITORIES_MAX ? reachable : [];
    } else {
      const selected = new Map<string, ProjectTrackedFolder>();
      for (const requested of input.repositories) {
        const requestedPath = path.resolve(requested.path);
        const folder = classified.find((candidate) => candidate.path === requestedPath);
        // A submodule comes with its repository's worktree; clients cannot tell one apart.
        if (folder?.submodule === true) continue;
        if (folder === undefined || !folder.git || folder.path === projectRoot) {
          return yield* new TaskFolderError({
            operation: "plan",
            detail:
              folder === undefined
                ? `"${requested.path}" is not a tracked folder of project "${project.title}".`
                : `"${requested.path}" is not a Git repository, so it cannot get a worktree.`,
          });
        }
        if (unreachable.includes(folder.path)) {
          return yield* new TaskFolderError({
            operation: "plan",
            detail: `"${folder.path}" shares no common root with the project folder ${projectRoot}, so the two cannot be laid out in one worktree folder.`,
          });
        }
        selected.set(folder.path, folder);
      }
      repositories = [...selected.values()];
    }
    // A repository with no commit yet has nothing to branch from, so it is left out.
    repositories = yield* Effect.filter(
      repositories,
      (folder) =>
        git.hasCommit({ cwd: folder.path, refName: "HEAD" }).pipe(Effect.orElseSucceed(() => true)),
      { concurrency: REPOSITORY_CONCURRENCY },
    );
    return {
      projectId: project.projectId,
      projectRoot,
      projectIsRepository,
      anchor,
      repositories: repositories.map(({ name, path: folderPath }) => ({ name, path: folderPath })),
      trackedRepositories: reachable.map((folder) => folder.path),
    };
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
    const remoteDefault =
      remote === null ? null : yield* gitDriver.resolveDefaultBranchName(cwd, remote);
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

  const checkoutProof = (ref: string | undefined, name: string, oid: string | undefined) => ({
    ...(ref === undefined ? {} : { integrationRef: ref }),
    ...(oid === undefined ? {} : { createdBranch: { name, oid } }),
  });

  /**
   * Where a repository's branch starts: `baseBranch` when the repository has it, else its
   * default branch. The remote commit of either when starting from origin.
   */
  const repositoryStart = Effect.fn("TaskFolders.repositoryStart")(function* (
    cwd: string,
    startFromOrigin: boolean,
    baseBranch?: string,
  ) {
    // Clients send `HEAD` when no base was chosen; as a name it would match `origin/HEAD`.
    const wanted = baseBranch?.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
    const defaultBranch =
      wanted !== undefined &&
      wanted !== "" &&
      wanted !== "HEAD" &&
      ((yield* git.hasCommit({ cwd, refName: `refs/heads/${wanted}` })) ||
        (yield* git.hasCommit({ cwd, refName: `refs/remotes/origin/${wanted}` })))
        ? wanted
        : ((yield* gitDriver.resolveDefaultBranchName(cwd, "origin")) ??
          (yield* git.currentBranch(cwd)));
    let baseRef = "HEAD";
    if (defaultBranch !== null) {
      if (yield* git.hasCommit({ cwd, refName: `refs/heads/${defaultBranch}` }))
        baseRef = defaultBranch;
      else if (yield* git.hasCommit({ cwd, refName: `refs/remotes/origin/${defaultBranch}` }))
        baseRef = `origin/${defaultBranch}`;
    }
    const remoteBase =
      startFromOrigin && baseRef !== "HEAD"
        ? yield* git.fetchWorktreeBaseCommit({ cwd, refName: baseRef })
        : null;
    return remoteBase === null
      ? { refName: baseRef, baseRefName: baseRef }
      : { refName: remoteBase.commitSha, baseRefName: `refs/remotes/${remoteBase.remoteRefName}` };
  });

  /**
   * Stands in for a folder that is not a repository: every entry links to the original, so
   * nothing is copied, except the folders that lead to a tracked repository, which are real so a
   * worktree can sit in them.
   */
  const linkFolder: (
    source: string,
    target: string,
    trackedRepositories: ReadonlyArray<string>,
    skip?: string,
  ) => Effect.Effect<void, PlatformError.PlatformError> = Effect.fnUntraced(
    function* (source, target, trackedRepositories, skip) {
      yield* fileSystem.makeDirectory(target, { recursive: true });
      for (const name of yield* fileSystem.readDirectory(source)) {
        const entry = path.join(source, name);
        const link = path.join(target, name);
        if (name === ".git" || name === skip || trackedRepositories.includes(entry)) continue;
        if (yield* exists(link)) continue;
        if (trackedRepositories.some((repository) => isWithinRoot(path, repository, entry))) {
          yield* linkFolder(entry, link, trackedRepositories);
        } else {
          yield* fileSystem.symlink(entry, link);
        }
      }
    },
  );

  /**
   * Makes room for a worktree at `relative` inside a linked folder: a link on the way becomes a
   * real folder linking its other entries. Anything there that this service did not link stays.
   */
  const openLinkedPath = Effect.fnUntraced(function* (
    source: string,
    target: string,
    relative: string,
    replaced: Array<{ target: string; link: string }>,
  ) {
    const segments = relative.split(path.sep);
    for (const [index, segment] of segments.entries()) {
      source = path.join(source, segment);
      target = path.join(target, segment);
      const last = index === segments.length - 1;
      const link = yield* fileSystem.readLink(target).pipe(Effect.option);
      if (Option.isSome(link)) {
        if (path.resolve(path.dirname(target), link.value) !== source) return false;
        yield* fileSystem.remove(target);
        replaced.push({ target, link: link.value });
        if (!last) yield* linkFolder(source, target, [], segments[index + 1]);
      } else if (!last) {
        yield* fileSystem.makeDirectory(target, { recursive: true });
      }
    }
    return true;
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

  const worktreesDirectory = Effect.fn("TaskFolders.worktreesDirectory")(function* (
    operation?: "remove" | "add-repository",
  ) {
    const { worktreesDirectory: configured } = yield* operation === undefined
      ? settings.getSettings.pipe(Effect.orElseSucceed(() => ({ worktreesDirectory: "" })))
      : settings.getSettings.pipe(
          Effect.mapError(fail(operation, "Could not resolve the managed worktree directory")),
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
          "The worktree location must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.",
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
    const worktrees = yield* gitDriver.execute({
      operation: "TaskFolders.deleteOwnedBranch.listWorktrees",
      cwd,
      args: ["worktree", "list", "--porcelain", "-z"],
    });
    if (worktrees.stdoutTruncated || worktrees.stdout.split("\0").includes(`branch ${ref}`)) return;
    yield* gitDriver.execute({
      operation: "TaskFolders.deleteOwnedBranch",
      cwd,
      args: ["update-ref", "--no-deref", "-d", ref, expectedCommit],
    });
    yield* gitDriver.invalidateRefs(cwd);
  });

  // Folders whose creation ended before the project's layout command started, while their
  // record is still there: a later removal has nothing of the project's to tear down either.
  const neverLaidOut = new Set<string>();

  const removeLocked = Effect.fn("TaskFolders.remove")(function* (
    taskFolder: TaskFolder,
    input: Omit<Parameters<TaskFolders["Service"]["remove"]>[0], "root">,
    /** False when the folder's layout command never started: nothing to tear down. */
    laidOut = !neverLaidOut.has(taskFolder.root),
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
    // The project's own teardown goes first; what it leaves is removed below as usual. Only when
    // every checkout may go: the command cannot be told which ones to keep.
    const layout = laidOut
      ? yield* layoutCommand(taskFolder, "remove", input.projectCommands)
      : null;
    if (layout !== null && "refusal" in layout) {
      yield* Effect.logInfo("The project's worktree layout remove command was left out", {
        root: taskFolder.root,
        reason: layout.refusal,
      });
    } else if (layout !== null) {
      const checkouts = [
        ...taskFolder.repositories,
        ...(taskFolder.projectIsWorktree
          ? [{ worktreePath: taskFolder.projectPath, repositoryPath: taskFolder.projectRoot }]
          : []),
      ];
      const allGo = Effect.gen(function* () {
        for (const checkout of checkouts) {
          if (!(yield* exists(checkout.worktreePath))) continue;
          if ((yield* verdict(checkout)).keep !== null) return false;
        }
        return true;
      });
      if (yield* allGo) {
        yield* runLayoutCommand(
          "remove",
          layout.command,
          taskFolder,
          input.deleteBranch ?? "",
          undefined,
          taskFolder.repositories.map((repository) => repository.repositoryPath),
          // The wait for a turn can be long: a checkout that gained work during it is looked at
          // again, and the command stays unrun when one is now kept.
          Effect.suspend(() => {
            verdicts.clear();
            return Effect.map(allGo, (go) => (go ? () => {} : null));
          }),
        ).pipe(Effect.ignoreCause({ log: true }));
        // The command took its time: what it left is looked at again before it is removed.
        verdicts.clear();
      }
    }
    const removeOne = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
      const expectedCommit = input.deleteBranchIn?.get(checkout.repositoryPath);
      const deleteOwned =
        input.deleteBranch === undefined || expectedCommit === undefined
          ? Effect.void
          : deleteOwnedBranch(checkout.repositoryPath, input.deleteBranch, expectedCommit).pipe(
              Effect.ignoreCause({ log: true }),
            );
      if (!(yield* exists(checkout.worktreePath))) {
        yield* git
          .pruneWorktrees({ cwd: checkout.repositoryPath })
          .pipe(Effect.ignoreCause({ log: true }));
        yield* deleteOwned;
        return true;
      }
      const { keep, force } = yield* verdict(checkout);
      if (keep !== null) {
        kept.push({ path: checkout.worktreePath, reason: keep });
        return false;
      }
      return yield* removeCheckout(
        checkout,
        force,
        input.deleteBranchIn === undefined ? input.deleteBranch : undefined,
      ).pipe(
        Effect.andThen(deleteOwned),
        Effect.as(true),
        Effect.tap(() => Effect.sync(() => removed.push(checkout.worktreePath))),
        Effect.catch((cause) =>
          Effect.sync(() => {
            kept.push({ path: checkout.worktreePath, reason: failureDetail(cause) });
            return false;
          }),
        ),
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
        neverLaidOut.delete(taskFolder.root);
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
  // The same lease storage cleanup and file rewind take: the thread's worktree path.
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
    return yield* git.createWorktree(input, {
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

  const createRepositoryWorktree = Effect.fnUntraced(function* (
    taskFolder: TaskFolder,
    repository: ProjectTrackedFolder,
    branch: string,
    startFromOrigin: boolean,
    baseBranch: string | undefined,
    createdBranchIn: Map<string, string>,
    resumeReservedBranch: boolean,
  ) {
    const worktreePath = mapped(taskFolder, repository.path);
    // The project's own checkout (a post-checkout hook, say) already provided this repository.
    // A link counts even to an empty folder: Git would write the worktree through it.
    if (
      Option.isSome(yield* fileSystem.readLink(worktreePath).pipe(Effect.option)) ||
      (yield* occupied(worktreePath))
    )
      return null;
    yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
    const start = yield* repositoryStart(repository.path, startFromOrigin, baseBranch);
    yield* createOwnedWorktree(
      {
        cwd: repository.path,
        refName: start.refName,
        newRefName: branch,
        baseRefName: start.baseRefName,
        path: worktreePath,
      },
      createdBranchIn,
      undefined,
      resumeReservedBranch,
    );
    return {
      repository: {
        repositoryPath: repository.path,
        worktreePath,
        name: repository.name,
      } satisfies TaskFolderRepository,
      fromOrigin: start.refName !== start.baseRefName,
    };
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
          reservation.reservedBranch == null ||
          (reservation.reservedBranch !== input.branch &&
            (!reservation.reservedBranch.startsWith(`${input.branch}-`) ||
              !/^\d+$/u.test(reservation.reservedBranch.slice(input.branch.length + 1)))) ||
          Option.isSome(yield* fileSystem.readLink(reservation.root).pipe(Effect.option)))
      )
        return yield* conflict;
      const listFailed = fail("create", "Could not list branches");
      const names = yield* branchNames(
        taskPlan.repositories.map((repository) => repository.path),
      ).pipe(Effect.mapError(listFailed));
      const projectNames = taskPlan.projectIsRepository
        ? yield* git.listLocalBranchNames(taskPlan.projectRoot).pipe(Effect.mapError(listFailed))
        : [];
      // A temporary name nests under its prefix, which a repository may hold as a branch.
      const requested =
        reservationPath === undefined &&
        isTemporaryWorktreeBranch(input.branch) &&
        [...names, projectNames].some((list) =>
          list.some((existing) => input.branch.startsWith(`${existing}/`)),
        )
          ? flattenTemporaryWorktreeBranchName(input.branch)
          : input.branch;
      // A name the project folder already has is Git's to refuse, as for a single worktree.
      const branch =
        reservation?.reservedBranch ??
        (projectNames.some((existing) => collides(existing, requested))
          ? requested
          : yield* freeBranchName("create", requested, [...names, projectNames]));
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
        projectIsWorktree: taskPlan.projectIsRepository,
        repositories: [],
        ...(reservationPath === undefined ? {} : { reservedBranch: branch }),
      } satisfies TaskFolder & { readonly reservedBranch?: string };
      const created: TaskFolderRepository[] = [];
      let repositoriesStartedFromOrigin = false;
      const trackedProofs = new Map(Object.entries(reservation?.tracked ?? {}));
      let primary = reservation?.primary;
      const current = (): TaskFolderStore.StoredTaskFolder => ({
        ...empty,
        repositories: [...created],
        ...(primary === undefined ? {} : { primary }),
        tracked: Object.fromEntries(trackedProofs),
      });
      const checkedOutFrom = [
        ...(taskPlan.projectIsRepository ? [taskPlan.projectRoot] : []),
        ...taskPlan.trackedRepositories,
      ];
      let layoutStarted = false;
      const createdBranchIn = new Map<string, string>();
      return yield* Effect.gen(function* () {
        // Record ownership before mkdir or Git can leave filesystem state behind.
        if (reservationPath !== undefined && reservation === null) yield* store.put(empty);
        yield* fileSystem.makeDirectory(root, { recursive: true });
        const verifyCheckout = Effect.fnUntraced(function* (checkout: TaskFolderCheckout) {
          const actual = yield* canonicalWorkspacePath(fileSystem, path, checkout.worktreePath);
          const canonicalRoot = yield* fileSystem.realPath(root);
          const expected = path.resolve(canonicalRoot, path.relative(root, checkout.worktreePath));
          if (
            path.relative(expected, actual) !== "" ||
            Option.isSome(yield* fileSystem.readLink(checkout.worktreePath).pipe(Effect.option))
          )
            return yield* conflict;
          if (!(yield* occupied(checkout.worktreePath))) return false;
          if ((yield* unadoptable(checkout, branch)) !== null) return yield* conflict;
          return true;
        });
        const projectCheckout = {
          repositoryPath: taskPlan.projectRoot,
          worktreePath: empty.projectPath,
        };
        const recoveredProject =
          reservation !== null &&
          taskPlan.projectIsRepository &&
          (yield* verifyCheckout(projectCheckout));
        if (recoveredProject && input.projectStart.pinnedCommit !== undefined) {
          const { commitSha } = yield* gitDriver.resolveCommit({
            cwd: empty.projectPath,
            revision: "HEAD",
          });
          if (commitSha !== input.projectStart.pinnedCommit) return yield* conflict;
        }
        const recoveredRepositories = new Map<string, TaskFolderRepository>();
        if (reservation !== null) {
          for (const { path: repositoryPath, name } of taskPlan.repositories) {
            const checkout = { repositoryPath, worktreePath: mapped(empty, repositoryPath) };
            if (yield* verifyCheckout(checkout)) {
              recoveredRepositories.set(repositoryPath, { ...checkout, name });
            }
          }
        }
        if (reservation === null) {
          if (reservationPath === undefined) yield* store.put(empty);
          if (input.onClaimed !== undefined) yield* input.onClaimed(empty, branch);
        }
        const layout = yield* layoutCommand(taskPlan, "create", input.projectCommands);
        if (layout !== null && "refusal" in layout) {
          return yield* new TaskFolderError({
            operation: "create",
            detail: layoutRefusedDetail(layout.refusal),
          });
        }
        if (layout !== null) {
          if (reservation !== null && (yield* occupied(empty.root))) {
            if (
              (taskPlan.projectIsRepository && !recoveredProject) ||
              recoveredRepositories.size !== taskPlan.repositories.length ||
              !(yield* exists(empty.projectPath))
            )
              return yield* conflict;
            const taskFolder = { ...current(), repositories: [...recoveredRepositories.values()] };
            yield* store.put(taskFolder);
            return {
              taskFolder: publicFolder(taskFolder),
              branch,
              createdBranchIn,
              laidOutByProject: true,
              repositoriesStartedFromOrigin: false,
            };
          }
          const ran = yield* Effect.exit(
            runLayoutCommand(
              "create",
              layout.command,
              empty,
              branch,
              input.projectStart.pinnedCommit ?? input.baseBranch,
              taskPlan.repositories.map((repository) => repository.path),
              Effect.succeed(() => {
                layoutStarted = true;
              }),
            ),
          );
          // Whatever the command checked out where a repository belongs is the thread's. Adopted
          // even when the command failed, so the rollback removes it instead of leaking it.
          const refused: string[] = [];
          for (const repositoryPath of taskPlan.trackedRepositories) {
            const checkout = { repositoryPath, worktreePath: mapped(empty, repositoryPath) };
            if (!(yield* isRepository(checkout.worktreePath))) continue;
            const reason = yield* unadoptable(checkout, branch);
            if (reason === null) created.push({ ...checkout, name: path.basename(repositoryPath) });
            else refused.push(reason);
          }
          if (Exit.isFailure(ran)) return yield* Effect.failCause(ran.cause);
          if (!(yield* exists(empty.projectPath))) {
            return yield* new TaskFolderError({
              operation: "create",
              detail: `The project's worktree layout command left no folder at ${empty.projectPath}.`,
            });
          }
          if (taskPlan.projectIsRepository && (yield* isRepository(empty.projectPath))) {
            const reason = yield* unadoptable(
              { repositoryPath: taskPlan.projectRoot, worktreePath: empty.projectPath },
              branch,
            );
            if (reason !== null) refused.push(reason);
          }
          if (refused.length > 0) {
            return yield* new TaskFolderError({
              operation: "create",
              detail: `The project's worktree layout command must make each checkout with git worktree add on the thread's branch: ${refused.join("; ")}.`,
            });
          }
          if (taskPlan.projectIsRepository && input.projectStart.pinnedCommit !== undefined) {
            const checkedOut = yield* gitDriver
              .resolveCommit({ cwd: empty.projectPath, revision: "HEAD" })
              .pipe(Effect.option);
            if (Option.getOrUndefined(checkedOut)?.commitSha !== input.projectStart.pinnedCommit) {
              return yield* new TaskFolderError({
                operation: "create",
                detail: `The project's worktree layout command must check out the pinned commit ${input.projectStart.pinnedCommit}.`,
              });
            }
          }
          const projectIsWorktree =
            taskPlan.projectIsRepository && (yield* isRepository(empty.projectPath));
          if (
            reservationPath !== undefined &&
            ((taskPlan.projectIsRepository && !projectIsWorktree) ||
              taskPlan.repositories.some(
                ({ path }) => !created.some(({ repositoryPath }) => repositoryPath === path),
              ))
          ) {
            return yield* conflict;
          }
          const taskFolder: TaskFolder = { ...current(), projectIsWorktree };
          yield* store.put(taskFolder);
          return {
            taskFolder: publicFolder(taskFolder),
            branch,
            createdBranchIn,
            laidOutByProject: true,
            repositoriesStartedFromOrigin: false,
          };
        }
        if (taskPlan.projectIsRepository) {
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
              input.projectProgress,
              reservation !== null,
            );
            primary = checkoutProof(ref, branch, createdBranchIn.get(taskPlan.projectRoot));
            yield* store.put(current());
          }
        } else {
          yield* linkFolder(taskPlan.projectRoot, empty.projectPath, taskPlan.trackedRepositories);
        }
        let finished = 0;
        // Whatever the project put at a skipped path also stands for the repositories inside it.
        const skipped: string[] = [];
        // A repository inside another waits for the one that holds it.
        const levels = Map.groupBy(
          taskPlan.repositories,
          (repository) =>
            taskPlan.repositories.filter(
              (other) =>
                other.path !== repository.path && isWithinRoot(path, repository.path, other.path),
            ).length,
        );
        for (const level of [...levels.keys()].toSorted((left, right) => left - right)) {
          // Every checkout runs to its end: one stopped halfway is registered in its repository
          // without being known here, so nothing would remove it.
          const exits = yield* Effect.forEach(
            levels.get(level)!,
            (repository) =>
              Effect.gen(function* () {
                const recovered = recoveredRepositories.get(repository.path);
                if (recovered !== undefined) return { repository: recovered, fromOrigin: false };
                if (skipped.some((outer) => isWithinRoot(path, repository.path, outer)))
                  return null;
                const ref = yield* integrationRef(repository.path, branch);
                const made = yield* createRepositoryWorktree(
                  empty,
                  repository,
                  branch,
                  input.startFromOrigin,
                  input.baseBranch,
                  createdBranchIn,
                  reservation !== null,
                );
                if (made !== null)
                  trackedProofs.set(
                    repository.path,
                    checkoutProof(ref, branch, createdBranchIn.get(repository.path)),
                  );
                return made;
              }).pipe(
                Effect.tap((worktree) =>
                  Effect.suspend(() => {
                    finished += 1;
                    if (worktree === null) skipped.push(repository.path);
                    else {
                      created.push(worktree.repository);
                      repositoriesStartedFromOrigin ||= worktree.fromOrigin;
                    }
                    return (
                      input.onRepository?.({
                        name: repository.name,
                        done: finished,
                        total: taskPlan.repositories.length,
                      }) ?? Effect.void
                    );
                  }),
                ),
                Effect.mapError(fail("create", `Could not create the ${repository.name} worktree`)),
                Effect.exit,
              ),
            { concurrency: REPOSITORY_CONCURRENCY },
          ).pipe(Effect.uninterruptible);
          const failed = exits.find(Exit.isFailure);
          yield* store.put(current());
          if (failed !== undefined) return yield* Effect.failCause(failed.cause);
        }
        if (reservationPath !== undefined && created.length !== taskPlan.repositories.length)
          return yield* conflict;
        const taskFolder = current();
        yield* store.put(taskFolder);
        return {
          taskFolder: publicFolder(taskFolder),
          branch,
          createdBranchIn,
          laidOutByProject: false,
          repositoriesStartedFromOrigin,
        };
      }).pipe(
        Effect.onError(() =>
          reservation !== null
            ? Effect.void
            : // Recorded first: a checkout the rollback cannot remove must still be known afterwards.
              Effect.sync(() => {
                // So is whether the layout command started, for whoever removes what stays recorded.
                if (!layoutStarted) neverLaidOut.add(root);
              }).pipe(
                Effect.andThen(store.put(current())),
                Effect.ignoreCause({ log: true }),
                Effect.andThen(
                  removeLocked(
                    current(),
                    {
                      force: true,
                      forget: true,
                      deleteBranch: branch,
                      deleteBranchIn: new Map(),
                      projectCommands: input.projectCommands,
                    },
                    layoutStarted,
                  ),
                ),
                Effect.tap(({ kept }) =>
                  kept.length === 0
                    ? Effect.void
                    : Effect.logWarning("A failed task folder was not fully removed", {
                        root,
                        kept,
                      }),
                ),
                Effect.ignoreCause({ log: true }),
                // A checkout the layout command made and this service refused was deleted as files.
                Effect.andThen(
                  Effect.forEach(
                    checkedOutFrom,
                    (cwd) => git.pruneWorktrees({ cwd }).pipe(Effect.ignoreCause({ log: true })),
                    { concurrency: REPOSITORY_CONCURRENCY, discard: true },
                  ),
                ),
                // Delete each branch once, after clearing any leftover worktree registration.
                Effect.andThen(
                  Effect.forEach(
                    createdBranchIn,
                    ([cwd, commit]) => deleteOwnedBranch(cwd, branch, commit).pipe(Effect.ignore),
                    { concurrency: REPOSITORY_CONCURRENCY, discard: true },
                  ),
                ),
              ),
        ),
        Effect.mapError((cause) =>
          isTaskFolderError(cause)
            ? cause
            : fail("create", "Could not create the worktrees")(cause),
        ),
      );
    },
  );

  /** The project's setting for where new worktrees start. */
  const startsFromOrigin = (operation: TaskFolderError["operation"], projectId: ProjectId) =>
    settings.getSettings.pipe(
      Effect.mapError(fail(operation, "Could not read settings")),
      Effect.map(
        (current) =>
          resolveProjectSettings(current, projectId).settings.newWorktreesStartFromOrigin,
      ),
    );

  const createForProjectFolder: TaskFolders["Service"]["createForProjectFolder"] = Effect.fn(
    "TaskFolders.createForProjectFolder",
  )(function* (input, { projectCommands }) {
    if (input.path !== null || input.newRefName === undefined) return null;
    const project = yield* projects
      .findActiveByWorkspaceRoot(input.cwd)
      .pipe(Effect.mapError(fail("plan", "Could not read the project")));
    if (Option.isNone(project)) return null;
    const { projectId } = project.value;
    const taskPlan = yield* plan({ projectId });
    if (taskPlan === null) return null;
    const { taskFolder, branch } = yield* create({
      plan: taskPlan,
      branch: input.newRefName,
      projectStart: { refName: input.refName, baseRefName: input.baseRefName ?? input.refName },
      baseBranch: input.baseRefName ?? input.refName,
      startFromOrigin: yield* startsFromOrigin("create", projectId),
      projectCommands,
    });
    return { worktree: { path: taskFolder.projectPath, refName: branch } };
  });

  const addRepository: TaskFolders["Service"]["addRepository"] = Effect.fn(
    "TaskFolders.addRepository",
  )(function* (input) {
    const refuse = (detail: string) => new TaskFolderError({ operation: "add-repository", detail });
    const read = Effect.gen(function* () {
      const thread = yield* projections
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(fail("add-repository", "Could not read the thread")));
      if (
        thread === null ||
        thread.worktreePath === null ||
        thread.branch === null ||
        thread.worktreeCleanupState !== undefined
      )
        return yield* refuse("This thread has no available task folder.");
      const taskFolder = yield* requireTaskFolder("add-repository", thread.worktreePath);
      return { thread, taskFolder, roots: taskFolderWorkspaceRoots(taskFolder) };
    });
    return yield* withFreshLayoutReservation(fileSystem, path, read, ({ taskFolder }) =>
      locked(
        taskFolder,
        Effect.gen(function* () {
          const { thread, taskFolder: liveFolder } = yield* read;
          if (
            liveFolder.root !== taskFolder.root ||
            thread.projectId !== taskFolder.projectId ||
            thread.worktreePath !== taskFolder.projectPath
          )
            return yield* refuse("The thread's task folder changed.");
          if (thread.activeRunId != null || thread.activityRunStatus != null)
            return yield* refuse(
              "Wait for the active turn to finish before attaching a repository.",
            );
          const recordedBranch = thread.branch!;
          const checkedOut = taskFolder.projectIsWorktree
            ? taskFolder.projectPath
            : taskFolder.repositories[0]?.worktreePath;
          const branch =
            (checkedOut === undefined ? null : yield* git.currentBranch(checkedOut)) ??
            recordedBranch;
          yield* input.authorize ?? Effect.void;
          const project = yield* readProject("add-repository", taskFolder.projectId);
          const folder = project.trackedFolders.find(
            (candidate) =>
              candidate.discovered !== true &&
              projectFolderId(taskFolder.projectId, candidate.path) === input.folderId,
          );
          if (folder === undefined)
            return yield* refuse("Choose an explicitly registered folder from this project.");
          const repositoryPath = path.resolve(folder.path);
          const realAnchor = yield* fileSystem.realPath(taskFolder.anchor);
          const realRepository = yield* fileSystem.realPath(repositoryPath);
          if (
            !isWithinRoot(path, repositoryPath, taskFolder.anchor) ||
            realRepository !==
              path.resolve(realAnchor, path.relative(taskFolder.anchor, repositoryPath)) ||
            (yield* fileSystem.lstat(repositoryPath)).type !== "Directory"
          )
            return yield* refuse(
              `${folder.name} lies outside the task folder's layout anchor or uses a symlink.`,
            );
          yield* assertNotStockT3Home(repositoryPath);
          if (repositoryPath === taskFolder.projectRoot || !(yield* isRepository(repositoryPath)))
            return yield* refuse(`${folder.name} is not an eligible Git repository.`);
          yield* assertNotStockT3Home(
            yield* fileSystem.realPath(yield* commonGitDir(repositoryPath)),
          );
          if (!(yield* git.hasCommit({ cwd: repositoryPath, refName: "HEAD" })))
            return yield* refuse(`${folder.name} has no commit.`);
          if (yield* isSubmodule(repositoryPath))
            return yield* refuse(`${folder.name} is a submodule, so it comes with its repository.`);
          if (taskFolder.repositories.some((entry) => entry.repositoryPath === repositoryPath))
            return yield* refuse(`${folder.name} already has a worktree in this thread.`);
          if ((yield* git.listLocalBranchNames(repositoryPath)).includes(branch))
            return yield* refuse(`${folder.name} already has a local branch named ${branch}.`);
          const startFromOrigin =
            input.startFromOrigin ?? (yield* startsFromOrigin("add-repository", thread.projectId));
          const ref = yield* integrationRef(repositoryPath, branch);
          const start = yield* repositoryStart(repositoryPath, startFromOrigin);
          const worktreePath = mapped(taskFolder, repositoryPath);
          yield* assertNotStockT3Home(worktreePath);
          const sourceRoot = (yield* gitDriver.execute({
            operation: "TaskFolders.addRepository",
            cwd: repositoryPath,
            args: ["rev-parse", "--show-toplevel"],
          })).stdout.trimEnd();
          if (sourceRoot !== realRepository)
            return yield* refuse("The registered folder is not the root of its Git checkout.");
          const managed = yield* fileSystem.realPath(yield* worktreesDirectory("add-repository"));
          const realRoot = yield* fileSystem.realPath(taskFolder.root);
          if (
            realRoot === managed ||
            !isWithinRoot(path, realRoot, managed) ||
            (yield* fileSystem.lstat(taskFolder.root)).type !== "Directory"
          )
            return yield* refuse("The task folder is outside managed worktrees.");
          const { thread: latest } = yield* read;
          if (
            latest.worktreePath !== thread.worktreePath ||
            latest.branch !== recordedBranch ||
            latest.activeRunId != null ||
            latest.activityRunStatus != null
          )
            return yield* refuse(
              "Wait for the active turn to finish before attaching a repository.",
            );
          yield* input.authorize ?? Effect.void;
          const canonicalProject = yield* fileSystem.realPath(taskFolder.projectPath);
          if (
            canonicalProject !==
            path.resolve(realRoot, path.relative(taskFolder.root, taskFolder.projectPath))
          )
            return yield* refuse("The task project path uses a symlink.");
          const insideLinkedProject =
            !taskFolder.projectIsWorktree &&
            isWithinRoot(path, repositoryPath, taskFolder.projectRoot) &&
            repositoryPath !== taskFolder.projectRoot;
          const replaced: Array<{ target: string; link: string }> = [];
          const relink = Effect.gen(function* () {
            const first = replaced[0];
            if (first === undefined || !(yield* holdsOnlyLinks(first.target))) return;
            if (yield* removeLinks(first.target))
              yield* fileSystem.symlink(first.link, first.target);
          }).pipe(Effect.ignoreCause({ log: true }));
          const created = new Map<string, string>();
          const rollback = Effect.gen(function* () {
            const oid = created.get(repositoryPath);
            if (
              oid !== undefined &&
              (yield* unadoptable({ repositoryPath, worktreePath }, branch)) === null
            ) {
              yield* removeCheckout({ repositoryPath, worktreePath }, false, undefined);
            }
            if (oid !== undefined) yield* deleteOwnedBranch(repositoryPath, branch, oid);
          }).pipe(Effect.ensuring(relink), Effect.ignoreCause({ log: true }));
          const updated = yield* Effect.gen(function* () {
            const opened =
              !insideLinkedProject ||
              (yield* openLinkedPath(
                taskFolder.projectRoot,
                taskFolder.projectPath,
                path.relative(taskFolder.projectRoot, repositoryPath),
                replaced,
              ));
            if (!opened || (yield* occupied(worktreePath)))
              return yield* refuse(
                `${worktreePath} already holds files, so no worktree can go there.`,
              );
            const expected = path.resolve(realRoot, path.relative(taskFolder.root, worktreePath));
            if (
              (yield* assertNotStockT3Home(worktreePath)) !== expected ||
              !isWithinRoot(path, expected, realRoot) ||
              expected === realRoot
            )
              return yield* refuse("The target worktree path is outside the task folder.");
            yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
            yield* createOwnedWorktree(
              {
                cwd: repositoryPath,
                refName: start.refName,
                newRefName: branch,
                baseRefName: start.baseRefName,
                path: worktreePath,
              },
              created,
            );
            const updated: TaskFolderStore.StoredTaskFolder = {
              ...liveFolder,
              repositories: [
                ...liveFolder.repositories,
                { repositoryPath, worktreePath, name: folder.name },
              ],
              tracked: {
                ...liveFolder.tracked,
                [repositoryPath]: checkoutProof(ref, branch, created.get(repositoryPath)),
              },
            };
            yield* store.put(updated);
            return updated;
          }).pipe(
            Effect.onError(() => rollback),
            Effect.uninterruptible,
          );
          return publicFolder(updated);
        }),
      ),
    ).pipe(
      Effect.mapError((cause) =>
        isTaskFolderError(cause)
          ? cause
          : fail("add-repository", "Could not attach the repository")(cause),
      ),
    );
  });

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
        const managedRoot = yield* fileSystem.realPath(yield* worktreesDirectory("remove"));
        const canonicalRoot = yield* assertNotStockT3Home(root);
        if (
          canonicalRoot === managedRoot ||
          !isWithinRoot(path, canonicalRoot, managedRoot) ||
          (folder !== null && canonicalRoot !== folder.realRoot)
        )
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
        const processInspectionFailed = fail("remove", "Could not verify process quiescence");
        const ignoreVanished = <A>(effect: Effect.Effect<A, PlatformError.PlatformError>) =>
          effect.pipe(
            Effect.asSome,
            Effect.catchIf(
              (error) =>
                error.reason._tag === "NotFound" ||
                (typeof error.reason.cause === "object" &&
                  error.reason.cause !== null &&
                  "code" in error.reason.cause &&
                  error.reason.cause.code === "ESRCH"),
              () => Effect.succeedNone,
            ),
            Effect.mapError(processInspectionFailed),
          );
        const checkProcesses = Effect.gen(function* () {
          if (hostPlatform !== "linux")
            return yield* refuse(
              "Process quiescence verification is unavailable on this platform.",
            );
          const uid = yield* HostProcess.UserId;
          if (uid === undefined)
            return yield* refuse("Could not verify process quiescence: own UID is unavailable.");
          const pids = yield* fileSystem
            .readDirectory("/proc")
            .pipe(Effect.mapError(processInspectionFailed));
          for (const pid of pids) {
            if (!/^\d+$/u.test(pid)) continue;
            const proc = path.join("/proc", pid);
            const info = yield* ignoreVanished(fileSystem.stat(proc));
            if (Option.isNone(info)) continue;
            if (Option.isNone(info.value.uid))
              return yield* refuse(
                "Could not verify process quiescence: process UID is unavailable.",
              );
            if (info.value.uid.value !== uid) continue;
            const cwd = yield* ignoreVanished(fileSystem.readLink(path.join(proc, "cwd")));
            if (
              Option.isSome(cwd) &&
              isWithinRoot(path, cwd.value.replace(/ \(deleted\)$/u, ""), canonicalRoot)
            )
              return yield* refuse("A process or terminal is still in the workspace.");
          }
        });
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
        ) {
          const result = yield* gitDriver.execute({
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
        const inspect = Effect.fnUntraced(function* (entry: (typeof checkoutList)[number]) {
          const { worktreePath: target, repositoryPath: source, proof } = entry;
          if (!(yield* confined(target))) return yield* refuse(`Unsafe checkout path: ${target}`);
          const realSource = yield* fileSystem.realPath(source);
          if (
            workspaceRootsOverlap(path, [canonicalRoot], [yield* assertNotStockT3Home(realSource)])
          )
            return yield* refuse(`The source repository overlaps the checkout: ${source}`);
          const expected = path.resolve(canonicalRoot, path.relative(root, target));
          const { stdout } = yield* command(source, ["worktree", "list", "--porcelain", "-z"]);
          const registrations = stdout.split("\0\0").map((record) => record.split("\0"));
          if (
            !registrations.some(
              ([line]) => line === `worktree ${realSource}` || line === `worktree ${source}`,
            )
          )
            return yield* refuse(`Git does not recognize the source checkout: ${source}`);
          const common = yield* fileSystem.realPath(yield* commonGitDir(source));
          yield* assertNotStockT3Home(common);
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
            const operations = yield* fileSystem.readDirectory(realDir);
            if (
              operations.some(
                (name) =>
                  name.endsWith(".lock") ||
                  /^(?:MERGE_|REBASE_|CHERRY_PICK_|REVERT_|BISECT_|rebase-|sequencer|AUTO_MERGE|SQUASH_MSG)/u.test(
                    name,
                  ),
              )
            )
              return yield* refuse(`A Git operation is in progress at ${target}.`);
            const index = yield* command(target, ["ls-files", "-v", "--stage", "-z"]);
            if (
              index.stdout.split("\0").some((line) => line !== "" && !/^H (?!160000 )/u.test(line))
            )
              return yield* refuse(
                `The checkout has submodules, unmerged or hidden index entries: ${target}`,
              );
            const status = yield* command(target, [
              "status",
              "--porcelain=v1",
              "-z",
              "--no-renames",
              "--ignore-submodules=none",
              "--untracked-files=all",
              "--ignored",
            ]);
            const children = paths.filter(
              (child) => child !== target && isWithinRoot(path, child, target),
            );
            if (
              status.stdout.split("\0").some((line) => {
                if (line === "") return false;
                if (!line.startsWith("?? ") && !line.startsWith("!! ")) return true;
                const changed = path.resolve(target, line.slice(3));
                return !children.some((child) => isWithinRoot(path, changed, child));
              })
            )
              return yield* refuse(
                `The checkout has local, untracked, or ignored files: ${target}`,
              );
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
              state.checkoutPathsToRemove?.includes(target) === true)
          ) {
            const ref = proof?.integrationRef ?? (yield* integrationRef(source, branch));
            if (
              ref === undefined ||
              !ref.startsWith("refs/") ||
              ref === branchRef ||
              (ref.startsWith("refs/remotes/") &&
                ref.slice("refs/remotes/".length).replace(/^[^/]+\//u, "") === branch)
            )
              return yield* refuse(`No independent integration ref for ${target}.`);
            const integrated = yield* command(source, ["rev-parse", "--verify", `${ref}^{commit}`]);
            const head = present
              ? (yield* command(target, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim()
              : oid;
            if (
              head === undefined ||
              oid !== head ||
              (yield* command(
                source,
                ["merge-base", "--is-ancestor", head, integrated.stdout.trim()],
                true,
              )).exitCode !== 0
            )
              return yield* refuse(`The checkout tip is not integrated: ${target}`);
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
            if (proof?.createdBranch?.name !== branch) return retain("No branch creation proof.");
            if (!ownedRemoval) return retain("Checkout was already absent before cleanup.");
            if (oid === undefined) return { path: target, status: "already_removed" as const };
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
            const deleted = yield* command(
              source,
              ["update-ref", "--no-deref", "-d", branchRef, oid],
              true,
            );
            if (deleted.exitCode !== 0)
              return retain(
                `Git update-ref compare-and-delete failed for ${branchRef}: ${deleted.stderr.trim() || deleted.exitCode}`,
              );
            yield* gitDriver.invalidateRefs(source);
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
          const reason =
            cause._tag === "WorkspaceCheckpointFenceError" ? "busy" : failureDetail(cause);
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

  const removeIfTaskFolder: TaskFolders["Service"]["removeIfTaskFolder"] = Effect.fn(
    "TaskFolders.removeIfTaskFolder",
  )(function* (input) {
    const taskFolder = yield* store.findContaining(input.path);
    const target = path.resolve(input.path);
    if (taskFolder === null || (target !== taskFolder.root && target !== taskFolder.projectPath))
      return false;
    const { kept } = yield* removeLocked(taskFolder, {
      force: input.force,
      forget: true,
      projectCommands: input.projectCommands,
    });
    if (kept.length > 0) {
      return yield* new TaskFolderError({
        operation: "remove",
        detail: `Kept ${kept.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}.`,
      });
    }
    return true;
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
    branch,
    projectCommands,
    recreate,
  }) {
    const restoreFailed = fail("create", "Could not restore the worktrees");
    // A project that lays its own folder out rebuilds it; whatever is still missing after that
    // comes back as a plain checkout below.
    const config = yield* projectFile(taskFolder.projectRoot);
    // A package manager may replace an excluded dependency's worktree with its own clone. The
    // thread resumes without it instead of refusing the clone, unless the project tracks it by hand.
    const ignored = (config?.ignoreRepositories ?? []).map((entry) =>
      path.resolve(taskFolder.projectRoot, entry),
    );
    const cloned = yield* Effect.filter(taskFolder.repositories, (repository) =>
      ignored.some((root) => isWithinRoot(path, repository.repositoryPath, root)) &&
      isWithinRoot(path, repository.repositoryPath, taskFolder.projectRoot) &&
      isWithinRoot(path, repository.worktreePath, taskFolder.projectPath)
        ? fileSystem.lstat(path.join(repository.worktreePath, ".git")).pipe(
            Effect.map((stat) => stat.type === "Directory"),
            Effect.orElseSucceed(() => false),
          )
        : Effect.succeed(false),
    );
    let repositories = taskFolder.repositories;
    if (cloned.length > 0) {
      const project = yield* readProject("create", taskFolder.projectId);
      const explicit = new Set(
        project.trackedFolders
          .filter((folder) => !folder.discovered)
          .map((folder) => path.resolve(folder.path)),
      );
      const stale = cloned.filter(
        (repository) => !explicit.has(path.resolve(repository.repositoryPath)),
      );
      if (stale.length > 0) {
        repositories = repositories.filter((repository) => !stale.includes(repository));
        const stored = yield* store.findContaining(taskFolder.root);
        if (stored === null || stored.root !== taskFolder.root)
          return yield* restoreFailed("The task folder record disappeared.");
        const staleSources = new Set(stale.map(({ repositoryPath }) => repositoryPath));
        repositories = stored.repositories.filter(
          ({ repositoryPath }) => !staleSources.has(repositoryPath),
        );
        yield* store.put({
          ...stored,
          repositories,
          ...(stored.tracked === undefined
            ? {}
            : {
                tracked: Object.fromEntries(
                  Object.entries(stored.tracked).filter(([source]) => !staleSources.has(source)),
                ),
              }),
        });
      }
    }
    const present = yield* Effect.forEach(
      [taskFolder.projectPath, ...repositories.map((entry) => entry.worktreePath)],
      exists,
    );
    const layout = present.includes(false)
      ? yield* layoutCommand(taskFolder, "create", projectCommands)
      : null;
    if (layout !== null && "refusal" in layout) {
      yield* Effect.logInfo("Restoring plain checkouts in place of the project's worktree layout", {
        root: taskFolder.root,
        reason: layout.refusal,
      });
    } else if (layout !== null) {
      yield* fileSystem
        .makeDirectory(taskFolder.root, { recursive: true })
        .pipe(Effect.mapError(restoreFailed));
      yield* runLayoutCommand(
        "create",
        layout.command,
        taskFolder,
        branch,
        undefined,
        repositories.map((repository) => repository.repositoryPath),
      ).pipe(Effect.ignoreCause({ log: true }));
    }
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
      const project = yield* readProject("create", taskFolder.projectId);
      const tracked = yield* Effect.filter(
        (yield* trackedFolders(project)).map((folder) => path.resolve(folder.path)),
        isRepository,
      );
      // A recorded repository the project no longer tracks still gets its worktree, never a link.
      yield* linkFolder(taskFolder.projectRoot, taskFolder.projectPath, [
        ...tracked,
        ...repositories.map((repository) => repository.repositoryPath),
      ]).pipe(Effect.mapError(restoreFailed));
    }
    for (const repository of repositories.toSorted(
      (left, right) => depth(left.worktreePath) - depth(right.worktreePath),
    )) {
      yield* recreateMissing(repository);
    }
  });

  const layoutCommands: TaskFolders["Service"]["layoutCommands"] = Effect.fn(
    "TaskFolders.layoutCommands",
  )(function* (projectId) {
    const project = yield* readProject("read", projectId);
    const layout = yield* worktreeLayout(path.resolve(project.workspaceRoot));
    const declared = (["create", "remove"] as const).flatMap((kind) => {
      const command = layout?.[kind];
      return command === undefined ? [] : [{ kind, command }];
    });
    return {
      commands: yield* Effect.forEach(declared, ({ kind, command }) =>
        approvals
          .isApproved({ projectId, kind, command })
          .pipe(Effect.map((approved) => ({ kind, command, approved }))),
      ),
    };
  });

  return TaskFolders.of({
    plan,
    create,
    createForProjectFolder,
    addRepository,
    cleanupMerged,
    worktreesDirectory: Effect.suspend(worktreesDirectory),
    find: Effect.fn("TaskFolders.find")((target) =>
      store
        .findContaining(target)
        .pipe(Effect.map((folder) => (folder === null ? null : publicFolder(folder)))),
    ),
    remove,
    removeIfTaskFolder,
    renameBranch,
    restore,
    layoutCommands,
  });
});

export const layer = Layer.effect(TaskFolders, make);

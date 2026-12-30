import {
  CommandId,
  type ChatAttachment,
  type GitCommandError,
  type GitManagerServiceError,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2WorkflowOrigin,
  ProjectId,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  type RunId,
  type RuntimeMode,
  type ScheduledTaskId,
  TaskFolderError,
  ThreadId,
} from "@hobotnica/contracts";
import type * as IdAllocator from "@hobotnica/provider-core/server/IdAllocator";
import { randomUuidV4 } from "@hobotnica/provider-core/server/randomUuid";
import {
  buildTemporaryWorktreeBranchName,
  flattenTemporaryWorktreeBranchName,
  formatGeneratedBranchName,
  isTemporaryWorktreeBranch,
} from "@hobotnica/shared/git";
import { foldLatinDiacritics } from "@hobotnica/shared/path";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type * as GitManager from "../git/GitManager.ts";
import { parseGitCloneProgressLine } from "../project/gitCloneProgress.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import type * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "../workspace/pathContainment.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  taskFolderWorkspaceRoots,
  withFreshLayoutReservation,
  WorkspaceBusyError,
} from "../workspace/workspaceLease.ts";
import type * as EventSink from "./EventSink.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import type * as ThreadManagement from "./ThreadManagementService.ts";

// The agent waits for its branch name; a rate-limited provider would hold it for minutes.
const BRANCH_NAME_TIMEOUT = "20 seconds";

const BRANCH_FROM_TITLE_MAX_LENGTH = 40;

/** Names a branch after a title, cut after a whole word. Null when the title has letters that the name would lose. */
function branchNameFromTitle(title: string): string | null {
  const letters = foldLatinDiacritics(title).toLowerCase().match(/\p{L}/gu);
  if (!letters?.every((letter) => /[a-z]/.test(letter))) return null;
  const name = formatGeneratedBranchName(title).replaceAll("/", "-");
  if (name.length <= BRANCH_FROM_TITLE_MAX_LENGTH) return name;
  return name
    .slice(0, BRANCH_FROM_TITLE_MAX_LENGTH + 1)
    .replace(/-[^-]*$/, "")
    .slice(0, BRANCH_FROM_TITLE_MAX_LENGTH);
}

export type ThreadLaunchWorkspaceStrategy =
  | { readonly type: "root"; readonly branch?: string | undefined }
  | {
      readonly type: "existing_worktree";
      readonly worktreePath: string;
      readonly branch?: string | undefined;
    }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly baseCommitSha?: string | undefined;
      readonly reservationPath?: string;
      readonly branch?: string | undefined;
      readonly startFromOrigin?: boolean | undefined;
    };

export interface ThreadLaunchInitialMessage {
  readonly messageId?: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: import("@hobotnica/contracts").OrchestrationMessageContext | undefined;
  /** Ask the first run for a result as data matching this JSON Schema. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  readonly suppressedRosterIds?: ReadonlyArray<string> | undefined;
}

export interface ThreadLaunchInput {
  readonly commandId: CommandId;
  readonly threadId?: ThreadId;
  readonly reuseExistingThread?: boolean;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly generateTitle?: boolean;
  /** The caller chose `title`, so a first message keeps it. */
  readonly titleRenamed?: boolean;
  readonly modelSelection: ModelSelection;
  readonly selectionSource?: "default" | "explicit";
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly workspaceStrategy: ThreadLaunchWorkspaceStrategy;
  readonly initialMessage?: ThreadLaunchInitialMessage;
  readonly importedNativeThread?: {
    readonly ref: {
      readonly driver: ProviderDriverKind;
      readonly nativeId: string;
      readonly strength: "strong";
    };
    readonly metadata?: OrchestrationV2ProviderThreadNativeMetadata;
  };
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  /** The linked environment this launch is for, if one asked for it. */
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
  /** The parent there, when that environment's agent delegated this as a task. */
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom;
  /** The workflow run this thread is an agent step of. */
  readonly workflowRun?: OrchestrationV2WorkflowOrigin;
}

export type PreparationInput = Pick<
  ThreadLaunchInput,
  "commandId" | "projectId" | "workspaceStrategy" | "initialMessage" | "linkOrigin"
> & {
  readonly reusedWorktree?: { readonly baseRef: string };
  /** Set when an agent asked for this run, with the thread it asked from if it has one. */
  readonly askedByAgent?: { readonly threadId: ThreadId | undefined };
};

export interface ThreadLaunchPreparationInput {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

export interface ThreadLaunchResult {
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection;
  /** The launch's last write (the initial message, else the thread claim) was accepted before this call. */
  readonly resumed: boolean;
  readonly sequence?: number;
}

const isWorkspaceBusyError = Schema.is(WorkspaceBusyError);

export class ThreadLaunchError extends Schema.TaggedError<ThreadLaunchError>()(
  "ThreadLaunchError",
  {
    operation: Schema.Literals([
      "resolve-project",
      "read-receipt",
      "generate-metadata",
      "provision-worktree",
      "run-setup-script",
      "create-thread",
      "update-thread",
      "dispatch-message",
      "release-run",
      "fail-run",
    ]),
    commandId: CommandId,
    projectId: ProjectId,
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread launch ${this.commandId} failed during ${this.operation}.`;
  }
}

export class ThreadLaunchBaseRefError extends Schema.TaggedError<ThreadLaunchBaseRefError>()(
  "ThreadLaunchBaseRefError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
    baseRef: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Base ref "${this.baseRef}" does not resolve to a commit in project "${this.projectTitle}" (${this.workspaceRoot}).`;
  }
}

export class ThreadLaunchBranchExistsError extends Schema.TaggedError<ThreadLaunchBranchExistsError>()(
  "ThreadLaunchBranchExistsError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" already exists in project "${this.projectTitle}".`;
  }
}

export class ThreadLaunchBranchConflictError extends Schema.TaggedError<ThreadLaunchBranchConflictError>()(
  "ThreadLaunchBranchConflictError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    branch: Schema.String,
    conflictingBranch: Schema.String,
  },
) {
  override get message(): string {
    return `Branch "${this.branch}" cannot be created in project "${this.projectTitle}": branch "${this.conflictingBranch}" exists.`;
  }
}

export class ThreadLaunchNotRepositoryError extends Schema.TaggedError<ThreadLaunchNotRepositoryError>()(
  "ThreadLaunchNotRepositoryError",
  {
    projectId: ProjectId,
    projectTitle: Schema.String,
    workspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `Project "${this.projectTitle}" (${this.workspaceRoot}) is not a Git repository.`;
  }
}

const isThreadLaunchError = Schema.is(ThreadLaunchError);

export function failureDetail(error: unknown): string {
  if (isThreadLaunchError(error)) {
    const cause = error.cause;
    const detail = cause instanceof Error ? cause.message : String(cause);
    return `Workspace preparation failed during ${error.operation.replaceAll("-", " ")}: ${detail}`;
  }
  return `Workspace preparation failed: ${error instanceof Error ? error.message : String(error)}`;
}

export interface WorkspaceProvisioningDeps {
  readonly projects: ProjectService.ProjectService["Service"];
  readonly setupTracker: WorktreeSetupTracker.WorktreeSetupTracker["Service"];
  readonly git: GitVcsDriver.GitVcsDriver["Service"];
  readonly gitManager: GitManager.GitManager["Service"];
  readonly setupScripts: WorktreeSetupRunner.WorktreeSetupRunner["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly textGeneration: TextGeneration.TextGeneration["Service"];
  readonly ids: IdAllocator.IdAllocatorV2["Service"];
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly taskFolders: TaskFolders.TaskFolders["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly preparationScope: Scope.Scope;
}

export function makeWorkspaceProvisioner(deps: WorkspaceProvisioningDeps) {
  const {
    projects,
    setupTracker,
    git,
    gitManager,
    setupScripts,
    providerRegistry,
    serverSettings,
    textGeneration,
    ids,
    threads,
    eventSink,
    taskFolders,
    projections,
    fileSystem,
    path,
    preparationScope,
  } = deps;

  // A project-folder launch that names no branch records the folder's checkout, as the composer does.
  const launchBranch = (strategy: ThreadLaunchWorkspaceStrategy, workspaceRoot: string) =>
    strategy.type === "root" && strategy.branch === undefined
      ? git.currentBranch(workspaceRoot).pipe(Effect.orElseSucceed(() => null))
      : Effect.succeed(strategy.branch ?? null);

  const mapError =
    (input: PreparationInput, operation: ThreadLaunchError["operation"], threadId?: ThreadId) =>
    (cause: unknown) =>
      new ThreadLaunchError({
        operation,
        commandId: input.commandId,
        projectId: input.projectId,
        ...(threadId === undefined ? {} : { threadId }),
        cause,
      });

  const recordBranchRenameFailure = Effect.fn("ThreadLaunchService.recordBranchRenameFailure")(
    function* (threadId: ThreadId, runId: RunId, branch: string, cause: Cause.Cause<unknown>) {
      const error = Cause.squash(cause);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({ runId, signal: "branch-rename" }),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position, after the run's existing items.
              ordinal: 0,
              status: "completed",
              title: "Branch not renamed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: `Could not rename the worktree branch, so it stays ${branch}. ${error instanceof Error ? error.message : String(error)}`,
            },
          },
        ],
      });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record the branch rename failure", { cause }),
    ),
  );

  const withLaunchWorkspace = <A, E, R>(
    input: PreparationInput,
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ) => {
    const mapFailure = mapError(input, "provision-worktree", threadId);
    const read = Effect.gen(function* () {
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      const folder =
        thread.worktreePath === null ? null : yield* taskFolders.find(thread.worktreePath);
      return {
        thread,
        roots:
          folder !== null
            ? taskFolderWorkspaceRoots(folder)
            : thread.worktreePath === null
              ? []
              : [thread.worktreePath],
      };
    }).pipe(Effect.mapError(mapFailure));
    return withFreshLayoutReservation(
      fileSystem,
      path,
      read,
      ({ thread }): Effect.Effect<A, E | ThreadLaunchError, R> =>
        thread.worktreeCleanupState === undefined
          ? effect
          : Effect.fail(mapFailure("The thread's worktree is fenced for cleanup.")),
    ).pipe(Effect.mapError((cause) => (isWorkspaceBusyError(cause) ? mapFailure(cause) : cause)));
  };

  /**
   * A recorded worktree strategy can outlive the ref it names: tasks saved before
   * the base followed the repo's default branch kept `"main"`, and a base branch
   * can be deleted after it was recorded. Re-base on the remote's default branch,
   * then on the checked-out commit, instead of failing every launch.
   */
  const worktreeFallbackBase = Effect.fn("ThreadLaunchService.worktreeFallbackBase")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (remoteName !== null) {
      const defaultBranch = yield* git.resolveDefaultBranchName(cwd, remoteName);
      if (defaultBranch !== null) {
        // Fetch freshens the default branch the way the recorded base would have been.
        const remoteBase = yield* git
          .fetchWorktreeBaseCommit({
            cwd,
            refName: defaultBranch,
            remote: { remoteName, branchName: defaultBranch },
          })
          .pipe(
            Effect.map((base) => ({ fetchFailed: false as const, base })),
            Effect.orElseSucceed(() => ({ fetchFailed: true as const, base: null })),
          );
        if (remoteBase.base !== null) {
          return {
            startRef: remoteBase.base.commitSha,
            baseRefName: `refs/remotes/${remoteBase.base.remoteRefName}`,
          };
        }
        // A completed fetch that found no branch means the branch is gone and its
        // tracking ref is stale; only a failed fetch can fall back to it.
        if (remoteBase.fetchFailed) {
          const trackingRef = `refs/remotes/${remoteName}/${defaultBranch}`;
          if (yield* git.hasCommit({ cwd, refName: trackingRef })) {
            return { startRef: trackingRef, baseRefName: trackingRef };
          }
        }
      }
    }
    const currentBranch = yield* git.currentBranch(cwd);
    if (currentBranch !== null) {
      return { startRef: currentBranch, baseRefName: currentBranch };
    }
    return (yield* git.hasCommit({ cwd, refName: "HEAD" }))
      ? { startRef: "HEAD", baseRefName: "HEAD" }
      : null;
  });

  const worktreeIsShared = Effect.fn("ThreadLaunchService.worktreeIsShared")(function* (
    root: string,
    owner: ThreadId,
  ) {
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
    const checkoutRoot = yield* realPath(root);
    const bindings = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    for (const binding of bindings) {
      if (binding.threadId === owner) continue;
      if (isWithinRoot(path, yield* realPath(binding.worktreePath), checkoutRoot)) return true;
    }
    return false;
  });

  const prepareInBackground = Effect.fn("ThreadLaunchService.prepareInBackground")(function* (
    input: PreparationInput,
    threadId: ThreadId,
    runId: RunId | null,
    releaseWorkspace: Effect.Effect<void>,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError(mapError(input, "resolve-project", threadId)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(mapError(input, "resolve-project", threadId)("Project no longer exists.")),
          onSome: Effect.succeed,
        }),
      ),
    );

    const reused = input.reusedWorktree;
    const tracked = input.workspaceStrategy.type === "worktree" || reused !== undefined;
    let createdWorktreePath: string | null = null;
    let createdBranch: string | null = null;
    let createdTaskFolder: string | null = null;
    let createdBranchIn: ReadonlyMap<string, string> = new Map();
    let setupTerminalId: string | null = null;
    let workspaceRecorded = false;
    let workspaceReleased = false;
    // Stop background renames before forgetting worktrees; completed renames record them again.
    let branchRename: Fiber.Fiber<unknown> | null = null;
    let stopBranchName: Effect.Effect<void> = Effect.void;
    if (input.workspaceStrategy.type === "worktree") {
      yield* setupTracker.begin({
        threadId,
        branch: input.workspaceStrategy.branch ?? null,
        baseRef: input.workspaceStrategy.baseRef,
        stages: ["fetch", "checkout", "submodules", "setup-script", "agent"],
        fiber: yield* Effect.fiber,
      });
    } else if (reused !== undefined) {
      yield* setupTracker.begin({
        threadId,
        branch: input.workspaceStrategy.branch ?? null,
        baseRef: reused.baseRef,
        worktreePath:
          input.workspaceStrategy.type === "existing_worktree"
            ? input.workspaceStrategy.worktreePath
            : null,
        stages: ["setup-script", "agent"],
        fiber: yield* Effect.fiber,
      });
    }
    const projectCommandsNow = TaskFolders.projectCommandsForSetup(
      input.linkOrigin,
      input.askedByAgent === undefined ? undefined : (input.askedByAgent.threadId ?? threadId),
      threads.getThreadShell,
    );
    return yield* Effect.gen(function* () {
      const initialMessage = input.initialMessage;
      const generateBranchNameFor = Effect.fn("ThreadLaunchService.generateBranchNameFor")(
        function* (cwd: string, message: ThreadLaunchInitialMessage) {
          const settings = resolveProjectSettings(
            yield* serverSettings.getSettings,
            input.projectId,
          ).settings;
          // The agent waits for this name, so a title that somebody chose for the work gives it
          // without a model. One that only repeats the start of the prompt was not chosen.
          if (settings.branchNamingMode === "static") {
            const { thread } = yield* threads.getThreadRecords(threadId, []);
            const name =
              (thread.titleRenamed === true ||
                thread.lineage.relationshipToParent === "subagent") &&
              !message.text.trimStart().startsWith(thread.title.replace(/\.{3}$/, ""))
                ? branchNameFromTitle(thread.title)
                : null;
            if (name !== null) {
              return {
                exactName: false,
                branch: formatGeneratedBranchName(name, {
                  mode: "static",
                  prefix: settings.branchNamePrefix,
                  instructions: "",
                }),
              };
            }
          }
          const modelSelection =
            settings.sourceControlWriterModelSelection === null
              ? settings.textGenerationModelSelection
              : ServerSettings.resolveSourceControlWriterModelSelection(
                  settings,
                  yield* providerRegistry.getProviders,
                  input.projectId,
                );
          return yield* textGeneration
            .generateBranchName({
              naming: {
                mode: settings.branchNamingMode,
                prefix: settings.branchNamePrefix,
                instructions: settings.branchNameInstructions,
              },
              cwd,
              message: message.text,
              attachments: message.attachments,
              ...(message.context ? { context: message.context } : {}),
              modelSelection,
              projectId: input.projectId,
              responseTimeout: BRANCH_NAME_TIMEOUT,
            })
            .pipe(
              Effect.map((result) => ({
                branch: result.branch,
                exactName: settings.branchNamingMode === "custom",
              })),
            );
        },
      );

      const requestedBranch = input.workspaceStrategy.branch;
      const generatedTemporaryBranch =
        input.workspaceStrategy.type === "worktree" && requestedBranch === undefined;
      let branch: string | null;
      if (generatedTemporaryBranch) {
        const uuid = yield* randomUuidV4;
        branch = buildTemporaryWorktreeBranchName(() => uuid.replaceAll("-", ""));
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.map((settings) => resolveProjectSettings(settings, input.projectId).settings),
          Effect.orElseSucceed(() => null),
        );
        if (settings?.branchNamingMode === "static") {
          branch = formatGeneratedBranchName(branch.slice(-8), {
            mode: "static",
            prefix: settings.branchNamePrefix,
            instructions: "",
          });
        }
      } else {
        branch = yield* launchBranch(input.workspaceStrategy, project.workspaceRoot);
      }
      let worktreePath =
        input.workspaceStrategy.type === "existing_worktree"
          ? input.workspaceStrategy.worktreePath
          : null;
      // The agent waits for this LLM call; start it now so it overlaps fetch, checkout and setup.
      const branchName =
        reused === undefined &&
        initialMessage !== undefined &&
        (input.workspaceStrategy.type !== "worktree" ||
          input.workspaceStrategy.reservationPath === undefined) &&
        (input.workspaceStrategy.type === "worktree" || worktreePath !== null) &&
        branch !== null &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
          ? yield* generateBranchNameFor(
              worktreePath ?? project.workspaceRoot,
              initialMessage,
            ).pipe(Effect.forkIn(preparationScope))
          : null;
      if (branchName !== null) stopBranchName = Fiber.interrupt(branchName);
      if (input.workspaceStrategy.type === "worktree") {
        const taskPlan = yield* taskFolders
          .plan({
            projectId: project.id,
            forceTaskFolder: input.workspaceStrategy.reservationPath !== undefined,
          })
          .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.progress",
              commandId: CommandId.make(`${input.commandId}:progress:worktree`),
              threadId,
              runId,
              phase: "worktree",
            })
            .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
        }
        const requestedBaseRef = input.workspaceStrategy.baseRef;
        const pinnedCommit = input.workspaceStrategy.baseCommitSha;
        let startRef = pinnedCommit ?? requestedBaseRef;
        let baseRefName = requestedBaseRef;
        const remote =
          pinnedCommit === undefined && input.workspaceStrategy.startFromOrigin === true
            ? yield* git
                .resolveWorktreeBaseRemote({
                  cwd: project.workspaceRoot,
                  refName: input.workspaceStrategy.baseRef,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            : null;
        const shouldFetch = remote !== null;
        yield* setupTracker.stageStatus(threadId, "fetch", shouldFetch ? "running" : "skipped");
        let fetchedBase = false;
        if (remote !== null) {
          const remoteBase = yield* git
            .fetchWorktreeBaseCommit({
              cwd: project.workspaceRoot,
              refName: input.workspaceStrategy.baseRef,
              remote,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)));
          if (remoteBase !== null) {
            startRef = remoteBase.commitSha;
            baseRefName = `refs/remotes/${remoteBase.remoteRefName}`;
            fetchedBase = true;
          }
        }
        if (shouldFetch) yield* setupTracker.stageStatus(threadId, "fetch", "done");
        // `:/text` bases are commit searches, not refs; `hasCommit` treats the appended
        // `^{commit}` as part of the pattern (same guard as checkWorktreeBase).
        const recordedBaseResolves =
          fetchedBase ||
          startRef.startsWith(":") ||
          (yield* git
            .hasCommit({
              cwd: project.workspaceRoot,
              // `git worktree add` reads `-` as the previous checkout.
              refName: startRef === "-" ? "@{-1}" : startRef,
            })
            .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId))));
        if (!recordedBaseResolves) {
          if (pinnedCommit !== undefined) {
            return yield* mapError(
              input,
              "provision-worktree",
              threadId,
            )(
              new ThreadLaunchBaseRefError({
                projectId: project.id,
                projectTitle: project.title,
                workspaceRoot: project.workspaceRoot,
                baseRef: pinnedCommit,
              }),
            );
          }
          const remoteName =
            remote?.remoteName ??
            (yield* git
              .resolvePrimaryRemoteName(project.workspaceRoot)
              .pipe(Effect.orElseSucceed(() => null)));
          const fallback = yield* worktreeFallbackBase(project.workspaceRoot, remoteName).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (fallback !== null) {
            startRef = fallback.startRef;
            baseRefName = fallback.baseRefName;
            yield* setupTracker.update(threadId, (snapshot) => ({
              ...snapshot,
              baseRef: fallback.baseRefName,
            }));
          }
        }
        if (
          branch !== null &&
          input.workspaceStrategy.reservationPath === undefined &&
          (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
        ) {
          const parts = branch.split("/");
          for (let depth = 1; depth < parts.length; depth++) {
            if (
              yield* git
                .hasCommit({
                  cwd: project.workspaceRoot,
                  refName: `refs/heads/${parts.slice(0, depth).join("/")}`,
                })
                .pipe(Effect.mapError(mapError(input, "provision-worktree", threadId)))
            ) {
              branch = generatedTemporaryBranch
                ? branch.replaceAll("/", "-")
                : flattenTemporaryWorktreeBranchName(branch);
              break;
            }
          }
        }
        yield* setupTracker.stageStatus(threadId, "checkout", "running");
        let submoduleProgressReportedAt = Number.NEGATIVE_INFINITY;
        const progress: GitVcsDriver.CreateWorktreeProgress = {
          onCheckoutProgress: (progress) =>
            setupTracker.stage(threadId, "checkout", { percent: progress.percent }),
          onSubmodulesStarted: () =>
            setupTracker
              .stageStatus(threadId, "checkout", "done")
              .pipe(Effect.andThen(setupTracker.stageStatus(threadId, "submodules", "running"))),
          onSubmodulesDisabled: ({ source }) =>
            setupTracker.stageStatus(threadId, "submodules", "skipped", `disabled in ${source}`),
          onSubmoduleLine: (line) => {
            // Paths may contain quotes; git closes the path with "': ".
            const submodulePath = /^\s*Submodule path '(.+)': /.exec(line)?.[1];
            if (submodulePath !== undefined) {
              return setupTracker.stage(threadId, "submodules", { detail: submodulePath });
            }
            if (parseGitCloneProgressLine(line) === null) return Effect.void;
            // Git redraws on every percent; hold the websocket to one update a second.
            return Effect.flatMap(Clock.currentTimeMillis, (now) => {
              if (now - submoduleProgressReportedAt < 1000) return Effect.void;
              submoduleProgressReportedAt = now;
              return setupTracker.stage(threadId, "submodules", {
                detail: line.trim().replace(/\s+/g, " "),
              });
            });
          },
          onSubmodulesFinished: ({ ok, detail }) =>
            setupTracker.stageStatus(
              threadId,
              "submodules",
              ok ? "done" : "warning",
              ok ? undefined : (detail ?? "submodule checkout failed"),
            ),
        };
        const worktree =
          taskPlan === null
            ? (yield* gitManager
                .createWorktree(
                  {
                    cwd: project.workspaceRoot,
                    refName: startRef,
                    newRefName: branch!,
                    baseRefName,
                    path: null,
                  },
                  {
                    progress: {
                      ...progress,
                      onWorktreeClaimed: (path) =>
                        Effect.sync(() => {
                          createdWorktreePath = path;
                          createdBranch = branch;
                        }),
                    },
                  },
                )
                .pipe(
                  Effect.catchIf(
                    (error) => error.reason === "ref_not_found",
                    (cause) =>
                      Effect.fail(
                        new ThreadLaunchBaseRefError({
                          projectId: project.id,
                          projectTitle: project.title,
                          workspaceRoot: project.workspaceRoot,
                          baseRef: requestedBaseRef,
                          cause,
                        }),
                      ),
                  ),
                  Effect.mapError(mapError(input, "provision-worktree", threadId)),
                )).worktree
            : yield* taskFolders
                .create({
                  plan: taskPlan,
                  branch: branch!,
                  ...(input.workspaceStrategy.reservationPath === undefined
                    ? {}
                    : { reservationPath: input.workspaceStrategy.reservationPath }),
                  projectStart: {
                    refName: startRef,
                    baseRefName,
                    ...(pinnedCommit === undefined ? {} : { pinnedCommit }),
                  },
                  projectProgress: progress,
                  onClaimed: (taskFolder, claimedBranch) =>
                    Effect.sync(() => {
                      createdTaskFolder = taskFolder.root;
                      createdWorktreePath = taskFolder.projectPath;
                      createdBranch = claimedBranch;
                    }),
                })
                .pipe(
                  Effect.map((created) => {
                    if (created.createdWorktree) {
                      createdTaskFolder = created.taskFolder.root;
                      createdWorktreePath = created.taskFolder.projectPath;
                      createdBranch = created.branch;
                      createdBranchIn = created.createdBranchIn;
                    }
                    return { path: created.taskFolder.projectPath, refName: created.branch };
                  }),
                  Effect.mapError(mapError(input, "provision-worktree", threadId)),
                );
        worktreePath = worktree.path;
        branch = worktree.refName;
        if (taskPlan === null) {
          createdWorktreePath = worktreePath;
          createdBranch = branch;
        }
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          worktreePath,
          branch,
          stages: snapshot.stages.map((stage) =>
            stage.id === "submodules" && stage.status === "pending"
              ? { ...stage, status: "skipped", detail: "none" }
              : stage,
          ),
        }));
        yield* setupTracker.stageStatus(threadId, "checkout", "done");
      }

      // Do not rewrite reused worktrees; that could undo the original branch rename.
      if (reused === undefined) {
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${input.commandId}:workspace`),
            threadId,
            branch,
            worktreePath,
          })
          .pipe(
            Effect.mapError(mapError(input, "update-thread", threadId)),
            Effect.tap(() =>
              Effect.sync(() => {
                workspaceRecorded = true;
              }),
            ),
            Effect.uninterruptible,
          );
      } else {
        workspaceRecorded = true;
      }

      if (
        reused === undefined &&
        worktreePath !== null &&
        branch !== null &&
        initialMessage !== undefined &&
        (input.workspaceStrategy.type !== "worktree" ||
          input.workspaceStrategy.reservationPath === undefined) &&
        (generatedTemporaryBranch || isTemporaryWorktreeBranch(branch))
      ) {
        const oldBranch = branch;
        const worktreeCwd = worktreePath;
        const generatedName =
          branchName === null
            ? generateBranchNameFor(worktreeCwd, initialMessage)
            : Fiber.join(branchName);
        branchRename = yield* generatedName.pipe(
          Effect.flatMap(({ branch: newBranch, exactName }) =>
            Effect.suspend(
              (): Effect.Effect<
                { readonly branch: string },
                GitManagerServiceError | TaskFolderError
              > =>
                createdTaskFolder === null
                  ? git.renameBranch({
                      cwd: worktreeCwd,
                      oldBranch,
                      newBranch,
                      ...(exactName ? { exactName: true } : {}),
                    })
                  : taskFolders.renameBranch({
                      root: createdTaskFolder,
                      oldBranch,
                      newBranch,
                      ...(exactName ? { exactName: true } : {}),
                    }),
            ).pipe(
              // A cancel must see the renamed branch, or its cleanup deletes the old name.
              Effect.tap((renamed) =>
                Effect.sync(() => {
                  createdBranch = renamed.branch;
                }),
              ),
              Effect.uninterruptible,
            ),
          ),
          Effect.flatMap((renamed) =>
            Effect.gen(function* () {
              yield* threads
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`${input.commandId}:branch-rename`),
                  threadId,
                  branch: renamed.branch,
                  worktreePath: worktreeCwd,
                  expectedBranch: oldBranch,
                  expectedWorktreePath: worktreeCwd,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Parent thread worktree branch update failed", {
                      threadId,
                      cause,
                    }),
                  ),
                );
              // Update parents first so children inherit names; reread each pass for newly updated descendants.
              const visited = new Set([threadId]);
              while (true) {
                const snapshot = yield* threads.getShellSnapshot({ worktreePath: worktreeCwd });
                const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
                  (thread) => !visited.has(thread.id) && thread.branch === oldBranch,
                );
                if (sharing.length === 0) break;
                for (const thread of sharing) {
                  visited.add(thread.id);
                  yield* threads
                    .dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`${input.commandId}:branch-rename:${thread.id}`),
                      threadId: thread.id,
                      branch: renamed.branch,
                      expectedBranch: oldBranch,
                      expectedWorktreePath: worktreeCwd,
                    })
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Shared thread worktree branch update failed", {
                          threadId: thread.id,
                          cause,
                        }),
                      ),
                    );
                }
              }
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Thread worktree branch rename failed", {
              commandId: input.commandId,
              threadId,
              oldBranch,
              cause,
            }).pipe(
              Effect.andThen(
                runId === null || Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : recordBranchRenameFailure(threadId, runId, oldBranch, cause),
              ),
            ),
          ),
          Effect.forkIn(preparationScope),
        );
      } else {
        yield* stopBranchName;
      }

      if (runId !== null && worktreePath !== null) {
        yield* threads
          .dispatch({
            type: "prepared-run.progress",
            commandId: CommandId.make(`${input.commandId}:progress:setup`),
            threadId,
            runId,
            phase: "setup",
          })
          .pipe(Effect.mapError(mapError(input, "update-thread", threadId)));
      }
      yield* setupTracker.stageStatus(threadId, "setup-script", "running");
      // The saved setup script is the project's code too.
      const skippedForAccess =
        worktreePath !== null && (yield* projectCommandsNow) === "agent-below-full-access";
      const setup =
        worktreePath === null || skippedForAccess
          ? ({ status: "no-script" } as const)
          : yield* setupScripts
              .runForThread({
                threadId,
                projectId: input.projectId,
                projectCwd: project.workspaceRoot,
                worktreePath,
                ...(tracked
                  ? {
                      observeCompletion: {
                        onOutputLine: (line: string) =>
                          setupTracker.appendTail(threadId, "setup-script", line),
                      },
                    }
                  : {}),
                project: {
                  id: project.id,
                  workspaceRoot: project.workspaceRoot,
                  scripts: project.scripts,
                },
              })
              .pipe(Effect.mapError(mapError(input, "run-setup-script", threadId)));

      let awaitAsyncSetup = Effect.void;
      if (setup.status === "started") {
        setupTerminalId = setup.terminalId;
        yield* setupTracker.update(threadId, (snapshot) => ({
          ...snapshot,
          setupScript: {
            async: setup.async,
            name: setup.scriptName,
            command: setup.scriptCommand,
            terminalId: setup.terminalId,
          },
        }));
        if (setup.completion) {
          const awaitCompletion = Effect.gen(function* () {
            const completion = yield* setup.completion!;
            yield* setupTracker.scriptCompleted(threadId, completion);
            if (completion.exitCode !== 0 && !setup.async)
              return yield* mapError(
                input,
                "run-setup-script",
                threadId,
              )(`Setup script exited with ${completion.exitCode ?? "no exit code"}.`);
          });
          if (setup.async) {
            // Record the result when the script ends, not after the agent starts.
            const asyncSetup = yield* awaitCompletion.pipe(
              Effect.catchCause((cause) =>
                setupTracker.stageStatus(
                  threadId,
                  "setup-script",
                  "failed",
                  failureDetail(Cause.squash(cause)),
                ),
              ),
              Effect.forkChild,
            );
            awaitAsyncSetup = Fiber.join(asyncSetup);
          } else {
            yield* awaitCompletion;
          }
        } else {
          yield* setupTracker.stageStatus(threadId, "setup-script", "done");
        }
      } else {
        yield* setupTracker.stageStatus(
          threadId,
          "setup-script",
          "skipped",
          skippedForAccess
            ? "Requires Full access"
            : setup.status === "skipped-for-link"
              ? "Skipped for linked thread"
              : "No setup script",
        );
      }
      // The agent must start on the branch name the thread will show.
      if (branchRename !== null) yield* Fiber.join(branchRename);
      yield* setupTracker.markUncancellable(threadId);
      yield* setupTracker.stageStatus(threadId, "agent", "running");
      yield* Effect.gen(function* () {
        if (runId !== null) {
          yield* threads
            .dispatch({
              type: "prepared-run.release",
              commandId: CommandId.make(`${input.commandId}:release`),
              threadId,
              runId,
            })
            .pipe(Effect.mapError(mapError(input, "release-run", threadId)));
        }
        workspaceReleased = true;
        yield* releaseWorkspace;
      }).pipe(Effect.uninterruptible);
      return setupTracker.stageStatus(threadId, "agent", "done").pipe(
        Effect.andThen(awaitAsyncSetup),
        Effect.andThen(setupTracker.finish(threadId, "done")),
        Effect.onInterrupt(() =>
          setupTracker
            .finish(threadId, "cancelled")
            .pipe(
              Effect.andThen(
                setupTerminalId === null
                  ? Effect.void
                  : setupScripts.cancel(threadId).pipe(Effect.ignore),
              ),
            ),
        ),
        Effect.asVoid,
      );
    }).pipe(
      Effect.onError((cause) =>
        Effect.gen(function* () {
          const cancelled = Cause.hasInterruptsOnly(cause);
          // Not yet handed to a rename, so nothing will use the name.
          if (branchRename === null) yield* stopBranchName;
          yield* setupTracker.finish(
            threadId,
            cancelled ? "cancelled" : "failed",
            cancelled ? null : failureDetail(Cause.squash(cause)),
          );
          if (cancelled && setupTerminalId)
            yield* setupScripts.cancel(threadId).pipe(Effect.ignore);
          if (
            tracked &&
            createdWorktreePath &&
            ((cancelled && !workspaceReleased) || !workspaceRecorded)
          ) {
            if (branchRename !== null) yield* Fiber.interrupt(branchRename);
            yield* stopBranchName;
            const removedPath = createdWorktreePath;
            const removedBranch = createdBranch;
            const removedTaskFolder = createdTaskFolder;
            const remove = Effect.suspend(
              (): Effect.Effect<void, GitCommandError | TaskFolderError> =>
                removedTaskFolder === null
                  ? git
                      .removeWorktree({
                        cwd: project.workspaceRoot,
                        path: removedPath,
                        force: true,
                      })
                      .pipe(
                        Effect.andThen(
                          removedBranch === null
                            ? Effect.void
                            : git
                                .deleteLocalBranch({
                                  cwd: project.workspaceRoot,
                                  refName: removedBranch,
                                  force: true,
                                })
                                .pipe(Effect.ignoreCause({ log: true })),
                        ),
                      )
                  : taskFolders
                      .remove({
                        root: removedTaskFolder,
                        force: true,
                        forget: true,
                        deleteBranch: removedBranch ?? undefined,
                        deleteBranchIn: createdBranchIn,
                      })
                      .pipe(
                        Effect.flatMap(({ kept }) =>
                          kept.length === 0
                            ? Effect.void
                            : Effect.fail(
                                new TaskFolderError({
                                  operation: "remove",
                                  detail: `Kept ${kept.map((entry) => entry.path).join(", ")}.`,
                                }),
                              ),
                        ),
                      ),
            );
            yield* Effect.gen(function* () {
              // An explicit launch can bind a repository inside a task folder during setup.
              if (yield* worktreeIsShared(removedTaskFolder ?? removedPath, threadId)) return;
              // Keep the binding if removal fails so a retry can find the checkout.
              yield* remove;
              yield* threads
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: CommandId.make(`${input.commandId}:cancel-workspace`),
                  threadId,
                  expectedWorktreePath: workspaceRecorded ? removedPath : null,
                  worktreePath: null,
                  branch: null,
                })
                .pipe(Effect.ignore);
            }).pipe(
              Effect.catchCause((removeCause) =>
                Effect.logWarning("Failed to remove an abandoned thread worktree", {
                  commandId: input.commandId,
                  threadId,
                  path: removedPath,
                  cause: removeCause,
                }),
              ),
            );
          }
        }),
      ),
    );
  });

  return {
    launchBranch,
    mapError,
    withLaunchWorkspace,
    prepareInBackground,
  };
}

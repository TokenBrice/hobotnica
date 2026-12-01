import {
  CommandId,
  type GitCommandError,
  type TaskFolderError,
  type TaskFolder,
  MessageId,
  type ProjectId,
  WorktreeMcpFailure,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
  type WorktreeMcpSetupScriptStatus,
  type WorktreeMcpStatusResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
} from "@hobotnica/contracts";
import { redactProviderFailureText } from "@hobotnica/provider-core/server/failure";
import { resolveProjectScripts } from "@hobotnica/shared/projectScripts";
import { resolveProjectSettings } from "@hobotnica/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";

const BLOCKING_SETUP_TIMEOUT = "10 minutes";

export class WorktreeMcpService extends Context.Service<
  WorktreeMcpService,
  {
    readonly handoff: (
      scope: McpInvocationScope,
      input: WorktreeMcpHandoffInput,
    ) => Effect.Effect<WorktreeMcpHandoffResult, WorktreeMcpFailure>;
    readonly status: (
      scope: McpInvocationScope,
    ) => Effect.Effect<WorktreeMcpStatusResult, WorktreeMcpFailure>;
    readonly listRefs: (
      input: Omit<VcsListRefsInput, "cwd"> & {
        readonly worktreePath: string | null;
        readonly workspaceRoot: string;
      },
    ) => Effect.Effect<VcsListRefsResult, GitCommandError | PlatformError.PlatformError>;
  }
>()("hobotnica/mcp/WorktreeMcpService") {}

function failure(code: WorktreeMcpFailure["code"], message: string): WorktreeMcpFailure {
  return new WorktreeMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

const asOperationFailed = (prefix: string) =>
  Effect.mapError((error: unknown) =>
    failure("operation_failed", `${prefix}: ${errorMessage(error)}`),
  );

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* Effect.serviceOption(ProjectEnrichmentService);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const setupScriptRunner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;

  // Serialize handoffs per thread to avoid creating two worktrees and orphaning one.
  const handoffThreadsInFlight = new Set<string>();

  const requireThreadScope = (scope: McpInvocationScope) =>
    scope.thread === undefined
      ? Effect.fail(
          failure(
            "thread_credential_required",
            "Worktree handoff and status act as the calling Hobotnica thread, so they need an agent running inside Hobotnica.",
          ),
        )
      : Effect.succeed(scope as McpThreadInvocationScope);

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("worktree")
      ? Effect.void
      : Effect.fail(
          failure("capability_denied", "This MCP credential does not grant worktree capabilities."),
        );

  const loadThread = (scope: McpThreadInvocationScope) =>
    threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError"
          ? failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`)
          : failure(
              "operation_failed",
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
            ),
      ),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`),
      ),
    );

  const loadProject = (scope: McpThreadInvocationScope, projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      asOperationFailed(`Unable to read project ${projectId}`),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${scope.thread.threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const readDefaultStartFromOrigin = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed("Unable to read server settings"),
    );

  const handoffIds = (scope: McpThreadInvocationScope) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => {
        const part = (kind: string, operation: string) =>
          [kind, "mcp", encodeURIComponent(scope.thread.providerSessionId), operation, uuid].join(
            ":",
          );
        return {
          commandId: CommandId.make(part("command", "worktree-handoff")),
          continuationMessageId: MessageId.make(part("message", "worktree-continuation")),
        };
      }),
      Effect.orDie,
    );

  const performHandoff = Effect.fn("WorktreeMcpService.performHandoff")(function* (
    scope: McpThreadInvocationScope,
    input: WorktreeMcpHandoffInput,
  ) {
    const alreadyInWorktree = (worktreePath: string) =>
      failure(
        "already_in_worktree",
        `Thread '${scope.thread.threadId}' is already attached to worktree '${worktreePath}'.`,
      );

    const projection = yield* loadThread(scope);
    if (projection.thread.worktreePath !== null) {
      return yield* alreadyInWorktree(projection.thread.worktreePath);
    }
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' is archived and cannot be handed off to a worktree.`,
      );
    }

    const project = yield* loadProject(scope, projection.thread.projectId);
    const projectCwd = project.workspaceRoot;
    // The agent asks, so its thread's modes decide what of the project's own code runs for it:
    // as they are when each piece is about to run, since the fetch in between can take a while.
    const projectCommandsNow = loadThread(scope).pipe(
      Effect.map(({ thread }) =>
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode),
      ),
      // A thread that cannot be read might be below Full access.
      Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"),
    );

    // A project that tracks repositories moves into a task folder: its own folder, which need
    // not be a repository, and a worktree of each tracked one.
    const taskPlan = yield* taskFolders
      .plan({ projectId: project.id })
      .pipe(asOperationFailed("Unable to read the project's repositories"));
    const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
    const localStatus = yield* gitWorkflow
      .localStatus({ cwd: projectCwd }, { fresh: true, includeBranchChanges: false })
      .pipe(asOperationFailed("Unable to read git status"));
    if (projectIsRepository && !localStatus.isRepo) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    if (projectIsRepository && localStatus.hasWorkingTreeChanges && input.allowDirtyRoot !== true) {
      return yield* failure(
        "invalid_request",
        "The project root has uncommitted changes. Use allowDirtyRoot to branch from its committed state.",
      );
    }

    const localBranchNames = projectIsRepository
      ? yield* gitWorkflow
          .listLocalBranchNames(projectCwd)
          .pipe(asOperationFailed("Unable to list branches"))
      : [];
    if (localBranchNames.includes(input.branch)) {
      const existingRef = yield* gitWorkflow
        .listRefs({ cwd: projectCwd, query: input.branch, refKind: "local" })
        .pipe(
          Effect.map((result) =>
            result.refs.find((ref) => ref.name === input.branch && ref.isRemote !== true),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      const checkoutPath = existingRef?.worktreePath ?? null;
      return yield* failure(
        "invalid_request",
        `Branch '${input.branch}' already exists${
          checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`
        }. Choose a different branch name, or delete the existing branch${
          checkoutPath === null ? "" : " and its worktree"
        } first.`,
      );
    }

    let baseRef = input.baseRef;
    if (baseRef === undefined && !projectIsRepository) {
      // Each repository starts from its own default branch.
      baseRef = "HEAD";
    } else if (baseRef === undefined) {
      if (localStatus.refName === null) {
        return yield* failure(
          "invalid_request",
          "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly.",
        );
      }
      baseRef = localStatus.refName;
    }

    const startFromOrigin =
      input.startFromOrigin ?? (yield* readDefaultStartFromOrigin(project.id));

    let worktreeBaseRef = baseRef;
    let baseRefName = baseRef;
    let startedFromOrigin = false;
    if (startFromOrigin && projectIsRepository) {
      const resolvedRemoteBase = yield* gitWorkflow
        .fetchWorktreeBaseCommit({ cwd: projectCwd, refName: baseRef })
        .pipe(asOperationFailed(`Unable to fetch the remote base of '${baseRef}'`));
      if (resolvedRemoteBase !== null) {
        worktreeBaseRef = resolvedRemoteBase.commitSha;
        baseRefName = `refs/remotes/${resolvedRemoteBase.remoteRefName}`;
        startedFromOrigin = true;
      }
    }

    const ids = yield* handoffIds(scope);

    // Mask interruption after worktree creation through setup; binding can detach and interrupt the caller.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const worktree = yield* restore(
          Effect.suspend(
            (): Effect.Effect<
              {
                readonly path: string;
                readonly refName: string;
                readonly taskFolder: {
                  readonly folder: TaskFolder;
                  readonly root: string;
                  readonly createdBranchIn: ReadonlyMap<string, string>;
                } | null;
              },
              GitCommandError | TaskFolderError
            > =>
              taskPlan === null
                ? gitWorkflow
                    .createWorktree({
                      cwd: projectCwd,
                      refName: worktreeBaseRef,
                      newRefName: input.branch,
                      baseRefName,
                      path: null,
                    })
                    .pipe(Effect.map((created) => ({ ...created.worktree, taskFolder: null })))
                : taskFolders
                    .create({
                      plan: taskPlan,
                      branch: input.branch,
                      projectStart: { refName: worktreeBaseRef, baseRefName },
                      baseBranch: input.baseRef,
                      startFromOrigin,
                      projectCommands: projectCommandsNow,
                    })
                    .pipe(
                      Effect.map((created) => {
                        // A layout command is handed the branch name, not the fetched commit.
                        startedFromOrigin =
                          !created.laidOutByProject &&
                          (startedFromOrigin || created.repositoriesStartedFromOrigin);
                        return {
                          path: created.taskFolder.projectPath,
                          refName: created.branch,
                          taskFolder: {
                            folder: created.taskFolder,
                            root: created.taskFolder.root,
                            createdBranchIn: created.createdBranchIn,
                          },
                        };
                      }),
                    ),
          ).pipe(asOperationFailed("Unable to create the worktree")),
        );
        const worktreePath = worktree.path;

        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            if (Cause.hasInterruptsOnly(cause))
              return Effect.failCause(cause as Cause.Cause<never>);
            const detail = redactProviderFailureText(errorMessage(Cause.squash(cause)));
            return Effect.logWarning(logMessage, {
              threadId: scope.thread.threadId,
              worktreePath,
              detail,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        const createdTaskFolder = worktree.taskFolder;
        const removeCreatedWorktreeRaw = Effect.suspend(
          (): Effect.Effect<unknown, GitCommandError | TaskFolderError> =>
            createdTaskFolder === null
              ? gitWorkflow
                  .removeWorktree({ cwd: projectCwd, path: worktreePath, force: true })
                  .pipe(
                    Effect.andThen(
                      Effect.suspend(() =>
                        gitWorkflow.deleteLocalBranch({
                          cwd: projectCwd,
                          refName: worktree.refName,
                          force: true,
                        }),
                      ),
                    ),
                  )
              : taskFolders.remove({
                  root: createdTaskFolder.root,
                  force: true,
                  forget: true,
                  projectCommands: projectCommandsNow,
                  deleteBranch: worktree.refName,
                  deleteBranchIn: createdTaskFolder.createdBranchIn,
                }),
        );
        const removeCreatedWorktree = removeCreatedWorktreeRaw.pipe(
          Effect.ignoreCause({ log: true }),
        );

        const recheckAttachment = Effect.fn("WorktreeMcpService.recheckAttachment")(function* () {
          const recheck = yield* loadThread(scope);
          if (recheck.thread.worktreePath !== null) {
            return yield* alreadyInWorktree(recheck.thread.worktreePath);
          }
          if (recheck.thread.archivedAt !== null) {
            return yield* failure(
              "invalid_request",
              `Thread '${scope.thread.threadId}' was archived before the handoff could be recorded.`,
            );
          }
          return recheck.thread;
        });
        const thread = yield* recheckAttachment().pipe(Effect.onError(() => removeCreatedWorktree));
        let setupScript: WorktreeMcpSetupScriptStatus = { status: "skipped" };
        const setupRequested = input.runSetupScript ?? true;
        // The saved setup script is the project's code too: below Full access it waits for a person.
        const setupWaitsForFullAccess =
          setupRequested &&
          TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode) ===
            "agent-below-full-access";
        const runSetup = setupRequested && !setupWaitsForFullAccess;
        const cancelSetupRunner = Effect.suspend(() =>
          setupScriptRunner.cancel(scope.thread.threadId),
        );
        const cancelSetup = runSetup
          ? cancelSetupRunner.pipe(Effect.ignoreCause({ log: true }))
          : Effect.void;
        const branchRef = `refs/heads/${worktree.refName}`;
        const checkouts =
          createdTaskFolder === null
            ? [{ repositoryPath: projectCwd, worktreePath }]
            : [
                ...createdTaskFolder.folder.repositories,
                ...(createdTaskFolder.folder.projectIsWorktree
                  ? [{ repositoryPath: projectCwd, worktreePath }]
                  : []),
              ];
        const resolveBranch = (cwd: string) => git.resolveCommit({ cwd, revision: branchRef });
        const startingTips = runSetup
          ? yield* Effect.forEach(checkouts, (checkout) =>
              resolveBranch(checkout.repositoryPath).pipe(
                Effect.map(({ commitSha }) => ({ ...checkout, commitSha })),
              ),
            ).pipe(Effect.result)
          : undefined;

        const rollBackSetup = Effect.gen(function* () {
          yield* cancelSetupRunner;
          if (startingTips === undefined)
            return yield* failure("operation_failed", "No starting branch tips were recorded.");
          const tips = yield* Effect.fromResult(startingTips);
          const inspect = Effect.fnUntraced(function* (cwd: string) {
            const original = tips.find((checkout) => checkout.worktreePath === cwd);
            if (original === undefined) return "No starting branch tip was recorded.";
            const branch = yield* resolveBranch(original.repositoryPath);
            const head = yield* git.resolveCommit({ cwd, revision: "HEAD" });
            if (branch.commitSha !== original.commitSha || head.commitSha !== original.commitSha)
              return "The setup script moved the branch or checkout tip.";
            const status = yield* git.execute({
              operation: "WorktreeMcpService.setupRollback.status",
              cwd,
              args: ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
            });
            return status.stdout.length > 0 || status.stdoutTruncated
              ? "The checkout has working tree changes."
              : null;
          });
          for (const tip of tips) {
            const keep = yield* inspect(tip.worktreePath);
            if (keep !== null) return yield* failure("operation_failed", keep);
          }
          if (createdTaskFolder !== null) {
            const removed = yield* taskFolders.remove({
              root: createdTaskFolder.root,
              force: false,
              forget: true,
              projectCommands: "request-not-permitted",
              deleteBranch: worktree.refName,
              deleteBranchIn: createdTaskFolder.createdBranchIn,
              inspect: ({ worktreePath }) =>
                inspect(worktreePath).pipe(
                  Effect.map((keep) => ({ keep, force: false })),
                  Effect.catch((error) =>
                    Effect.succeed({ keep: errorMessage(error), force: false }),
                  ),
                ),
            });
            if (removed.kept.length > 0) {
              return yield* failure(
                "operation_failed",
                removed.kept.map(({ path, reason }) => `${path}: ${reason}`).join("\n"),
              );
            }
            for (const cwd of createdTaskFolder.createdBranchIn.keys()) {
              if ((yield* git.listLocalBranchNames(cwd)).includes(worktree.refName))
                return yield* failure("operation_failed", `The branch remains in ${cwd}.`);
            }
            return;
          }
          const initial = tips[0];
          if (initial === undefined)
            return yield* failure("operation_failed", "No starting branch tip was recorded.");
          yield* gitWorkflow.removeWorktree({ cwd: projectCwd, path: worktreePath, force: false });
          const attached = yield* git.execute({
            operation: "WorktreeMcpService.setupRollback.listWorktrees",
            cwd: projectCwd,
            args: ["worktree", "list", "--porcelain", "-z"],
          });
          if (
            attached.stdoutTruncated ||
            attached.stdout.split("\0").includes(`branch ${branchRef}`)
          )
            return yield* failure(
              "operation_failed",
              "The branch is still checked out or could not be verified.",
            );
          yield* git.execute({
            operation: "WorktreeMcpService.setupRollback.deleteBranch",
            cwd: projectCwd,
            args: ["update-ref", "--no-deref", "-d", branchRef, initial.commitSha],
          });
          yield* git.invalidateRefs(projectCwd);
        });
        const cancelAndRemove = runSetup
          ? rollBackSetup.pipe(Effect.ignoreCause({ log: true }))
          : removeCreatedWorktree;
        const formatRollbackIncomplete = (cause: Cause.Cause<unknown>) =>
          ` Rollback incomplete for worktreePath '${worktreePath}' and branch '${worktree.refName}': ${redactProviderFailureText(errorMessage(Cause.squash(cause)))}`;
        const rollbackDetail = rollBackSetup.pipe(
          Effect.matchCause({
            onSuccess: () => "",
            onFailure: formatRollbackIncomplete,
          }),
        );
        const removeDetail = removeCreatedWorktreeRaw.pipe(
          Effect.matchCause({
            onSuccess: () => "",
            onFailure: formatRollbackIncomplete,
          }),
        );
        const failBeforeBind = Effect.fnUntraced(function* (error: WorktreeMcpFailure) {
          const remaining = runSetup ? yield* rollbackDetail : yield* removeDetail;
          return yield* remaining === "" ? error : failure(error.code, error.message + remaining);
        });
        let outputTail = "";
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        if (runSetup) {
          setupScript = yield* setupScriptRunner
            .runForThread({
              threadId: scope.thread.threadId,
              projectId: projection.thread.projectId,
              projectCwd,
              worktreePath,
              project: {
                id: project.id,
                workspaceRoot: project.workspaceRoot,
                scripts: project.scripts,
              },
              observeCompletion: {
                onOutputLine: (line) =>
                  Effect.sync(() => {
                    const cleaned = redactProviderFailureText(line);
                    const bytes = encoder.encode(
                      outputTail === "" ? cleaned : `${outputTail}\n${cleaned}`,
                    );
                    let start = Math.max(0, bytes.length - 4096);
                    while ((bytes[start]! & 0xc0) === 0x80) start++;
                    outputTail = decoder.decode(bytes.subarray(start));
                  }),
              },
            })
            .pipe(
              Effect.flatMap(
                Effect.fnUntraced(
                  function* (result): Effect.fn.Return<WorktreeMcpSetupScriptStatus> {
                    if (result.status === "no-script") return { status: "no-script" };
                    if (result.status === "skipped-for-link") return { status: "skipped" };
                    if (!result.async) {
                      const completed = yield* restore(
                        (result.completion ?? Effect.undefined).pipe(
                          Effect.timeoutOption(BLOCKING_SETUP_TIMEOUT),
                        ),
                      );
                      if (Option.isNone(completed)) {
                        return {
                          status: "failed",
                          detail: `The blocking setup script timed out after ${BLOCKING_SETUP_TIMEOUT}.`,
                        };
                      }
                      const exitCode = completed.value?.exitCode;
                      if (exitCode !== 0) {
                        return {
                          status: "failed",
                          detail:
                            exitCode == null
                              ? "The blocking setup script did not complete successfully."
                              : `The blocking setup script exited with code ${exitCode}.`,
                        };
                      }
                    }
                    return {
                      status: "started",
                      scriptName: result.scriptName,
                      terminalId: result.terminalId,
                    };
                  },
                ),
              ),
              reportFailed("worktree handoff setup script failed"),
              Effect.onInterrupt(() => cancelAndRemove),
            );
        }
        if (setupScript.status === "failed") {
          const remaining = yield* rollbackDetail;
          return yield* failure(
            "operation_failed",
            `${setupScript.detail}${remaining}${outputTail === "" ? "" : `\nSetup output tail:\n${outputTail}`}`,
          );
        }
        const continuationPrompt = input.continuationPrompt;

        const recheckAndBind = Effect.gen(function* () {
          if (runSetup) {
            yield* recheckAttachment().pipe(
              Effect.onError((cause) => (Cause.hasFails(cause) ? Effect.void : cancelAndRemove)),
              Effect.catch(failBeforeBind),
            );
          }
          return yield* threadManagement
            .dispatch({
              type: "thread.metadata.update",
              commandId: ids.commandId,
              threadId: scope.thread.threadId,
              branch: worktree.refName,
              worktreePath,
              expectedWorktreePath: null,
              // Binding detaches the session and ends the caller; a later send could lose the race.
              ...(continuationPrompt === undefined
                ? {}
                : {
                    continuation: {
                      messageId: ids.continuationMessageId,
                      text: continuationPrompt,
                    },
                  }),
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? // An interrupted dispatch may have committed the binding, so keep the checkout.
                    cancelSetup.pipe(Effect.andThen(Effect.failCause(cause as Cause.Cause<never>)))
                  : failBeforeBind(
                      failure(
                        "operation_failed",
                        `Unable to re-point the thread at the worktree: ${errorMessage(Cause.squash(cause))}`,
                      ),
                    ),
              ),
            );
        });

        const bound = yield* recheckAndBind;
        const continuation: WorktreeMcpContinuationStatus =
          continuationPrompt === undefined
            ? { status: "skipped" }
            : {
                status: "scheduled",
                delivery: bound.storedEvents.some(
                  ({ event }) => event.type === "run.created" && event.payload.status !== "queued",
                )
                  ? "started"
                  : "queued",
              };

        yield* vcsStatusBroadcaster
          .refreshStatus(worktreePath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);

        const result: WorktreeMcpHandoffResult = {
          worktreePath,
          branch: worktree.refName,
          baseRef,
          startedFromOrigin,
          setupScript,
          continuation,
          note: `${
            continuation.status === "scheduled"
              ? "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the queued continuation prompt then starts the next turn inside the worktree with the conversation preserved. The worktree is not removed automatically when the thread is deleted."
              : "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the conversation continues inside the worktree when the thread receives its next message. Pass continuationPrompt to resume automatically. The worktree is not removed automatically when the thread is deleted."
          }${
            setupWaitsForFullAccess
              ? " Project setup scripts do not run for a handoff from a thread below Full access."
              : ""
          }`,
        };
        return result;
      }),
    );
  });

  const handoff: WorktreeMcpService["Service"]["handoff"] = Effect.fn("WorktreeMcpService.handoff")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      // Acquire and register cleanup atomically so cancellation cannot strand the guard until restart.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if (handoffThreadsInFlight.has(scope.thread.threadId)) {
            return Effect.fail(
              failure(
                "handoff_in_progress",
                `A worktree handoff is already in progress for thread '${scope.thread.threadId}'.`,
              ),
            );
          }
          handoffThreadsInFlight.add(scope.thread.threadId);
          return restore(performHandoff(scope, input)).pipe(
            Effect.ensuring(
              Effect.sync(() => handoffThreadsInFlight.delete(scope.thread.threadId)),
            ),
          );
        }),
      );
    },
  );

  const status: WorktreeMcpService["Service"]["status"] = Effect.fn("WorktreeMcpService.status")(
    function* (callerScope) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const projection = yield* loadThread(scope);
      const project = yield* loadProject(scope, projection.thread.projectId);

      const defaultStartFromOrigin = yield* readDefaultStartFromOrigin(project.id);

      const cwd = projection.thread.worktreePath ?? project.workspaceRoot;
      const defaultBranch = yield* git.resolvePrimaryRemoteName(cwd).pipe(
        Effect.flatMap((remote) => git.resolveDefaultBranchName(cwd, remote)),
        Effect.orElseSucceed(() => null),
      );
      const saved = yield* serverSettings.getSettings.pipe(
        asOperationFailed("Unable to read project settings"),
      );
      const result: WorktreeMcpStatusResult = {
        projectId: project.id,
        threadId: projection.thread.id,
        defaultBranch,
        repositoryIdentity: project.repositoryIdentity ?? null,
        taskFolder:
          projection.thread.worktreePath === null
            ? null
            : yield* taskFolders
                .find(projection.thread.worktreePath)
                .pipe(asOperationFailed("Unable to read task folder")),
        scripts: resolveProjectScripts(saved, project),
        verifyGates: {
          approved: (saved.projectSettingsOverrides[project.id]?.verifyGates ?? []).map(
            ({ name }) => name,
          ),
          proposed: Option.isSome(enrichment)
            ? ((yield* enrichment.value.getAvailable(project.workspaceRoot, project.id))
                .proposedVerifyGates ?? [])
            : [],
        },
        setupActive: yield* (
          setupScriptRunner.isActive?.(projection.thread.id) ?? Effect.succeed(false)
        ),
        pullRequests: visibleThreadPullRequests(threadPullRequestsOf(projection.thread)),
        issues: projection.thread.issues ?? [],
        attached: projection.thread.worktreePath !== null,
        worktreePath: projection.thread.worktreePath,
        branch: projection.thread.branch,
        projectWorkspaceRoot: project.workspaceRoot,
        defaultStartFromOrigin,
      };
      return result;
    },
  );

  const listRefs: WorktreeMcpService["Service"]["listRefs"] = Effect.fn(
    "WorktreeMcpService.listRefs",
  )(function* ({ worktreePath, workspaceRoot, ...refs }) {
    // Storage cleanup removes a worktree but keeps its path on the thread.
    const cwd =
      worktreePath !== null && (yield* fileSystem.exists(worktreePath))
        ? worktreePath
        : workspaceRoot;
    return yield* gitWorkflow.listRefs({ ...refs, cwd });
  });

  return WorktreeMcpService.of({ handoff, status, listRefs });
});

export const layer: Layer.Layer<
  WorktreeMcpService,
  never,
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | GitVcsDriver.GitVcsDriver
  | GitWorkflowService.GitWorkflowService
  | WorktreeSetupRunner.WorktreeSetupRunner
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | TaskFolders.TaskFolders
> = Layer.effect(WorktreeMcpService, make);

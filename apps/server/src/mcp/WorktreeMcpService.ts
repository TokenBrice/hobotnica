import {
  CommandId,
  type GitCommandError,
  type NodeId,
  type OrchestratorMcpFailure,
  TaskFolderError,
  type ThreadId,
  type WorktreeMcpCleanupBatchResult,
  type WorktreeMcpCleanupChild,
  type WorktreeMcpCleanupInput,
  WorktreeMcpCleanupResult,
  MessageId,
  type ProjectId,
  type RunId,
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
import { ACTIVE_RUN_STATUSES } from "@hobotnica/shared/wireConstants";
import * as KeyedLock from "../lib/KeyedLock.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitManager from "../git/GitManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  hasWorkBlockingCleanup,
  isActiveChiefOfStaff,
} from "../orchestration-v2/orchestrator/threadLifecycleCommands.ts";
import { truncateUtf8Head } from "../orchestration-v2/storageCaps.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupRunner from "../project/WorktreeSetupRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  hasVerificationAuthority,
  type McpInvocationContext,
  type McpInvocationScope,
  type McpThreadInvocationScope,
} from "./McpInvocationContext.ts";
import { errorMessage, makeAccess } from "./orchestrator/access.ts";
import { formatSeatList } from "../git/sharedCheckoutGuard.ts";
import type { Caller } from "./threadAccess.ts";

const BLOCKING_SETUP_TIMEOUT = "10 minutes";
const CLEANUP_LABEL_BYTES = 96;

const cleanupKey = (...parts: ReadonlyArray<string>) =>
  parts.map((part) => `${part.length}:${part}`).join("");

// A decoded clientRequestId is trimmed, so a leading space keeps a batch receipt's key apart from
// any single-child id, including rows written before batches existed.
const batchReceiptKey = (clientRequestId: string, childThreadId: ThreadId) =>
  ` ${clientRequestId}|${childThreadId}`;

type WorktreeMcpCleanupSingleInput = Omit<
  WorktreeMcpCleanupInput,
  "threadId" | "taskIds" | "waveId" | "waveIds"
> & { readonly threadId: ThreadId };

type CleanupTarget = WorktreeMcpCleanupSingleInput & { readonly selector: "thread" | "batch" };

type WorktreeMcpCleanupCheckServices =
  | McpInvocationContext
  | ThreadManagementService.ThreadManagementService;

/** The `writesEnvironment` declaration's check, run again inside the receipt lock after any wait. */
type WorktreeMcpCleanupCheck = Effect.Effect<
  Caller,
  OrchestratorMcpFailure,
  WorktreeMcpCleanupCheckServices
>;

export class WorktreeMcpService extends Context.Service<
  WorktreeMcpService,
  {
    readonly cleanup: (
      scope: McpInvocationScope,
      check: WorktreeMcpCleanupCheck,
      input: WorktreeMcpCleanupSingleInput,
    ) => Effect.Effect<
      WorktreeMcpCleanupResult,
      WorktreeMcpFailure,
      WorktreeMcpCleanupCheckServices
    >;
    readonly cleanupBatch: (
      scope: McpInvocationScope,
      check: WorktreeMcpCleanupCheck,
      input: WorktreeMcpCleanupInput,
    ) => Effect.Effect<
      WorktreeMcpCleanupBatchResult,
      WorktreeMcpFailure,
      WorktreeMcpCleanupCheckServices
    >;
    readonly handoff: (
      scope: McpInvocationScope,
      input: WorktreeMcpHandoffInput,
      activeRunId: RunId | null,
    ) => Effect.Effect<WorktreeMcpHandoffResult, WorktreeMcpFailure>;
    readonly status: (
      scope: McpInvocationScope,
      options?: { readonly verbose?: boolean },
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

const asOperationFailed = (prefix: string) =>
  Effect.mapError((error: unknown) =>
    failure("operation_failed", `${prefix}: ${errorMessage(error, true)}`),
  );

const asCheckFailure = (error: OrchestratorMcpFailure): WorktreeMcpFailure =>
  failure(
    error.code === "capability_denied" || error.code === "thread_not_found"
      ? error.code
      : "operation_failed",
    error.message,
  );

const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const sql = yield* SqlClient.SqlClient;
  const cleanupRequests = yield* KeyedLock.make<string>();
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const setupScriptRunner = yield* WorktreeSetupRunner.WorktreeSetupRunner;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;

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
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error, true)}`,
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
    resumeRunId: RunId | null,
  ) {
    // A background subagent can call after its run ended. With no run to name in the binding, a run
    // the user starts during setup would lose its session.
    if (resumeRunId === null) {
      return yield* failure(
        "invalid_request",
        "A worktree handoff needs an active run on this thread. Call it from a running turn.",
      );
    }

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
    const localStatus = yield* gitManager
      .localStatus({ cwd: projectCwd }, { fresh: true, includeBranchChanges: false })
      .pipe(asOperationFailed("Unable to read git status"));
    if (!localStatus.isRepo) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    if (localStatus.hasWorkingTreeChanges && input.allowDirtyRoot !== true) {
      return yield* failure(
        "invalid_request",
        "The project root has uncommitted changes. Use allowDirtyRoot to branch from its committed state.",
      );
    }

    const localBranchNames = yield* git
      .listLocalBranchNames(projectCwd)
      .pipe(asOperationFailed("Unable to list branches"));
    if (localBranchNames.includes(input.branch)) {
      const existingRef = yield* git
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
    if (baseRef === undefined) {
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
    if (startFromOrigin) {
      const resolvedRemoteBase = yield* git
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
          gitManager
            .createWorktree({
              cwd: projectCwd,
              refName: worktreeBaseRef,
              newRefName: input.branch,
              baseRefName,
              path: null,
            })
            .pipe(
              Effect.map((created) => created.worktree),
              asOperationFailed("Unable to create the worktree"),
            ),
        );
        const worktreePath = worktree.path;

        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            if (Cause.hasInterruptsOnly(cause))
              return Effect.failCause(cause as Cause.Cause<never>);
            const detail = redactProviderFailureText(errorMessage(Cause.squash(cause), true));
            return Effect.logWarning(logMessage, {
              threadId: scope.thread.threadId,
              worktreePath,
              detail,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        const removeCreatedWorktreeRaw = Effect.suspend(() =>
          git.removeWorktree({ cwd: projectCwd, path: worktreePath, force: true }),
        ).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              git.deleteLocalBranch({
                cwd: projectCwd,
                refName: worktree.refName,
                force: true,
              }),
            ),
          ),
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
          TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread) ===
            "agent-below-full-access";
        const runSetup = setupRequested && !setupWaitsForFullAccess;
        const cancelSetupRunner = Effect.suspend(() =>
          setupScriptRunner.cancel(scope.thread.threadId),
        );
        const cancelSetup = runSetup
          ? cancelSetupRunner.pipe(Effect.ignoreCause({ log: true }))
          : Effect.void;
        const branchRef = `refs/heads/${worktree.refName}`;
        const checkouts = [{ repositoryPath: projectCwd, worktreePath }];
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
          const initial = tips[0];
          if (initial === undefined)
            return yield* failure("operation_failed", "No starting branch tip was recorded.");
          yield* git.removeWorktree({ cwd: projectCwd, path: worktreePath, force: false });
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
          ` Rollback incomplete for worktreePath '${worktreePath}' and branch '${worktree.refName}': ${redactProviderFailureText(errorMessage(Cause.squash(cause), true))}`;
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
                standalone: true,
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
              // Dispatch refuses it under the thread lock once another run owns the thread.
              continuation: { messageId: ids.continuationMessageId, resumeRunId },
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? // An interrupted dispatch may have committed the binding, so keep the checkout.
                    cancelSetup.pipe(Effect.andThen(Effect.failCause(cause as Cause.Cause<never>)))
                  : failBeforeBind(
                      failure(
                        "operation_failed",
                        `Unable to re-point the thread at the worktree: ${errorMessage(Cause.squash(cause), true)}`,
                      ),
                    ),
              ),
            );
        });

        const bound = yield* recheckAndBind;
        const continuationRun = bound.storedEvents.find(
          ({ event }) =>
            event.type === "run.created" &&
            event.payload.userMessageId === ids.continuationMessageId,
        )?.event;
        const continuation: WorktreeMcpContinuationStatus =
          continuationRun?.type === "run.created"
            ? {
                status: "scheduled",
                delivery: continuationRun.payload.status === "queued" ? "queued" : "started",
              }
            : { status: "skipped" };

        yield* vcsStatusBroadcaster
          .refreshStatus(worktreePath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(serviceScope));

        const result: WorktreeMcpHandoffResult = {
          worktreePath,
          branch: worktree.refName,
          baseRef,
          startedFromOrigin,
          setupScript,
          continuation,
          note: `${
            continuation.status === "scheduled"
              ? "Handoff recorded. This provider turn ends and work resumes in the new worktree. The worktree stays after the thread is deleted."
              : "Handoff recorded. The next message runs in the worktree. The worktree stays after the thread is deleted."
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
    function* (callerScope, input, activeRunId) {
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
          return restore(performHandoff(scope, input, activeRunId)).pipe(
            Effect.ensuring(
              Effect.sync(() => handoffThreadsInFlight.delete(scope.thread.threadId)),
            ),
          );
        }),
      );
    },
  );

  const status: WorktreeMcpService["Service"]["status"] = Effect.fn("WorktreeMcpService.status")(
    function* (callerScope, options) {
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
      const snapshot = yield* setupTracker.get(projection.thread.id);
      const setup =
        projection.thread.worktreePath !== null &&
        snapshot?.worktreePath === projection.thread.worktreePath
          ? snapshot
          : null;
      const stage = setup?.stages.find((entry) => entry.id === "setup-script");
      const script = setup?.setupScript;
      const scripts = resolveProjectScripts(saved, project);
      const pullRequests = visibleThreadPullRequests(threadPullRequestsOf(projection.thread));
      const issues = projection.thread.issues ?? [];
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
        scripts: scripts.map((entry) => entry.name),
        setupScript:
          stage === undefined
            ? null
            : {
                status: stage.status,
                detail: stage.detail,
                tail: stage.tail,
                ...(script
                  ? {
                      name: script.name,
                      terminalId: script.terminalId,
                      ...(script.async === undefined ? {} : { async: script.async }),
                      ...script.completion,
                    }
                  : {}),
              },
        setupActive:
          stage?.status === "running" ||
          (yield* setupScriptRunner.isActive(projection.thread.id, "setup")),
        pullRequests: pullRequests.map((link) => ({
          url: link.url,
          number: link.number,
          state: link.snapshot?.state ?? null,
        })),
        issues: issues.map((link) => ({ url: link.url, key: link.displayKey })),
        ...(options?.verbose === true ? { details: { scripts, pullRequests, issues } } : {}),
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
    return yield* git.listRefs({ ...refs, cwd });
  });

  const requireWrite = Effect.fn("WorktreeMcpService.requireWrite")(function* (
    scope: McpInvocationScope,
    requireLauncher = false,
  ) {
    yield* requireCapability(scope);
    const callerScope = yield* requireThreadScope(scope);
    const caller = yield* threadManagement
      .getThreadShell(callerScope.thread.threadId)
      .pipe(asOperationFailed("Unable to read caller"));
    if (
      callerScope.thread.subagent === true ||
      caller?.lineage.relationshipToParent === "subagent" ||
      !(yield* hasVerificationAuthority(scope, caller, threadManagement.getThreadShell).pipe(
        asOperationFailed("Unable to verify caller"),
      ))
    ) {
      return yield* failure(
        "capability_denied",
        "This action requires a local Full access / Default thread.",
      );
    }
    if (requireLauncher && !isActiveChiefOfStaff(caller)) {
      return yield* failure(
        "capability_denied",
        "Only an active Chief of Staff can clean up a thread it launched.",
      );
    }
    return callerScope.thread.threadId;
  });
  const taskError = (operation: "remove") => (error: { message: string }) =>
    new TaskFolderError({
      operation,
      detail: "cause" in error && typeof error.cause === "string" ? error.cause : error.message,
    });

  const checkLaunchedTarget = Effect.fnUntraced(function* (id: ThreadId) {
    const target = yield* threadManagement
      .getThreadShell(id)
      .pipe(asOperationFailed("Unable to check cleanup target"));
    if (target === null || target.deletedAt !== null || target.chiefOfStaffScope !== undefined)
      return yield* failure(
        "invalid_request",
        "Choose a live thread without a Chief of Staff role.",
      );
    if ((target.activeThreadWatches?.length ?? 0) > 0)
      return yield* failure("operation_failed", "The thread is still watching another thread.");
  });

  const runCleanup = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    callerId: ThreadId,
    input: CleanupTarget,
    check: WorktreeMcpCleanupCheck,
  ): Effect.fn.Return<
    WorktreeMcpCleanupResult,
    WorktreeMcpFailure,
    WorktreeMcpCleanupCheckServices
  > {
    const callerServices = yield* Effect.context<WorktreeMcpCleanupCheckServices>();
    const { thread } = yield* threadManagement
      .getThreadRecords(input.threadId, [])
      .pipe(asOperationFailed("Unable to read cleanup target"));
    const child =
      thread.lineage.parentThreadId === callerId &&
      thread.lineage.relationshipToParent === "subagent" &&
      thread.forkedFrom?.type === "node";
    const launched =
      input.selector === "thread" &&
      thread.launchedByThreadId === callerId &&
      thread.lineage.relationshipToParent === null;
    if (
      (!child && !launched) ||
      thread.worktreePath === null ||
      thread.branch === null ||
      thread.deletedAt !== null
    ) {
      return yield* failure(
        "invalid_request",
        input.selector === "batch"
          ? "Choose an app-owned child with a worktree."
          : "Choose a worktree of your app-owned child or a top-level thread you launched.",
      );
    }
    const { id, worktreePath, branch } = thread;
    if (launched) {
      yield* requireWrite(scope, true);
      yield* checkLaunchedTarget(id);
    }
    const completionCommandId =
      input.clientRequestId === undefined
        ? undefined
        : CommandId.make(
            `worktree-cleanup:completed:${cleanupKey(callerId, id, input.clientRequestId)}`,
          );
    const previous = thread.worktreeCleanupState;
    if (previous?.status === "pending" && previous.deleteBranch !== (input.deleteBranch ?? false))
      return yield* failure(
        "invalid_request",
        "Pending cleanup uses a different deleteBranch setting.",
      );
    // The thread can commit completion before the MCP request stores its reply.
    if (
      previous?.status === "completed" &&
      completionCommandId !== undefined &&
      (yield* threadManagement.hasAcceptedReceipt(completionCommandId))
    )
      return { checkouts: previous.checkouts, branches: previous.branches };
    if (launched && previous?.status !== "completed") {
      const records = yield* threadManagement
        .getThreadRecords(id, ["runs", "runtimeRequests", "subagents"], {
          runStatuses: ["queued", ...ACTIVE_RUN_STATUSES],
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(asOperationFailed("Unable to check thread activity"));
      if (hasWorkBlockingCleanup(records))
        return yield* failure("operation_failed", "The thread still has active or pending work.");
    }
    const requireNoScript = Effect.fnUntraced(function* (owner: ThreadId) {
      if (yield* setupScriptRunner.isActive(owner))
        return yield* failure("operation_failed", "A project script is still active.");
    });
    const requestId = yield* random.uuidV4().pipe(Effect.orDie);
    let revision = 0;
    return yield* taskFolders
      .cleanupMerged({
        threadId: id,
        worktreePath,
        branch,
        projectId: thread.projectId,
        deleteBranch: input.deleteBranch ?? false,
        ...(thread.worktreeCleanupState === undefined
          ? {}
          : { previous: thread.worktreeCleanupState }),
        // Runs before each removal, after every wait: with or without a receipt key.
        authorize: Effect.gen(function* () {
          yield* check.pipe(Effect.mapError(asCheckFailure), Effect.provideContext(callerServices));
          yield* requireNoScript(id);
          if (launched) yield* checkLaunchedTarget(id);
          yield* requireWrite(scope, launched);
        }).pipe(Effect.mapError(taskError("remove"))),
        checkSharer: (sharerId) =>
          requireNoScript(sharerId).pipe(Effect.mapError(taskError("remove"))),
        record: (state, options) =>
          threadManagement
            .dispatch({
              type: "thread.worktree-cleanup.record",
              commandId:
                state.status === "completed" && completionCommandId !== undefined
                  ? completionCommandId
                  : CommandId.make(`worktree-cleanup:${requestId}:${revision++}`),
              threadId: id,
              parentThreadId: callerId,
              expectedWorktreePath: worktreePath,
              expectedBranch: branch,
              state,
              ...(options?.retireSharers === true ? { retireSharers: true } : {}),
            })
            .pipe(Effect.asVoid, Effect.mapError(taskError("remove"))),
      })
      .pipe(asOperationFailed("Unable to clean up worktree"));
  });

  const cleanupResultJson = Schema.fromJsonString(WorktreeMcpCleanupResult);

  const cleanupTarget = Effect.fn("WorktreeMcpService.cleanupTarget")(function* (
    scope: McpInvocationScope,
    callerId: ThreadId,
    input: CleanupTarget,
    check: WorktreeMcpCleanupCheck,
  ): Effect.fn.Return<
    WorktreeMcpCleanupResult,
    WorktreeMcpFailure,
    WorktreeMcpCleanupCheckServices
  > {
    // Refuses a caller that already lost Full access before it queues on the lock below.
    yield* requireWrite(scope);
    const { clientRequestId } = input;
    if (clientRequestId === undefined) return yield* runCleanup(scope, callerId, input, check);
    const deleteBranch = input.deleteBranch === true ? 1 : 0;
    const receiptKey = sql`caller_thread_id = ${callerId} AND client_request_id = ${clientRequestId}`;
    const receiptError = asOperationFailed("Unable to save or read cleanup request");
    return yield* cleanupRequests.withLock(
      cleanupKey(callerId, clientRequestId),
      Effect.gen(function* () {
        // The lock can queue behind another cleanup: authority is proved again after that wait,
        // before any receipt access or removal.
        yield* check.pipe(Effect.mapError(asCheckFailure));
        yield* requireWrite(scope);
        yield* sql`
          INSERT INTO worktree_cleanup_requests (
            caller_thread_id, client_request_id, target_thread_id, delete_branch
          ) VALUES (${callerId}, ${clientRequestId}, ${input.threadId}, ${deleteBranch})
          ON CONFLICT (caller_thread_id, client_request_id) DO NOTHING
        `.pipe(receiptError);
        const [receipt] = yield* sql<{
          target_thread_id: string;
          delete_branch: number;
          result_json: string | null;
        }>`SELECT target_thread_id, delete_branch, result_json
           FROM worktree_cleanup_requests WHERE ${receiptKey}`.pipe(receiptError);
        if (receipt === undefined)
          return yield* failure("operation_failed", "The cleanup request record is missing.");
        if (receipt.target_thread_id !== input.threadId || receipt.delete_branch !== deleteBranch)
          return yield* failure(
            "invalid_request",
            "This clientRequestId already binds a different cleanup request.",
          );
        if (receipt.result_json !== null)
          return yield* Schema.decodeEffect(cleanupResultJson)(receipt.result_json).pipe(
            receiptError,
          );
        const result = yield* runCleanup(scope, callerId, input, check);
        if (result.reconciliationPending === true) return result;
        const encoded = yield* Schema.encodeEffect(cleanupResultJson)(result).pipe(receiptError);
        const hasMutation =
          result.checkouts.some((outcome) => outcome.status !== "kept") ||
          result.branches.some((outcome) => outcome.status !== "kept");
        // Refuse to acknowledge a pre-mutation `kept` result until its replay receipt is durable.
        return yield* sql`UPDATE worktree_cleanup_requests SET result_json = ${encoded} WHERE ${receiptKey}`.pipe(
          Effect.as(result),
          Effect.catch((error) =>
            hasMutation
              ? Effect.succeed({
                  ...result,
                  reconciliationPending: true as const,
                  reconciliationReason: error.message,
                })
              : Effect.fail(
                  failure("operation_failed", `Unable to save cleanup receipt: ${error.message}`),
                ),
          ),
        );
      }),
    );
  });

  const cleanup: WorktreeMcpService["Service"]["cleanup"] = Effect.fn("WorktreeMcpService.cleanup")(
    function* (scope, check, input) {
      const callerId = yield* requireWrite(scope);
      return yield* cleanupTarget(scope, callerId, { ...input, selector: "thread" }, check);
    },
  );

  const referenceFor = (target: {
    readonly taskId: NodeId;
    readonly seatIndex?: number;
    readonly label?: string;
  }): string =>
    target.seatIndex === undefined
      ? target.label === undefined
        ? `task ${target.taskId}`
        : `"${truncateUtf8Head(target.label, CLEANUP_LABEL_BYTES, "…")}"`
      : formatSeatList([
          {
            seatIndex: target.seatIndex,
            ...(target.label === undefined ? {} : { label: target.label }),
          },
        ]);

  const rowBase = (target: {
    readonly taskId: NodeId;
    readonly threadId: ThreadId | null;
    readonly seatIndex?: number;
    readonly label?: string;
  }) => ({
    taskId: target.taskId,
    threadId: target.threadId,
    ...(target.seatIndex === undefined ? {} : { seatIndex: target.seatIndex }),
    ...(target.label === undefined
      ? {}
      : { label: truncateUtf8Head(target.label, CLEANUP_LABEL_BYTES, "…") }),
  });

  const statusOf = (
    result: WorktreeMcpCleanupResult,
    deleteBranch: boolean,
  ): { status: "removed" | "already_removed" | "kept"; reason?: string } => {
    const considered = [...result.checkouts, ...(deleteBranch ? result.branches : [])];
    const firstKeptReason = considered.find((outcome) => outcome.status === "kept")?.reason;
    if (result.reconciliationPending === true) {
      const reason = result.reconciliationReason ?? firstKeptReason;
      return { status: "kept", ...(reason === undefined ? {} : { reason }) };
    }
    if (considered.every((outcome) => outcome.status === "already_removed")) {
      return { status: "already_removed" };
    }
    if (
      !considered.some((outcome) => outcome.status === "kept") &&
      considered.some((outcome) => outcome.status === "removed")
    ) {
      return { status: "removed" };
    }
    return {
      status: "kept",
      ...(firstKeptReason === undefined ? {} : { reason: firstKeptReason }),
    };
  };

  const cleanupOne = Effect.fn("WorktreeMcpService.cleanupOne")(function* (
    scope: McpInvocationScope,
    callerId: ThreadId,
    target: {
      readonly taskId: NodeId;
      readonly threadId: ThreadId | null;
      readonly seatIndex?: number;
      readonly label?: string;
      readonly skipReason?: string;
    },
    deleteBranch: boolean,
    clientRequestId: string | undefined,
    check: WorktreeMcpCleanupCheck,
  ): Effect.fn.Return<WorktreeMcpCleanupChild, never, WorktreeMcpCleanupCheckServices> {
    const skipped = (reason: string): WorktreeMcpCleanupChild => ({
      ...rowBase(target),
      status: "skipped",
      reason,
    });
    const failed = (failureValue: {
      readonly code: WorktreeMcpFailure["code"];
      readonly message: string;
    }): WorktreeMcpCleanupChild => ({
      ...rowBase(target),
      status: "failed",
      failure: failureValue,
    });
    return yield* Effect.gen(function* () {
      const childThreadId = target.threadId;
      if (target.skipReason !== undefined || childThreadId === null)
        return skipped(target.skipReason ?? "No child thread yet.");
      const shell = yield* threadManagement
        .getThreadShell(childThreadId)
        .pipe(asOperationFailed("Unable to read child"));
      if (shell !== null && shell.worktreePath === null) {
        return skipped(`${referenceFor(target)} has no worktree (shared checkout).`);
      }
      return yield* cleanupTarget(
        scope,
        callerId,
        {
          selector: "batch",
          threadId: childThreadId,
          deleteBranch,
          ...(clientRequestId === undefined
            ? {}
            : { clientRequestId: batchReceiptKey(clientRequestId, childThreadId) }),
        },
        check,
      ).pipe(
        Effect.map((result) => ({
          ...rowBase(target),
          ...statusOf(result, deleteBranch),
          result,
        })),
      );
    }).pipe(
      Effect.catch((error: WorktreeMcpFailure) => Effect.succeed(failed(error))),
      Effect.catchDefect((defect) =>
        Effect.succeed(
          failed({
            code: "operation_failed",
            message: `Unexpected failure while cleaning up: ${errorMessage(defect, true)}`,
          }),
        ),
      ),
    );
  });

  const cleanupBatch: WorktreeMcpService["Service"]["cleanupBatch"] = Effect.fn(
    "WorktreeMcpService.cleanupBatch",
  )(function* (scope, check, input): Effect.fn.Return<
    WorktreeMcpCleanupBatchResult,
    WorktreeMcpFailure,
    WorktreeMcpCleanupCheckServices
  > {
    const callerId = yield* requireWrite(scope);
    const access = makeAccess({ random, threadManagement, projects });
    const deleteBranch = input.deleteBranch === true;
    const clientRequestId = input.clientRequestId;
    let targets: ReadonlyArray<{
      readonly taskId: NodeId;
      readonly threadId: ThreadId | null;
      readonly seatIndex?: number;
      readonly label?: string;
      readonly skipReason?: string;
    }>;
    const waveIds = input.waveId === undefined ? input.waveIds : [input.waveId];
    if (waveIds !== undefined) {
      const byChild = new Map<ThreadId, (typeof targets)[number]>();
      for (const waveId of new Set(waveIds)) {
        const found = yield* access
          .findWave(callerId, waveId)
          .pipe(
            Effect.mapError((error) =>
              failure("operation_failed", `Unable to read wave: ${error.message}`),
            ),
          );
        if (found === undefined) {
          return yield* failure(
            "invalid_request",
            `No wave with id or clientRequestId ${waveId} on this thread.`,
          );
        }
        for (const member of found.members) {
          if (member.task_id === null || member.thread_id === null || byChild.has(member.thread_id))
            continue;
          byChild.set(member.thread_id, {
            taskId: member.task_id,
            threadId: member.thread_id,
            seatIndex: member.seat_index,
            ...(member.label === null ? {} : { label: member.label }),
          });
        }
      }
      targets = Array.from(byChild.values());
    } else {
      const taskIds = input.taskIds ?? [];
      const { subagents } = yield* threadManagement
        .getThreadRecords(callerId, ["subagents"], { subagentIds: taskIds })
        .pipe(
          Effect.mapError((error) =>
            failure("operation_failed", `Unable to read tasks: ${errorMessage(error, true)}`),
          ),
        );
      const byId = new Map(subagents.map((task) => [task.id, task]));
      const seenChildren = new Set<ThreadId>();
      const seenSkippedTasks = new Set<NodeId>();
      const taskTargets: Array<(typeof targets)[number]> = [];
      for (const taskId of taskIds) {
        const task = byId.get(taskId);
        if (task === undefined) {
          if (seenSkippedTasks.has(taskId)) continue;
          seenSkippedTasks.add(taskId);
          taskTargets.push({
            taskId,
            threadId: null,
            skipReason: `No task ${taskId} on this thread.`,
          });
          continue;
        }
        if (task.childThreadId === null) {
          if (seenSkippedTasks.has(taskId)) continue;
          seenSkippedTasks.add(taskId);
          taskTargets.push({
            taskId,
            threadId: null,
            ...(task.seatIndex === undefined ? {} : { seatIndex: task.seatIndex }),
            ...(task.title === null ? {} : { label: task.title }),
            skipReason: "No child thread yet.",
          });
          continue;
        }
        if (seenChildren.has(task.childThreadId)) continue;
        seenChildren.add(task.childThreadId);
        taskTargets.push({
          taskId,
          threadId: task.childThreadId,
          ...(task.seatIndex === undefined ? {} : { seatIndex: task.seatIndex }),
          ...(task.title === null ? {} : { label: task.title }),
        });
      }
      targets = taskTargets;
    }
    const children = yield* Effect.forEach(targets, (target) =>
      cleanupOne(scope, callerId, target, deleteBranch, clientRequestId, check),
    );
    return { children };
  });

  return WorktreeMcpService.of({ handoff, status, listRefs, cleanup, cleanupBatch });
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
  | GitManager.GitManager
  | WorktreeSetupRunner.WorktreeSetupRunner
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | TaskFolders.TaskFolders
  | SqlClient.SqlClient
> = Layer.effect(WorktreeMcpService, make).pipe(Layer.provide(WorktreeSetupTracker.layer));

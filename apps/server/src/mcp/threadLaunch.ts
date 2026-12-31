import { withWorkspaceModels } from "../provider/modelSupport.ts";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type ProjectId,
  type TaskFolderError,
  type ServerProvider,
  type ChatAttachment,
  type ProviderInteractionMode,
  type RuntimeMode,
  type OrchestrationV2ThreadShell,
  isDelegatedAppThread,
  trimAsciiWhitespace,
} from "@hobotnica/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import type * as ThreadWatchReactor from "../orchestration-v2/ThreadWatchReactor.ts";
import type * as ThreadWatchStore from "../orchestration-v2/ThreadWatchStore.ts";
import * as Claims from "../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@hobotnica/shared/projectSettings";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
} from "./delegatedTaskModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import type { StartedModes } from "./McpToolAccess.ts";
import type { McpThreadLaunchWorkspaceStrategy } from "./toolkits/project/tools.ts";
import { requireAdvertisedModel, validateModelOptions } from "./orchestrator/targets.ts";
import { requestedWatchStore, watchRun } from "./orchestrator/threads.ts";
import {
  assertLiveCaller,
  type Caller,
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
} from "./threadAccess.ts";

/** What `hobotnica_thread_launch` takes, once decoded. */
export interface ThreadLaunchInput {
  readonly projectId?: ProjectId | undefined;
  readonly scratch?: boolean | undefined;
  readonly title: string;
  readonly generateTitle?: boolean | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly workspaceStrategy?: McpThreadLaunchWorkspaceStrategy | undefined;
  readonly message?: string | undefined;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  readonly clientRequestId?: string | undefined;
  readonly watch?: boolean | undefined;
  readonly wakeGroup?: string | undefined;
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if ((yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. hobotnica_worktree_list shows them.",
  });
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/**
 * Branches from the checkout's current branch, as the composer does. Only an implicit worktree
 * can fall back to the shared checkout when there is no suitable base.
 */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
  options: { readonly allowDetachedHeadCommit: boolean },
): Effect.fn.Return<
  Extract<OrchestrationV2ThreadLaunchWorkspaceStrategy, { type: "worktree" }> | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" means there is no commit.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) {
    if (!options.allowDetachedHeadCommit) return undefined;
    const commitSha = trimAsciiWhitespace(commit.stdout);
    if (commitSha.length === 0) return yield* unreadable;
    // The commit is exact, so there is no newer remote version of it to fetch.
    return { type: "worktree" as const, baseRef: commitSha, startFromOrigin: false };
  }
  const branch = head?.exitCode === 0 ? trimAsciiWhitespace(head.stdout) : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off -- a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

const MAX_ACTIVE_COS_LAUNCHED_THREADS = 12;

// Parallel tool calls would otherwise all read the count before any of their launches commits.
const chiefOfStaffLaunches = Semaphore.makeUnsafe(1);

const invalidLaunch = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Runs before `ensureScratchProject`, which creates the project it returns. */
const assertChiefOfStaffTarget = Effect.fn("mcp.assertChiefOfStaffTarget")(function* (
  caller: Pick<OrchestrationV2ThreadShell, "projectId" | "chiefOfStaffScope">,
  input: Pick<ThreadLaunchInput, "projectId" | "scratch">,
) {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  if (caller.chiefOfStaffScope === "global") {
    if (
      input.projectId !== undefined &&
      input.projectId !== caller.projectId &&
      !(yield* folders.isScratchProject(input.projectId))
    )
      return yield* invalidLaunch(
        "Global Chief of Staff can launch top-level threads only in its own project or Scratch; message a repo Chief of Staff with hobotnica_thread_send instead.",
      );
    return;
  }
  if (
    (input.projectId !== undefined && input.projectId !== caller.projectId) ||
    (input.scratch === true && !(yield* folders.isScratchProject(caller.projectId)))
  )
    return yield* invalidLaunch(
      "A project Chief of Staff can launch top-level threads only in its own project.",
    );
});

const assertMayLaunch = ({ caller, scope }: Caller) =>
  scope.thread !== undefined &&
  (scope.thread.subagent === true ||
    caller?.chiefOfStaffScope === undefined ||
    isDelegatedAppThread(caller))
    ? Effect.fail(
        invalidLaunch(
          "Agents inside a thread cannot create top-level threads; use delegate_task to spawn a child agent instead.",
        ),
      )
    : Effect.void;

/** Options the caller already runs with, so a launch on the same instance may repeat them. */
const heldOptions = ({ caller }: Caller, { instanceId }: ModelSelection) =>
  caller?.modelSelection.instanceId === instanceId ? caller.modelSelection.options : undefined;

/** Starts a top-level thread for a caller outside any thread, or for a Chief of Staff thread. */
export const launchThread = Effect.fnUntraced(function* (
  input: ThreadLaunchInput,
  { runtimeMode, interactionMode, linkOrigin }: StartedModes,
  threadWatches: ThreadWatchStore.ThreadWatchStore["Service"] | undefined,
  threadWatchReactor?: ThreadWatchReactor.ThreadWatchReactor["Service"],
) {
  const context = yield* readCaller();
  const { caller, scope } = context;
  yield* assertMayLaunch(context);
  const attachments = input.attachments ?? [];
  // An idle thread has no run, so it would not count against the launch cap.
  if (caller !== undefined && !input.message?.trim() && attachments.length === 0)
    return yield* invalidLaunch(
      "Chief of Staff launches require an initial message or attachments.",
    );
  // Checked before the launch, so a refused watch creates no thread.
  const watchStore = yield* requestedWatchStore(input, {
    threadWatches,
    fromThread: caller !== undefined,
    byDefault: true,
  });
  // A retry with the same key replays the first launch: the ids derive
  // from the caller and the key, and the launch service replays a
  // command it already accepted.
  const commandId =
    input.clientRequestId === undefined
      ? yield* newCommandId()
      : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
  const threadId = ThreadId.make(commandId);
  const messageId = MessageId.make(commandId);
  if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Title generation requires a message or attachments. No thread was created.",
    });
  const schemaProblem =
    input.outputSchema === undefined
      ? null
      : outputRequestProblem(input.outputSchema, {
          text: input.message ?? "",
          attachments: input.attachments,
        });
  if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
    });
  if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A new thread accepts only pending attachment uploads.",
    });
  if (
    input.scratch === true &&
    (input.projectId !== undefined || input.workspaceStrategy !== undefined)
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
    });
  if (caller !== undefined) yield* assertChiefOfStaffTarget(caller, input);
  const projectId =
    input.scratch === true
      ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
          Effect.flatMap((folders) => folders.ensureScratchProject),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.message,
              }),
          ),
        )).projectId
      : yield* resolveProjectId(context, input.projectId);
  // A retry of an accepted launch replays it: it keeps the model it started
  // with and skips the checks only a new launch needs, which the project
  // may no longer pass, such as a base branch deleted since.
  const readLaunched = Effect.gen(function* () {
    if (input.clientRequestId === undefined) return undefined;
    const launched = yield* context.threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(unavailable));
    if (launched === null || launched.deletedAt !== null) return undefined;
    if (launched.projectId !== projectId)
      return yield* invalidLaunch("A launch retry must use the original project.");
    return launched;
  });
  const launchedModel = (yield* readLaunched)?.modelSelection;
  const replaying = launchedModel !== undefined;
  const project =
    replaying && input.workspaceStrategy?.type !== "existing_worktree"
      ? undefined
      : yield* Project.ProjectService.pipe(
          Effect.flatMap((projects) => projects.getById(projectId)),
          Effect.mapError(unavailable),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "The project was not found.",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
  const workspaceStrategy =
    project !== undefined && input.workspaceStrategy?.type === "existing_worktree"
      ? {
          ...input.workspaceStrategy,
          worktreePath: yield* projectWorktreePath(
            project.workspaceRoot,
            input.workspaceStrategy.worktreePath,
          ),
        }
      : input.workspaceStrategy;
  let validatedModelSelection = input.modelSelection;
  if (!replaying && input.modelSelection !== undefined) {
    const requestedSelection = input.modelSelection;
    const { instanceId, model } = requestedSelection;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    // The thread runs in this folder, whose own provider config can add models.
    const cwd =
      workspaceStrategy?.type === "existing_worktree"
        ? workspaceStrategy.worktreePath
        : project?.workspaceRoot;
    const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
      providers: ReadonlyArray<ServerProvider>,
    ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
      const provider = withWorkspaceModels(providers, cwd).find(
        (candidate) => candidate.instanceId === instanceId,
      );
      // Checked with the same provider snapshot that validates the options below.
      yield* refuseAgentModePick({
        callerRuntimeMode: context.limits.runtimeMode,
        picked: requestedSelection.options,
        descriptors: providerOptionDescriptors(provider),
        held: heldOptions(context, requestedSelection),
      });
      if (provider === undefined) return requestedSelection;
      yield* requireAdvertisedModel(provider, model);
      const options = yield* validateModelOptions(provider, model, requestedSelection.options);
      return options === undefined || options === requestedSelection.options
        ? requestedSelection
        : { ...requestedSelection, options };
    });
    const checked = validateSelection(yield* registry.getProviders);
    validatedModelSelection = yield* cwd === undefined
      ? checked
      : checked.pipe(
          Effect.catchIf(
            (error) => error.code === "model_unavailable",
            () =>
              Project.ProjectService.pipe(
                Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                Effect.flatMap((scanCwd) =>
                  registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                ),
                Effect.flatMap(validateSelection),
              ),
          ),
        );
  }
  const projectSettings =
    replaying || project === undefined
      ? undefined
      : yield* ServerSettings.ServerSettingsService.pipe(
          Effect.flatMap((settings) => settings.getSettings),
          Effect.mapError(unavailable),
          Effect.map((settings) => resolveProjectSettings(settings, projectId, project).settings),
        );
  // Omitted workspaces follow the composer's new-thread default: the setting, else the
  // project's hobotnica.json or t3.json. A Chief of Staff's parallel launches get worktrees.
  const projectFile =
    projectSettings === undefined || project === undefined
      ? null
      : yield* ProjectFileLoader.ProjectFileLoader.pipe(
          Effect.flatMap((files) => files.load(project.workspaceRoot)),
          Effect.map(Option.getOrNull),
        );
  const isolatesByDefault =
    caller !== undefined &&
    workspaceStrategy === undefined &&
    input.scratch !== true &&
    !(yield* (yield* ManagedProjectFolders.ManagedProjectFolders).isScratchProject(projectId));
  const worktreeByDefault =
    workspaceStrategy === undefined &&
    projectSettings !== undefined &&
    (isolatesByDefault ||
      (projectSettings.defaultThreadEnvMode ??
        resolveProjectFileBackedSetting("defaultThreadEnvMode", null, projectFile).value) ===
        "worktree");
  let strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
  if (workspaceStrategy?.type === "worktree" || worktreeByDefault) {
    const defaults =
      workspaceStrategy?.baseRef === undefined && project !== undefined
        ? yield* defaultWorktreeStrategy(project.workspaceRoot, {
            allowDetachedHeadCommit: caller !== undefined,
          })
        : undefined;
    // On replay the accepted run supplies its original workspace preparation. Do not resolve HEAD again.
    const baseRef =
      workspaceStrategy?.baseRef ?? defaults?.baseRef ?? (replaying ? "HEAD" : undefined);
    if (baseRef === undefined && workspaceStrategy !== undefined)
      return yield* invalidLaunch(
        'A worktree needs a Git repository with a commit. Check out a branch, pass baseRef, or use workspaceStrategy: { type: "root" }.',
      );
    if (baseRef !== undefined) {
      strategy = {
        ...workspaceStrategy,
        type: "worktree",
        baseRef,
        startFromOrigin:
          workspaceStrategy?.startFromOrigin ??
          defaults?.startFromOrigin ??
          projectSettings?.newWorktreesStartFromOrigin,
      };
    }
  } else {
    strategy = workspaceStrategy;
  }
  // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
  if (!replaying && strategy?.type === "worktree")
    yield* ThreadLaunch.ThreadLaunchService.pipe(
      Effect.flatMap((launches) =>
        launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
      ),
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
          }),
      ),
    );
  // A caller outside a thread has nothing to inherit, so it starts with the
  // project's effective defaults, as the composer does. Its mode stays
  // within the ceiling it was approved with. A Chief of Staff falls back to its own model.
  const modelSelection =
    validatedModelSelection ??
    launchedModel ??
    projectSettings?.defaultModelSelection ??
    caller?.modelSelection;
  if (modelSelection === undefined)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
    });
  const providers = replaying ? [] : yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  // A project default or the caller's own model can carry an agent mode no one picked in this call.
  const assertModelWithinLimits = (current: Caller) =>
    replaying
      ? Effect.void
      : refuseAgentModePick({
          callerRuntimeMode: current.limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            withWorkspaceModels(
              providers,
              strategy?.type === "existing_worktree"
                ? strategy.worktreePath
                : project?.workspaceRoot,
            ).find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held: heldOptions(current, modelSelection),
        }).pipe(
          Effect.mapError((error) =>
            input.modelSelection === undefined
              ? new OrchestratorMcpFailure({
                  code: error.code,
                  message: `The default model selection was refused. ${error.message} Pass modelSelection without it.`,
                })
              : error,
          ),
        );
  yield* assertModelWithinLimits(context);
  let startedRuntimeMode =
    projectSettings !== undefined && input.runtimeMode === undefined
      ? yield* resolveRuntimeMode(runtimeMode, projectSettings.defaultRuntimeMode).pipe(
          Effect.orElseSucceed(() => runtimeMode),
        )
      : runtimeMode;
  if (!replaying) {
    startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
      modelSelection,
      supportedRuntimeModes: providers.find(
        (provider) => provider.instanceId === modelSelection.instanceId,
      )?.supportedRuntimeModes,
    });
  }
  const preferredInteractionMode =
    projectSettings === undefined
      ? undefined
      : (projectSettings.projectSettingsOverrides[projectId]?.defaultInteractionMode ??
        projectFile?.defaultInteractionMode ??
        projectSettings.defaultInteractionMode);
  const startedInteractionMode =
    input.interactionMode === undefined && preferredInteractionMode === "plan"
      ? "plan"
      : interactionMode;
  const launch = ThreadMessageIntake.launchThread({
    commandId,
    threadId,
    projectId,
    title: input.title,
    ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
    ...(input.generateTitle === true ? {} : { titleRenamed: true }),
    modelSelection,
    selectionSource: input.modelSelection === undefined ? "default" : "explicit",
    runtimeMode: startedRuntimeMode,
    interactionMode: startedInteractionMode,
    workspaceStrategy: strategy ?? { type: "root" },
    ...(input.message === undefined && attachments.length === 0
      ? {}
      : {
          initialMessage: {
            messageId,
            text: input.message ?? "",
            attachments,
            ...(caller === undefined ? {} : { senderThreadId: caller.id }),
            ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          },
        }),
    createdBy: "agent",
    creationSource: "mcp",
    ...(linkOrigin === undefined ? {} : { linkOrigin }),
    ...(caller === undefined ? {} : { launchedByThreadId: caller.id }),
  }).pipe(
    Effect.mapError((error) => {
      if (error._tag === "AttachmentClaimError") {
        return new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: error.message,
        });
      }
      if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
        return new OrchestratorMcpFailure({
          code: "invalid_request",
          message: error.message,
        });
      }
      return unavailable();
    }),
  );
  // The wait for the permit can outlast the role, project and modes checked above, and a
  // concurrent call with the same key may have launched this thread meanwhile.
  const launchAsChiefOfStaff = Effect.fn("mcp.launchAsChiefOfStaff")(function* (
    launcherId: ThreadId,
  ) {
    const current = yield* readCaller();
    yield* assertLiveCaller(current);
    yield* assertMayLaunch(current);
    if (current.caller !== undefined)
      yield* assertChiefOfStaffTarget(current.caller, { projectId });
    yield* resolveRuntimeMode(current.limits.runtimeMode, startedRuntimeMode);
    yield* resolveInteractionMode(current.limits.interactionMode, startedInteractionMode);
    yield* assertModelWithinLimits(current);
    if ((yield* readLaunched) === undefined) {
      const active = yield* context.threads
        .countActiveLaunchedByThreadId(launcherId)
        .pipe(Effect.mapError(unavailable));
      if (active >= MAX_ACTIVE_COS_LAUNCHED_THREADS)
        return yield* invalidLaunch(
          `This Chief of Staff already has ${MAX_ACTIVE_COS_LAUNCHED_THREADS} active launched threads, the most allowed. No thread was created. Wait for one to finish, or message one with hobotnica_thread_send.`,
        );
    }
    return yield* launch;
  });
  const result = yield* caller === undefined
    ? launch
    : chiefOfStaffLaunches.withPermits(1)(launchAsChiefOfStaff(caller.id));
  const thread = result.projection.thread;
  const run = result.projection.runs.find((run) => run.userMessageId === messageId);
  const watch =
    caller === undefined || watchStore === undefined
      ? {}
      : run === undefined
        ? { watching: false }
        : yield* watchRun(
            watchStore,
            {
              watchId: `watch:launch:${thread.id}:${run.id}`,
              watcherThreadId: caller.id,
              targetThreadId: thread.id,
              targetRunId: run.id,
              wakeGroup: input.wakeGroup ?? null,
            },
            threadWatchReactor,
          );
  return {
    threadId: thread.id,
    link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
    projectId: thread.projectId,
    modelSelection: thread.modelSelection,
    runId: run?.id ?? null,
    status: run?.status ?? null,
    ...watch,
  };
});

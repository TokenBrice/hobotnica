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
  resolveRuntimeMode,
} from "./delegatedTaskModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import type { StartedModes } from "./McpToolAccess.ts";
import { requireAdvertisedModel, validateModelOptions } from "./orchestrator/targets.ts";
import { newCommandId, readCaller, resolveProjectId, unavailable } from "./threadAccess.ts";

/** What `hobotnica_thread_launch` takes, once decoded. */
export interface ThreadLaunchInput {
  readonly projectId?: ProjectId | undefined;
  readonly scratch?: boolean | undefined;
  readonly title: string;
  readonly generateTitle?: boolean | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly workspaceStrategy?: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
  readonly message?: string | undefined;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  readonly clientRequestId?: string | undefined;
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

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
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
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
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
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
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

/** Starts a top-level thread for a caller outside any thread, or for a Chief of Staff thread. */
export const launchThread = Effect.fnUntraced(function* (
  input: ThreadLaunchInput,
  { runtimeMode, interactionMode, linkOrigin }: StartedModes,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const context = yield* readCaller();
  const { caller } = context;
  if (
    scope.thread !== undefined &&
    (scope.thread.subagent === true ||
      caller?.chiefOfStaffScope === undefined ||
      isDelegatedAppThread(caller))
  )
    return yield* invalidLaunch(
      "Agents inside a thread cannot create top-level threads; use delegate_task to spawn a child agent instead.",
    );
  // A retry with the same key replays the first launch: the ids derive
  // from the caller and the key, and the launch service replays a
  // command it already accepted.
  const commandId =
    input.clientRequestId === undefined
      ? yield* newCommandId()
      : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
  const threadId = ThreadId.make(commandId);
  const messageId = MessageId.make(commandId);
  const attachments = input.attachments ?? [];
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
  const launched =
    input.clientRequestId === undefined
      ? null
      : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  const launchedModel =
    launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
  const replaying = launchedModel !== undefined;
  if (launched !== null && replaying && launched.projectId !== projectId)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "A launch retry must use the original project.",
    });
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
        held: undefined,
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
  const requestedStrategy =
    workspaceStrategy === undefined &&
    project !== undefined &&
    projectSettings !== undefined &&
    (isolatesByDefault ||
      (projectSettings.defaultThreadEnvMode ??
        resolveProjectFileBackedSetting("defaultThreadEnvMode", null, projectFile).value) ===
        "worktree")
      ? yield* defaultWorktreeStrategy(project.workspaceRoot)
      : workspaceStrategy;
  // An omitted startFromOrigin follows the new-worktree setting, as the composer and
  // hobotnica_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
  const strategy =
    projectSettings !== undefined &&
    requestedStrategy?.type === "worktree" &&
    requestedStrategy.startFromOrigin === undefined
      ? {
          ...requestedStrategy,
          startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
        }
      : requestedStrategy;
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
  let startedRuntimeMode =
    projectSettings !== undefined && input.runtimeMode === undefined
      ? yield* resolveRuntimeMode(runtimeMode, projectSettings.defaultRuntimeMode).pipe(
          Effect.orElseSucceed(() => runtimeMode),
        )
      : runtimeMode;
  if (!replaying) {
    const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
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
  const result = yield* caller === undefined || replaying
    ? launch
    : context.threads.countActiveLaunchedByThreadId(caller.id).pipe(
        Effect.mapError(unavailable),
        Effect.filterOrFail(
          (active) => active < MAX_ACTIVE_COS_LAUNCHED_THREADS,
          () =>
            invalidLaunch(
              `This Chief of Staff already has ${MAX_ACTIVE_COS_LAUNCHED_THREADS} active launched threads, the most allowed. No thread was created. Wait for one to finish, or message one with hobotnica_thread_send.`,
            ),
        ),
        Effect.andThen(launch),
        chiefOfStaffLaunches.withPermits(1),
      );
  const thread = result.projection.thread;
  const run = result.projection.runs.find((run) => run.userMessageId === messageId);
  return {
    threadId: thread.id,
    link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
    projectId: thread.projectId,
    modelSelection: thread.modelSelection,
    runId: run?.id ?? null,
    status: run?.status ?? null,
  };
});

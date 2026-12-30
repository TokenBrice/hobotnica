import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as DrainService from "../orchestration-v2/DrainService.ts";
import * as Stream from "effect/Stream";
import * as NativeChildWorkQuery from "../orchestration-v2/NativeChildWorkQuery.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as SubagentActivityHub from "../orchestration-v2/SubagentActivityHub.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThemeSyncService from "../bridge/ThemeSyncService.ts";
import * as ClaudeVilleBridge from "../bridge/ClaudeVilleBridge.ts";
import * as CockpitUiCommandHub from "../bridge/CockpitUiCommandHub.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as DashboardUsageCache from "../provider/DashboardUsageCache.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceSessionService from "../voice/VoiceSessionService.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LocalAuth from "../security/LocalAuth.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import {
  CommandId,
  OrchestrationDispatchCommandError,
  SourceControlRepositoryError,
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  AuthProvidersManageScope,
  OrchestrationSearchThreadsError,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2SubagentTelemetryError,
  OrchestrationV2ThreadLaunchError,
  type SubagentTelemetryEntry,
  type ProjectMutation,
  ProjectMutationError,
  ProviderSetupError,
  ServerDrainError,
  type ServerProvider,
  type FilesystemBrowseFailure,
  FilesystemBrowseError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  SOURCE_CONTROL_MEDIA_ASSET,
  type PullRequestRef,
  WS_METHODS,
  WsRpcGroup,
} from "@hobotnica/contracts";
import { loadOlderSettledThreadsPage } from "../orchestration-v2/ShellStream.ts";
import { projectThreadProjectionForWire } from "../orchestration-v2/WireProjection.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import {
  deriveProviderInstanceConfigMap,
  seedLocalGlmInstance,
} from "../provider/ProviderInstanceRegistryHydration.ts";
import { issueAssetUrl, issueMarkdownMediaUrls } from "../assets/AssetAccess.ts";
import { deletePendingAttachment, issueAttachmentUploadUrl } from "../assets/AttachmentUpload.ts";
import { mutateProjectWithClone } from "../project/ProjectMutation.ts";
import { RpcInstrumentation } from "../observability/RpcInstrumentation.ts";
import { pullRequestSyncKey } from "../pullRequest/pullRequestSyncKey.ts";
import { isNetworkPath } from "@hobotnica/shared/path";
import { getQuotaPoolAggregates } from "../orchestration-v2/QuotaRoutingService.ts";
import {
  workspaceSnapshotOrCatalog,
  machineCatalogNames,
  withConfigUsageCommands,
  machineCatalogDigest,
  withoutWorkspaceSnapshots,
  makeServerConfigStream,
} from "./WsConfigStream.ts";
import {
  summarizeSubagentWithOverlay,
  displayShellOptions,
  subscribeOrchestrationV2Thread,
  subscribeOrchestrationV2Shell,
} from "./WsOrchestrationStreams.ts";

function unexpectedCompatibilityError(error: never): never {
  throw new Error(`Unhandled compatibility error: ${String(error)}`);
}

function filesystemBrowseFailureContext(error: WorkspaceEntries.WorkspaceEntriesBrowseError): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
  readonly pathMissing?: boolean;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "read_directory_failed",
        parentPath: error.parentPath,
        ...(error.pathMissing ? { pathMissing: true } : {}),
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

// Middleware added later wraps middleware added earlier, so instrumentation wraps authorization.
export const ServerWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation);

// Decoded wire inputs never hold undefined; this only narrows their optional keys.
const definedFields = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as {
    [K in keyof T as undefined extends T[K] ? never : K]: T[K];
  } & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };

const THREAD_LAUNCH_FAILURE_OPERATIONS: Partial<Record<string, string>> = {
  AttachmentClaimError: "claim-attachments",
  ThreadManagementProviderInstanceDisabledError: "validate-provider",
  ThreadLaunchBaseRefError: "validate-branch",
  ThreadLaunchBranchExistsError: "validate-branch",
  ThreadLaunchBranchConflictError: "validate-branch",
  ThreadLaunchNotRepositoryError: "validate-branch",
};

const optionalService = <I, S>(service: Context.Key<I, S>) =>
  Effect.map(Effect.serviceOption(service), Option.getOrUndefined);

/** The services the RPC handlers can run without. A new one is added here and nowhere else. */
export const resolveWsOptionalServices = Effect.all({
  drain: optionalService(DrainService.DrainService),
  subagentActivityHub: optionalService(SubagentActivityHub.SubagentActivityHub),
  projectionStore: optionalService(ProjectionStore.ProjectionStoreV2),
  claudeVilleBridge: optionalService(ClaudeVilleBridge.ClaudeVilleBridge),
  themeSync: optionalService(ThemeSyncService.ThemeSyncService),
  dashboardUsage: optionalService(DashboardUsageCache.DashboardUsageCache),
  cockpitUiCommandHub: optionalService(CockpitUiCommandHub.CockpitUiCommandHub),
  repositoryIdentityResolver: optionalService(
    RepositoryIdentityResolver.RepositoryIdentityResolver,
  ),
  sourceControlRepositories: optionalService(
    SourceControlRepositoryService.SourceControlRepositoryService,
  ),
  providerInstanceMutator: optionalService(
    ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  ),
  providerAuth: optionalService(ProviderAuthService.ProviderAuthService),
});

export const makeLayerWsRpc = (
  currentSession: LocalAuth.LocalAuthSession,
  settingsClient: ServerSettings.SettingsClient,
  optionalServices: Effect.Success<typeof resolveWsOptionalServices>,
) =>
  ServerWsRpcGroup.toLayer(
    Effect.gen(function* () {
      const {
        drain,
        subagentActivityHub,
        projectionStore,
        claudeVilleBridge,
        themeSync,
        dashboardUsage,
        cockpitUiCommandHub,
        repositoryIdentityResolver,
        sourceControlRepositories,
        providerInstanceMutator,
        providerAuth,
      } = optionalServices;
      const sql = yield* SqlClient.SqlClient;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const intakeContext = yield* Effect.context<
        | ThreadManagementService.ThreadManagementService
        | ThreadLaunchService.ThreadLaunchService
        | FileSystem.FileSystem
        | ServerConfig.ServerConfig
        | ServerSettings.ServerSettingsService
        | DocumentText.DocumentText
      >();
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const projectService = yield* ProjectService.ProjectService;
      const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const commandOutputHub = yield* CommandOutputHub.CommandOutputHub;
      const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
      const threadViewers = yield* ThreadViewers.ThreadViewers;
      const secretRequests = yield* SecretRequests.SecretRequests;
      const pullRequests = yield* PullRequestService.PullRequestService;
      const pullRequestSync = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      const resolvePullRequestSyncKey = (reference: PullRequestRef) =>
        reference.host !== undefined && reference.repository.includes("/")
          ? Effect.succeed(pullRequestSyncKey(reference))
          : projectService.getShell(reference.projectId).pipe(
              Effect.map((project) =>
                pullRequestSyncKey(reference, Option.getOrUndefined(project)?.repositoryIdentity),
              ),
              Effect.orElseSucceed(() => null),
            );
      const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      const nativeChildWork = yield* NativeChildWorkQuery.NativeChildWorkQuery;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const currentSessionId = currentSession.sessionId;
      const voice = yield* VoiceSessionService.VoiceSessionService;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
      const withPullRequestViewer = pullRequests.withRoutingCredential;
      const { withDashboardUsage, subscribeServerConfig } = yield* makeServerConfigStream(
        settingsClient,
        { drain, themeSync, dashboardUsage },
      );

      const mutateProject = Effect.fn("ws.projects.mutate")(function* (mutation: ProjectMutation) {
        return yield* mutateProjectWithClone(projectService, projectCloneTracker, mutation);
      });

      const refreshGitStatus = (cwd: string) =>
        vcsStatusBroadcaster
          .refreshStatus(cwd)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

      const providerAuthUnavailable = (
        instanceId: Parameters<
          ProviderAuthService.ProviderAuthService["Service"]["logout"]
        >[0]["instanceId"],
        operation: string,
      ) =>
        new ProviderSetupError({
          instanceId,
          operation,
          detail: "Provider authentication service is not available on this server.",
        });

      const localOwner =
        currentSession.subject === "local-owner" || currentSession.subject === "local-browser";
      const ownerConnection = localOwner ? Symbol() : undefined;
      const presenceConnection = ownerConnection ?? Symbol();

      // Workstation integrations act on this machine, so only a local owner session may call them.
      const ownerOnly = <A, E, R>(use: (connection: symbol) => Effect.Effect<A, E, R>) =>
        ownerConnection === undefined
          ? Effect.fail(
              new EnvironmentAuthorizationError({
                message: "A local owner session is required for this workstation integration.",
                requiredScope: AuthOrchestrationOperateScope,
              }),
            )
          : use(ownerConnection);

      const ownerDrain = (
        use: (
          service: DrainService.DrainService["Service"],
        ) => Effect.Effect<import("@hobotnica/contracts").ServerDrainState, ServerDrainError>,
      ) =>
        localOwner && drain !== undefined
          ? use(drain)
          : Effect.fail(
              new ServerDrainError({
                message: "A local owner session is required for fleet drain.",
              }),
            );

      return ServerWsRpcGroup.of({
        [WS_METHODS.voiceGetStatus]: () => ownerOnly(() => voice.getStatus),
        [WS_METHODS.voiceCaptureSession]: (input) =>
          Stream.unwrap(
            ownerOnly((connection) => Effect.succeed(voice.captureSession(connection, input))),
          ),
        [WS_METHODS.voiceStopCapture]: (input) =>
          ownerOnly((connection) => voice.stopCapture(connection, input.captureId)),
        [WS_METHODS.voiceCancelCapture]: (input) =>
          ownerOnly((connection) => voice.cancelCapture(connection, input.captureId)),
        [WS_METHODS.voiceSkipCleanup]: (input) =>
          ownerOnly((connection) => voice.skipCleanup(connection, input.captureId)),
        [WS_METHODS.voiceTestEndpoint]: (input) => ownerOnly(() => voice.testEndpoint(input)),
        [WS_METHODS.systemRequestDrainAndRestart]: (input) =>
          ownerDrain((service) => service.request(input)),
        [WS_METHODS.systemCancelDrain]: () => ownerDrain((service) => service.cancel),
        [ORCHESTRATION_V2_WS_METHODS.getQuotaSwitchOffer]: ({ threadId }) =>
          ownerOnly(() =>
            threadManagement.getQuotaSwitchOffer(threadId).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId,
                    message: "Could not load quota switch options.",
                  }),
              ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.switchQuotaAndContinue]: (input) =>
          ownerOnly(() =>
            startup.enqueueCommand(threadManagement.switchQuotaAndContinue(input)).pipe(
              Effect.mapError(
                () =>
                  new OrchestrationV2DispatchCommandError({
                    commandId: input.commandId,
                    commandType: "thread.quota.switch",
                    message: "Could not switch providers and continue.",
                  }),
              ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getQuotaPools]: () =>
          ownerOnly(() =>
            getQuotaPoolAggregates(
              providerRegistry.getProviders,
              serverEnvironment.getEnvironmentId,
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": command.commandId,
            "orchestration_v2.command_type": command.type,
            "orchestration_v2.thread_id":
              command.type === "thread.fork" ? command.targetThreadId : command.threadId,
            ...(command.type === "thread.fork"
              ? { "orchestration_v2.source_thread_id": command.sourceThreadId }
              : {}),
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  (command.type === "prepared-run.retry"
                    ? threadLaunch.retryPreparation(command)
                    : ThreadMessageIntake.dispatchCommand(
                        ThreadManagementService.withCreationProvenance(command, {
                          createdBy: "user",
                          creationSource:
                            "creationSource" in command ? command.creationSource : "web",
                        }),
                        {
                          managesProviders:
                            currentSession.scopes.includes(AuthProvidersManageScope),
                          publicOnly: true,
                        },
                      )
                  ).pipe(Effect.provide(intakeContext)),
                )
                .pipe(
                  Effect.map((result) => ({ sequence: result.sequence })),
                  Effect.mapError((cause) => {
                    if (cause._tag === "EnvironmentAuthorizationError") return cause;
                    const detail = userFacingDispatchErrorMessage(cause);
                    return new OrchestrationV2DispatchCommandError({
                      commandId: command.commandId,
                      commandType: command.type,
                      message: detail ?? "Failed to dispatch orchestration V2 command",
                      ...(detail === undefined ? {} : { detail }),
                      cause,
                    });
                  }),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: (input) =>
          threadManagement.forceStopThread(input),
        [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: (input) =>
          nativeChildWork.getNativeChildWork(input),
        [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input) =>
          threadManagement.getTurnItem(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: "Failed to load turn item",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getThreadSubagents]: Effect.fn("Ws.getThreadSubagents")(
          function* (input) {
            if (projectionStore === undefined) {
              return { entries: [], nextCursor: null };
            }
            const page = yield* projectionStore.listThreadSubagentsPage(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId: input.threadId,
                    message: "Failed to load thread subagents",
                    cause,
                  }),
              ),
            );
            const overlays =
              subagentActivityHub === undefined
                ? new Map<string, SubagentTelemetryEntry>()
                : yield* subagentActivityHub.getOverlayForThread(input.threadId);
            const entries = page.subagents.map((subagent) => {
              const overlay =
                overlays.get(
                  SubagentActivityHub.nativeSubagentEntryKey(subagent.threadId, subagent.id),
                ) ??
                overlays.get(subagent.id) ??
                (subagent.childThreadId === null
                  ? undefined
                  : overlays.get(subagent.childThreadId));
              return summarizeSubagentWithOverlay(
                subagent,
                overlay?.subagentId === subagent.id ||
                  overlay?.subagentId === subagent.childThreadId
                  ? overlay
                  : undefined,
              );
            });
            return { entries, nextCursor: page.nextCursor };
          },
        ),
        [ORCHESTRATION_V2_WS_METHODS.searchThreads]: (input) =>
          ThreadSearch.searchThreadsWithOlderSettledRows({
            request: input,
            search: threadSearch.search,
            searchOlderSettled: threadSearch.searchOlderSettled,
            sql,
            readThreads: (threadIds) =>
              threadManagement.readShellSnapshot({
                ...displayShellOptions,
                location: "active",
                threadIds,
              }),
            latestSequence: applicationEvents.latestApplicationSequence,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Failed to search threads",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: (input) =>
          loadOlderSettledThreadsPage({
            sql,
            listThreads: threadManagement.listOlderSettledThreads(input),
            readThreads: (threadIds) =>
              threadManagement.readShellSnapshot({
                ...displayShellOptions,
                location: "active",
                threadIds,
              }),
            latestSequence: applicationEvents.latestApplicationSequence,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetShellSnapshotError({
                  message: "Failed to load older settled threads",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.launchThread]: ({ compactReceipt, ...input }) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": input.commandId,
            "orchestration_v2.project_id": input.projectId,
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  threadLaunch
                    .checkWorktreeBase({
                      commandId: input.commandId,
                      projectId: input.projectId,
                      workspaceStrategy: input.workspaceStrategy,
                    })
                    .pipe(
                      Effect.andThen(
                        ThreadMessageIntake.launchThread({
                          ...definedFields({ ...input, initialMessage: undefined }),
                          ...(input.initialMessage === undefined
                            ? {}
                            : { initialMessage: definedFields(input.initialMessage) }),
                          createdBy: "user",
                          creationSource: input.creationSource ?? "web",
                        }),
                      ),
                      Effect.provide(intakeContext),
                    ),
                )
                .pipe(
                  Effect.map(({ projection, ...receipt }) =>
                    compactReceipt
                      ? {
                          ...receipt,
                          preparing: projection.runs.some((run) => run.status === "preparing"),
                        }
                      : { ...receipt, projection: projectThreadProjectionForWire(projection) },
                  ),
                  Effect.mapError((cause) => {
                    const operation =
                      cause._tag === "ThreadLaunchError"
                        ? cause.operation
                        : THREAD_LAUNCH_FAILURE_OPERATIONS[cause._tag];
                    return new OrchestrationV2ThreadLaunchError({
                      commandId: input.commandId,
                      projectId: input.projectId,
                      message:
                        cause._tag === "ThreadLaunchError" ||
                        cause._tag === "ServerRuntimeStartupError"
                          ? "Failed to launch thread"
                          : cause.message,
                      ...(operation === undefined ? {} : { operation }),
                      cause,
                    });
                  }),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
          Stream.unwrap(subscribeOrchestrationV2Shell(input)),
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
          Stream.unwrap(
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(threadViewers.view(input.threadId)),
              Effect.andThen(subscribeOrchestrationV2Thread(input)),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: (input) =>
          Stream.unwrap(
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.as(commandOutputHub.subscribe(input)),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeSubagentTelemetry]: (input) =>
          subagentActivityHub === undefined
            ? Stream.unwrap(
                Effect.logError(
                  "orchestration.subscribeSubagentTelemetry invoked without SubagentActivityHub",
                ).pipe(
                  Effect.as(
                    Stream.fail(
                      new OrchestrationV2SubagentTelemetryError({
                        message: "Subagent telemetry hub is not available on this server.",
                      }),
                    ),
                  ),
                ),
              )
            : subagentActivityHub.subscribe(input),
        [WS_METHODS.claudevilleFocus]: (input) =>
          claudeVilleBridge === undefined
            ? Effect.succeed({
                ok: false,
                status: "unreachable" as const,
                detail: "ClaudeVille bridge is not configured.",
              })
            : claudeVilleBridge.focus(input),
        // A Cockpit window's UI command stream doubles as its background presence. Only the
        // local owner can mark a window visible later, so no other subject claims visibility.
        [WS_METHODS.cockpitSubscribeUiCommands]: (input) =>
          Stream.unwrap(
            backgroundPolicy
              .retainWindow(
                { connection: presenceConnection, windowId: input.windowId },
                ownerConnection !== undefined && (input.visible ?? true),
              )
              .pipe(
                Effect.as(
                  cockpitUiCommandHub?.subscribe({
                    windowId: input.windowId,
                    visible: input.visible,
                    focused: ownerConnection !== undefined && input.focused === true,
                    ownerConnection,
                  }) ?? Stream.never,
                ),
              ),
          ),
        [WS_METHODS.cockpitMarkWindowPresence]: (input) =>
          ownerOnly((connection) =>
            backgroundPolicy
              .markWindowVisibility({ connection, windowId: input.windowId }, input.visible)
              .pipe(
                Effect.andThen(
                  cockpitUiCommandHub?.markWindowPresence(connection, input) ??
                    Effect.succeed(false),
                ),
              ),
          ),
        [WS_METHODS.secretsAnswerRequest]: (input) =>
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.andThen(secretRequests.answer(input)),
          ),
        [WS_METHODS.serverRefreshProviders]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* (input) {
            if (input.limitsOnly === true) {
              yield* ProviderRegistry.refreshUsageLimits(
                yield* providerInstances.listInstances,
                input.instanceId,
              );
              return { providers: [] };
            }
            if (input.fresh === true && input.instanceId === undefined) {
              const seeded = yield* seedLocalGlmInstance().pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning(
                        "Local GLM ACP discovery failed during refresh",
                        cause,
                      ).pipe(Effect.as({ updated: false, commandPath: null })),
                ),
              );
              if (seeded.updated && providerInstanceMutator !== undefined) {
                yield* serverSettings.getSettings.pipe(
                  Effect.flatMap((current) =>
                    providerInstanceMutator.reconcile(deriveProviderInstanceConfigMap(current)),
                  ),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning(
                          "ProviderInstanceRegistry reconcile failed after local GLM discovery",
                          cause,
                        ),
                  ),
                );
              }
            }
            if (input.refreshModels) {
              yield* providerRegistry.invalidateModelCaches({
                instanceId: input.instanceId,
                cwd: input.cwd,
                fresh: input.fresh,
              });
            }
            let providers = yield* input.cwd !== undefined && input.instanceId !== undefined
              ? providerRegistry.refreshWorkspaceSnapshot({
                  instanceId: input.instanceId,
                  cwd: input.cwd,
                  scanCwd: yield* projectService.workspaceScanDirectory(input.cwd),
                  fresh: input.fresh === true,
                })
              : input.instanceId !== undefined
                ? providerRegistry.refreshInstance(input.instanceId)
                : providerRegistry.refresh();
            const refreshErrors = new Map<ServerProvider["instanceId"], string>();
            if (input.refreshModels) {
              const instances = yield* providerInstances.listInstances;
              for (const instance of instances) {
                if (
                  !instance.refreshModels ||
                  (input.instanceId !== undefined && input.instanceId !== instance.instanceId) ||
                  !providers.some(
                    (provider) =>
                      provider.instanceId === instance.instanceId &&
                      provider.enabled &&
                      provider.installed,
                  )
                )
                  continue;
                const refreshed = yield* Effect.exit(instance.refreshModels());
                if (Exit.isSuccess(refreshed)) {
                  providers = yield* providerRegistry.refreshInstance(instance.instanceId);
                } else {
                  if (Cause.hasInterruptsOnly(refreshed.cause)) return yield* Effect.interrupt;
                  const error = Cause.findError(refreshed.cause);
                  refreshErrors.set(
                    instance.instanceId,
                    Result.isSuccess(error)
                      ? error.success.detail
                      : "Provider model refresh failed.",
                  );
                }
              }
            }
            for (const provider of providers) {
              if (
                provider.modelRefreshError !== undefined &&
                (input.instanceId === undefined || input.instanceId === provider.instanceId) &&
                !refreshErrors.has(provider.instanceId)
              ) {
                refreshErrors.set(provider.instanceId, provider.modelRefreshError);
              }
            }
            const diagnostics =
              refreshErrors.size === 0
                ? {}
                : { modelRefreshErrors: Object.fromEntries(refreshErrors) };
            if (refreshErrors.size > 0) {
              providers = providers.map((provider) => {
                const modelRefreshError = refreshErrors.get(provider.instanceId);
                return modelRefreshError === undefined
                  ? provider
                  : { ...provider, modelRefreshError };
              });
            }
            if (dashboardUsage !== undefined) {
              // A refresh also rereads the dashboard cache, which tells live config streams.
              providers = yield* withDashboardUsage(providers, yield* dashboardUsage.read);
            }
            const { instanceId, cwd } = input;
            if (input.omitProviders === true && (instanceId === undefined || cwd === undefined)) {
              return { providers: [], ...diagnostics };
            }
            if (input.workspaceSnapshotsOnDemand !== true) return { providers, ...diagnostics };
            const commandProviders =
              input.usageLimitsCommand === true ? withConfigUsageCommands(providers) : providers;
            if (instanceId === undefined || cwd === undefined) {
              return { providers: withoutWorkspaceSnapshots(commandProviders), ...diagnostics };
            }
            const catalogOnDemand =
              input.providerCatalogsOnDemand === true &&
              (yield* providerInstances.getInstance(instanceId))?.snapshotForCwd !== undefined;
            return {
              ...diagnostics,
              providers: commandProviders
                .filter((provider) => provider.instanceId === instanceId)
                .map((provider) => {
                  const catalog =
                    catalogOnDemand && input.machineCatalog === true
                      ? machineCatalogNames(provider)
                      : undefined;
                  return {
                    ...provider,
                    // Callers read only the cwd snapshot; the config stream carries the rest.
                    models: [],
                    slashCommands: catalog?.slashCommands ?? [],
                    skills: catalog?.skills ?? [],
                    ...(catalog === undefined
                      ? {}
                      : { catalogDigest: machineCatalogDigest(provider) }),
                    workspaceSnapshots: workspaceSnapshotOrCatalog(provider, cwd, catalogOnDemand),
                  };
                }),
            };
          }),
        [WS_METHODS.serverUpdateSettings]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* ({ patch, providerInstanceMutation }) {
            const settings = yield* providerInstanceMutation === undefined
              ? serverSettings.updateSettings(patch)
              : serverSettings.updateProviderInstance(providerInstanceMutation, patch);
            if (
              providerInstanceMutator !== undefined &&
              (providerInstanceMutation !== undefined ||
                patch.providerInstances !== undefined ||
                patch.projectSettingsOverrides !== undefined)
            ) {
              yield* serverSettings.getSettings.pipe(
                Effect.orElseSucceed(() => settings),
                Effect.flatMap((current) =>
                  providerInstanceMutator.reconcile(deriveProviderInstanceConfigMap(current)),
                ),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning(
                        "ProviderInstanceRegistry reconcile failed after settings update",
                        cause,
                      ),
                ),
              );
            }
            return ServerSettings.redactServerSettingsForClient(settings, settingsClient);
          }),
        [WS_METHODS.providerAuthStart]: (input) =>
          providerAuth === undefined
            ? Effect.fail(providerAuthUnavailable(input.instanceId, "start"))
            : providerAuth.start(input, currentSessionId),
        [WS_METHODS.providerAuthRespond]: (input) =>
          Effect.annotateCurrentSpan({ instanceId: input.instanceId }).pipe(
            Effect.andThen(
              providerAuth === undefined
                ? Effect.fail(providerAuthUnavailable(input.instanceId, "respond"))
                : providerAuth.respond(input, currentSessionId),
            ),
          ),
        [WS_METHODS.providerAuthCancel]: (input) =>
          providerAuth === undefined
            ? Effect.fail(providerAuthUnavailable(input.instanceId, "cancel"))
            : providerAuth.cancel(input, currentSessionId),
        [WS_METHODS.providerAuthLogout]: (input) =>
          providerAuth === undefined
            ? Effect.fail(providerAuthUnavailable(input.instanceId, "logout"))
            : providerAuth.logout(input),
        [WS_METHODS.providerAuthSubscribe]: (input) =>
          providerAuth === undefined
            ? Stream.fail(providerAuthUnavailable(input.instanceId, "subscribe"))
            : providerAuth.subscribe(input, currentSessionId),
        [WS_METHODS.pullRequestsSummary]: (input) =>
          withPullRequestViewer(input, pullRequests.summary(input)),
        [WS_METHODS.pullRequestsChecks]: (input) =>
          withPullRequestViewer(input, pullRequests.checks(input)),
        [WS_METHODS.pullRequestsRunAction]: (input) =>
          withPullRequestViewer(input, pullRequests.runAction(input)).pipe(
            Effect.tap(() =>
              resolvePullRequestSyncKey(input).pipe(
                Effect.flatMap((key) =>
                  key === null ? Effect.void : pullRequestSync.requestSync(key),
                ),
              ),
            ),
          ),
        [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () =>
          pullRequests.subscribeLinkedThreadRefreshes,
        [WS_METHODS.sourceControlLookupRepository]: (input) =>
          sourceControlRepositories === undefined
            ? Effect.fail(
                new SourceControlRepositoryError({
                  provider: input.provider,
                  operation: "lookupRepository",
                  detail: "Source control repository service is not available on this server.",
                }),
              )
            : sourceControlRepositories.lookupRepository(input),
        [WS_METHODS.projectCloneStart]: (input) =>
          projectCloneTracker.start(input, {
            createProject: (project) =>
              projectService
                .create({
                  commandId: CommandId.make(`project-clone-create:${project.projectId}`),
                  projectId: project.projectId,
                  title: project.title,
                  workspaceRoot: project.workspaceRoot,
                  createWorkspaceRootIfMissing: true,
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError((cause) =>
                    cause._tag === "ProjectConflictError"
                      ? cause
                      : new OrchestrationDispatchCommandError({
                          message: "Failed to create clone project.",
                          cause,
                        }),
                  ),
                ),
            onCloned: (project) =>
              (repositoryIdentityResolver === undefined
                ? Effect.void
                : repositoryIdentityResolver.resolve(project.workspaceRoot, { refresh: true })
              ).pipe(
                Effect.andThen(
                  projectService.update({
                    commandId: CommandId.make(`project-clone-done:${project.projectId}`),
                    projectId: project.projectId,
                  }),
                ),
                Effect.andThen(refreshGitStatus(project.workspaceRoot)),
                // The folder was empty when the project was created, so the cached
                // enrichment says "no repository" and clients cannot group it yet.
                Effect.andThen(projectEnrichment.invalidate([project.workspaceRoot])),
                Effect.andThen(projectEnrichment.request(project.workspaceRoot)),
                Effect.ignoreCause({ log: true }),
              ),
          }),
        [WS_METHODS.projectCloneCancel]: (input) =>
          projectCloneTracker.cancel(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
        [WS_METHODS.subscribeProjectClones]: () => projectCloneTracker.stream,
        [WS_METHODS.projectsEnsureScratch]: () =>
          managedFolders.ensureScratchProject.pipe(
            Effect.mapError(
              (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
            ),
          ),
        [WS_METHODS.projectsCreateNew]: (input) =>
          managedFolders
            .createNamedProject(input)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
              ),
            ),
        [WS_METHODS.projectsMutate]: (mutation) =>
          startup.enqueueCommand(mutateProject(mutation)).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectMutationError({
                  commandId: mutation.commandId,
                  message:
                    cause._tag === "ProjectNotEmptyError" || cause._tag === "ProjectInvalidError"
                      ? cause.message
                      : "Failed to mutate project.",
                  cause,
                }),
            ),
          ),
        [WS_METHODS.shellOpenInEditor]: (input) => {
          const launch = () => externalLauncher.launchEditor(input);
          return input.editor === "githobotnica" ? ownerOnly(launch) : launch();
        },
        [WS_METHODS.shellOpenExternal]: (input) => externalLauncher.openExternal(input.url),
        [WS_METHODS.filesystemBrowse]: (input) =>
          workspaceEntries.browse(input).pipe(
            Effect.mapError(
              (cause) =>
                new FilesystemBrowseError({
                  ...input,
                  ...filesystemBrowseFailureContext(cause),
                  cause,
                }),
            ),
          ),
        [WS_METHODS.attachmentsCreateUploadUrl]: (input) => issueAttachmentUploadUrl(input),
        [WS_METHODS.attachmentsDelete]: (input) => deletePendingAttachment(input.attachmentId),
        [WS_METHODS.assetsCreateMarkdownMediaUrls]: issueMarkdownMediaUrls,
        [WS_METHODS.assetsCreateUrl]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* (input) {
            const path = yield* Path.Path;
            if (
              input.resource._tag === "markdown-media" ||
              input.resource._tag === "attachment" ||
              input.resource._tag === "native-app-icon" ||
              input.resource._tag === "tool-output-image" ||
              input.resource._tag === SOURCE_CONTROL_MEDIA_ASSET ||
              // A network path is served only from the thread's project, looked up below.
              (input.resource._tag === "media-file" &&
                path.isAbsolute(input.resource.path) &&
                !isNetworkPath(input.resource.path))
            ) {
              return yield* issueAssetUrl({ resource: input.resource });
            }
            if (input.resource._tag === "draft-workspace-file") {
              return yield* issueAssetUrl({
                resource: input.resource,
                workspaceRoot: input.resource.cwd,
              });
            }
            if (input.resource._tag === "project-favicon") {
              const project = yield* projectStore
                .findActiveByWorkspaceRoot(input.resource.cwd)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AssetWorkspaceContextResolutionError({
                        resource: input.resource,
                        cause,
                      }),
                  ),
                );
              if (Option.isNone(project)) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: input.resource,
                });
              }
              // Clone projects precede their files; clients retry asset URLs after clone completion.
              const clone = yield* projectCloneTracker.get(project.value.projectId);
              return yield* issueAssetUrl({
                resource: input.resource,
                ...(project.value.faviconPath
                  ? { projectFaviconPath: project.value.faviconPath }
                  : {}),
                ...(clone !== null && clone.destinationPath === project.value.workspaceRoot
                  ? { projectCheckout: clone.phase === "done" ? "cloned" : "pending" }
                  : {}),
              });
            }
            const thread = yield* threadManagement
              .getThreadRecords(input.resource.threadId, [])
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: input.resource,
                      cause,
                    }),
                ),
              );
            const project = yield* projectService.getById(thread.thread.projectId).pipe(
              Effect.mapError(
                (cause) =>
                  new AssetWorkspaceContextResolutionError({
                    resource: input.resource,
                    cause,
                  }),
              ),
            );
            if (Option.isNone(project)) {
              return yield* new AssetWorkspaceContextNotFoundError({
                resource: input.resource,
              });
            }
            return yield* issueAssetUrl({
              resource: input.resource,
              workspaceRoot: thread.thread.worktreePath ?? project.value.workspaceRoot,
            });
          }),
        [WS_METHODS.subscribeWorktreeSetup]: (input) => worktreeSetupTracker.stream(input.threadId),
        [WS_METHODS.worktreeSetupCancel]: (input) =>
          worktreeSetupTracker
            .cancel(input.threadId)
            .pipe(Effect.map((cancelled) => ({ cancelled }))),
        [WS_METHODS.vcsListRefs]: (input) => git.listRefs(input),
        [WS_METHODS.subscribeServerConfig]: subscribeServerConfig,
      });
    }),
  );

/**
 * The handlers for a caller that provides the optional services as layers.
 *
 * @public
 */
export const layerWsRpc = (
  currentSession: LocalAuth.LocalAuthSession,
  settingsClient: ServerSettings.SettingsClient,
) =>
  Layer.unwrap(
    Effect.map(resolveWsOptionalServices, (optionalServices) =>
      makeLayerWsRpc(currentSession, settingsClient, optionalServices),
    ),
  );

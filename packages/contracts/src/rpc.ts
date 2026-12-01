import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AssetAccessError,
  AssetCreateMarkdownMediaUrlsInput,
  AssetCreateMarkdownMediaUrlsResult,
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
  AttachmentUploadSigningKeyError,
} from "./assets.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  CommandId,
  NonNegativeInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ClaudeVilleFocusInput,
  ClaudeVilleFocusResult,
  CockpitMarkWindowPresenceInput,
  CockpitSubscribeUiCommandsInput,
  CockpitUiCommand,
} from "./cockpitUi.ts";
import { ExternalLauncherError, LaunchEditorInput, OpenExternalUrlInput } from "./editor.ts";
import {
  FilesystemBrowseError,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
} from "./filesystem.ts";
import {
  GitCommandError,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRemoveWorktreeInput,
} from "./git.ts";
import { KeybindingsConfigError } from "./keybindings.ts";
import { OrchestrationDispatchCommandError } from "./orchestrationDispatch.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  CheckpointRequest,
  OrchestrationV2CommandOutputError,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ForceStopThreadError,
  OrchestrationV2GetNativeChildWorkError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2RpcSchemas,
  OrchestrationV2SearchThreadsInput,
  OrchestrationV2SearchThreadsResult,
  OrchestrationV2ThreadLaunchError,
} from "./orchestrationV2.ts";
import {
  Project,
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectEnsureScratchResult,
  ProjectMutation,
  ProjectMutationError,
} from "./project.ts";
import {
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneListEvent,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneSubscribeInput,
} from "./projectClone.ts";
import { ProviderInstanceId, ProviderInstanceMutation } from "./providerInstance.ts";
import {
  ProviderAuthCancelInput,
  ProviderAuthRespondInput,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderSetupError,
  ProviderSetupInput,
} from "./providerSetup.ts";
import {
  PullRequestActionInput,
  PullRequestChecks,
  PullRequestOperationError,
  PullRequestRef,
  PullRequestSummary,
  PullRequestUnavailableError,
} from "./pullRequest.ts";
import { SecretRequestAnswerInput, SecretRequestError } from "./secretRequest.ts";
import {
  RequestDrainAndRestartInput,
  ServerConfigStreamEvent,
  ServerDrainError,
  ServerDrainState,
  ServerProviderUpdatedPayload,
} from "./server.ts";
import { ClientServerSettingsPatch, ServerSettings, ServerSettingsError } from "./settings.ts";
import {
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "./sourceControl.ts";
import { OrchestrationV2SubagentTelemetryError } from "./subagentTelemetry.ts";
import { OrchestrationSearchThreadsError } from "./threadSearch.ts";
import {
  WorktreeSetupCancelInput,
  WorktreeSetupCancelResult,
  WorktreeSetupStreamEvent,
  WorktreeSetupSubscribeInput,
} from "./worktreeSetup.ts";

import {
  RunVerifyGateInput,
  VerifyGateDiffInput,
  VerifyGateDiffResult,
  VerifyGateError,
  VerifyGateFailure,
  VerifyGateHistoryInput,
  VerifyGateHistoryResult,
  VerifyGateRequiredError,
  VerifyGateStatusInput,
  VerifyGateStatusResult,
  VerifyGateToolResult,
} from "./verifyGate.ts";
import { OrchestratorMcpFailure } from "./orchestratorMcp.ts";

import {
  TaskFolder,
  TaskFolderError,
  WorkspaceAddTaskFolderRepositoryInput,
} from "./workspaceFolders.ts";

export const WS_METHODS = {
  workspaceAddTaskFolderRepository: "workspace.addTaskFolderRepository",
  threadsVerifyGateHistory: "threads.verifyGateHistory",
  threadsRunVerifyGate: "threads.runVerifyGate",
  threadsVerifyGateStatus: "threads.verifyGateStatus",
  threadsTurnDiff: "threads.turnDiff",
  threadsApplyCheckpoint: "threads.applyCheckpoint",
  threadsVerifyGateDiff: "threads.verifyGateDiff",
  projectsMutate: "projects.mutate",
  projectsEnsureScratch: "projects.ensureScratch",
  projectsCreateNew: "projects.createNew",

  projectCloneStart: "projectClone.start",
  projectCloneCancel: "projectClone.cancel",
  subscribeProjectClones: "subscribeProjectClones",
  sourceControlLookupRepository: "sourceControl.lookupRepository",

  providerAuthStart: "provider.auth.start",
  providerAuthRespond: "provider.auth.respond",
  providerAuthCancel: "provider.auth.cancel",
  providerAuthLogout: "provider.auth.logout",
  providerAuthSubscribe: "provider.auth.subscribe",

  shellOpenInEditor: "shell.openInEditor",
  shellOpenExternal: "shell.openExternal",

  filesystemBrowse: "filesystem.browse",

  assetsCreateMarkdownMediaUrls: "assets.createMarkdownMediaUrls",
  assetsCreateUrl: "assets.createUrl",
  attachmentsCreateUploadUrl: "attachments.createUploadUrl",
  attachmentsDelete: "attachments.delete",

  vcsListRefs: "vcs.listRefs",
  vcsRemoveWorktree: "vcs.removeWorktree",

  serverRefreshProviders: "server.refreshProviders",
  serverUpdateSettings: "server.updateSettings",

  secretsAnswerRequest: "secrets.answerRequest",

  pullRequestsSummary: "pullRequests.summary",
  pullRequestsChecks: "pullRequests.checks",
  pullRequestsRunAction: "pullRequests.runAction",
  pullRequestsSubscribeLinkedThreadRefreshes: "pullRequests.subscribeLinkedThreadRefreshes",

  subscribeWorktreeSetup: "orchestration.subscribeWorktreeSetup",
  worktreeSetupCancel: "orchestration.worktreeSetup.cancel",
  subscribeServerConfig: "subscribeServerConfig",
  systemRequestDrainAndRestart: "system.requestDrainAndRestart",
  systemCancelDrain: "system.cancelDrain",

  claudevilleFocus: "claudeville.focus",
  cockpitSubscribeUiCommands: "cockpit.subscribeUiCommands",
  cockpitMarkWindowPresence: "cockpit.markWindowPresence",
} as const;

const ProviderSetupRpcError = Schema.Union([ProviderSetupError, EnvironmentAuthorizationError]);

export const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    instanceId: Schema.optional(ProviderInstanceId),
    cwd: Schema.optional(TrimmedNonEmptyString),
    fresh: Schema.optional(Schema.Boolean),
    /** Bypass model caches; explicit rediscovery may open sessions, background refreshes must not. */
    refreshModels: Schema.optional(Schema.Boolean),
    /**
     * A model picker opened: refetch a model manifest older than a few minutes and probe providers
     * only when it changed. The other fields are ignored and the config stream carries the result.
     */
    modelCatalogOnly: Schema.optional(Schema.Boolean),
    /** Read secret references again; unlocking a vault can prompt on the host, so only explicit user refreshes ask. */
    reloadSecrets: Schema.optional(Schema.Boolean),
    /**
     * Reply without snapshots, or with only the requested instance's cwd snapshot. Snapshots then
     * reach the client only through these replies, so another client's scan shows on its next
     * refresh, at most one TTL later.
     */
    workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
    /** As on `subscribeServerConfig`: add /usage-limits to the replied snapshot. */
    usageLimitsCommand: Schema.optional(Schema.Boolean),
    /** As on `subscribeServerConfig`: a failed cwd scan replies with the machine catalog as a pending snapshot. */
    providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
    /**
     * Reply with no providers; the config stream carries the result. For callers that only wait
     * for the refresh. Ignored with `instanceId` and `cwd`, whose reply is the snapshot.
     */
    omitProviders: Schema.optional(Schema.Boolean),
    /**
     * With `providerCatalogsOnDemand`, a cwd reply also carries the machine slash command names
     * and skills with their `catalogDigest`. Sent by a client whose held lists are not current.
     */
    machineCatalog: Schema.optional(Schema.Boolean),
  }),
  success: ServerProviderUpdatedPayload,
  error: ProviderSetupRpcError,
});

const WsProviderAuthStartRpc = Rpc.make(WS_METHODS.providerAuthStart, {
  payload: ProviderAuthStartInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthRespondRpc = Rpc.make(WS_METHODS.providerAuthRespond, {
  payload: ProviderAuthRespondInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthCancelRpc = Rpc.make(WS_METHODS.providerAuthCancel, {
  payload: ProviderAuthCancelInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthLogoutRpc = Rpc.make(WS_METHODS.providerAuthLogout, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
});

const WsProviderAuthSubscribeRpc = Rpc.make(WS_METHODS.providerAuthSubscribe, {
  payload: ProviderSetupInput,
  success: ProviderAuthState,
  error: ProviderSetupRpcError,
  stream: true,
});

const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({
    patch: ClientServerSettingsPatch,
    providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
  }),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

const PullRequestRpcError = Schema.Union([
  VerifyGateRequiredError,
  PullRequestUnavailableError,
  PullRequestOperationError,
  EnvironmentAuthorizationError,
]);

const WsPullRequestsSummaryRpc = Rpc.make(WS_METHODS.pullRequestsSummary, {
  payload: PullRequestRef,
  success: PullRequestSummary,
  error: PullRequestRpcError,
});

const WsPullRequestsChecksRpc = Rpc.make(WS_METHODS.pullRequestsChecks, {
  payload: PullRequestRef,
  success: Schema.NullOr(PullRequestChecks),
  error: PullRequestRpcError,
});

const WsPullRequestsRunActionRpc = Rpc.make(WS_METHODS.pullRequestsRunAction, {
  payload: PullRequestActionInput,
  // Undefined unless replyWithSummary was requested and a summary is available.
  success: Schema.UndefinedOr(PullRequestSummary),
  error: PullRequestRpcError,
});

const WsPullRequestsSubscribeLinkedThreadRefreshesRpc = Rpc.make(
  WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes,
  {
    payload: Schema.Struct({}),
    success: NonNegativeInt,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

const WsProjectsMutateRpc = Rpc.make(WS_METHODS.projectsMutate, {
  payload: ProjectMutation,
  success: Project,
  error: Schema.Union([ProjectMutationError, EnvironmentAuthorizationError]),
});

const WsProjectsEnsureScratchRpc = Rpc.make(WS_METHODS.projectsEnsureScratch, {
  payload: Schema.Struct({}),
  success: ProjectEnsureScratchResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsProjectsCreateNewRpc = Rpc.make(WS_METHODS.projectsCreateNew, {
  payload: ProjectCreateNewInput,
  success: ProjectCreateNewResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

const WsSourceControlLookupRepositoryRpc = Rpc.make(WS_METHODS.sourceControlLookupRepository, {
  payload: SourceControlRepositoryLookupInput,
  success: SourceControlRepositoryInfo,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

// Returns when the project exists and cloning starts; progress uses the subscription.
const WsProjectCloneStartRpc = Rpc.make(WS_METHODS.projectCloneStart, {
  payload: ProjectCloneStartInput,
  success: ProjectCloneStartResult,
  error: Schema.Union([
    SourceControlRepositoryError,
    OrchestrationDispatchCommandError,
    EnvironmentAuthorizationError,
  ]),
});

const WsProjectCloneCancelRpc = Rpc.make(WS_METHODS.projectCloneCancel, {
  payload: ProjectCloneActionInput,
  success: ProjectCloneActionResult,
  error: EnvironmentAuthorizationError,
});

const WsSubscribeProjectClonesRpc = Rpc.make(WS_METHODS.subscribeProjectClones, {
  payload: ProjectCloneSubscribeInput,
  success: ProjectCloneListEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: LaunchEditorInput,
  error: Schema.Union([ExternalLauncherError, EnvironmentAuthorizationError]),
});

const WsShellOpenExternalRpc = Rpc.make(WS_METHODS.shellOpenExternal, {
  payload: OpenExternalUrlInput,
  error: Schema.Union([ExternalLauncherError, EnvironmentAuthorizationError]),
});

const WsWorkspaceAddTaskFolderRepositoryRpc = Rpc.make(
  WS_METHODS.workspaceAddTaskFolderRepository,
  {
    payload: WorkspaceAddTaskFolderRepositoryInput,
    success: TaskFolder,
    error: TaskFolderError,
  },
);

const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: Schema.Union([FilesystemBrowseError, EnvironmentAuthorizationError]),
});

const WsAssetsCreateMarkdownMediaUrlsRpc = Rpc.make(WS_METHODS.assetsCreateMarkdownMediaUrls, {
  payload: AssetCreateMarkdownMediaUrlsInput,
  success: AssetCreateMarkdownMediaUrlsResult,
  error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
});

const WsAssetsCreateUrlRpc = Rpc.make(WS_METHODS.assetsCreateUrl, {
  payload: AssetCreateUrlInput,
  success: AssetCreateUrlResult,
  error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
});

const WsAttachmentsCreateUploadUrlRpc = Rpc.make(WS_METHODS.attachmentsCreateUploadUrl, {
  payload: AttachmentCreateUploadUrlInput,
  success: AttachmentCreateUploadUrlResult,
  error: Schema.Union([AttachmentUploadSigningKeyError, EnvironmentAuthorizationError]),
});

const WsAttachmentsDeleteRpc = Rpc.make(WS_METHODS.attachmentsDelete, {
  payload: AttachmentDeleteInput,
  error: EnvironmentAuthorizationError,
});

const WsSubscribeWorktreeSetupRpc = Rpc.make(WS_METHODS.subscribeWorktreeSetup, {
  payload: WorktreeSetupSubscribeInput,
  success: WorktreeSetupStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsWorktreeSetupCancelRpc = Rpc.make(WS_METHODS.worktreeSetupCancel, {
  payload: WorktreeSetupCancelInput,
  success: WorktreeSetupCancelResult,
  error: EnvironmentAuthorizationError,
});

const WsVcsListRefsRpc = Rpc.make(WS_METHODS.vcsListRefs, {
  payload: VcsListRefsInput,
  success: VcsListRefsResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsVcsRemoveWorktreeRpc = Rpc.make(WS_METHODS.vcsRemoveWorktree, {
  payload: VcsRemoveWorktreeInput,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2DispatchCommandRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
  payload: OrchestrationV2RpcSchemas.dispatchCommand.input,
  success: OrchestrationV2RpcSchemas.dispatchCommand.output,
  error: Schema.Union([OrchestrationV2DispatchCommandError, EnvironmentAuthorizationError]),
});

const quotaRpcError = Schema.Union([
  OrchestrationV2DispatchCommandError,
  EnvironmentAuthorizationError,
]);

const WsGetQuotaSwitchOfferRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getQuotaSwitchOffer, {
  payload: OrchestrationV2RpcSchemas.getQuotaSwitchOffer.input,
  success: OrchestrationV2RpcSchemas.getQuotaSwitchOffer.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
});

const WsSwitchQuotaAndContinueRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.switchQuotaAndContinue, {
  payload: OrchestrationV2RpcSchemas.switchQuotaAndContinue.input,
  success: OrchestrationV2RpcSchemas.switchQuotaAndContinue.output,
  error: quotaRpcError,
});

const WsGetQuotaPoolsRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getQuotaPools, {
  payload: OrchestrationV2RpcSchemas.getQuotaPools.input,
  success: OrchestrationV2RpcSchemas.getQuotaPools.output,
  error: EnvironmentAuthorizationError,
});

const WsOrchestrationV2SearchThreadsRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.searchThreads, {
  payload: OrchestrationV2SearchThreadsInput,
  success: OrchestrationV2SearchThreadsResult,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetThreadFamilyRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
  payload: OrchestrationV2RpcSchemas.getThreadFamily.input,
  success: OrchestrationV2RpcSchemas.getThreadFamily.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetOlderSettledThreadsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
  {
    payload: OrchestrationV2RpcSchemas.getOlderSettledThreads.input,
    success: OrchestrationV2RpcSchemas.getOlderSettledThreads.output,
    error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2ForceStopThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.forceStopThread, {
  payload: OrchestrationV2RpcSchemas.forceStopThread.input,
  success: OrchestrationV2RpcSchemas.forceStopThread.output,
  error: Schema.Union([OrchestrationV2ForceStopThreadError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2GetNativeChildWorkRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
  {
    payload: OrchestrationV2RpcSchemas.getNativeChildWork.input,
    success: OrchestrationV2RpcSchemas.getNativeChildWork.output,
    error: Schema.Union([OrchestrationV2GetNativeChildWorkError, EnvironmentAuthorizationError]),
  },
);

const WsOrchestrationV2GetTurnItemRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.getTurnItem, {
  payload: OrchestrationV2RpcSchemas.getTurnItem.input,
  success: OrchestrationV2RpcSchemas.getTurnItem.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2LaunchThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.launchThread, {
  payload: OrchestrationV2RpcSchemas.launchThread.input,
  success: OrchestrationV2RpcSchemas.launchThread.output,
  error: Schema.Union([OrchestrationV2ThreadLaunchError, EnvironmentAuthorizationError]),
});

const WsOrchestrationV2SubscribeShellRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {
  payload: OrchestrationV2RpcSchemas.subscribeShell.input,
  success: OrchestrationV2RpcSchemas.subscribeShell.output,
  error: Schema.Union([OrchestrationV2GetShellSnapshotError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsOrchestrationV2SubscribeThreadRpc = Rpc.make(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
  payload: OrchestrationV2RpcSchemas.subscribeThread.input,
  success: OrchestrationV2RpcSchemas.subscribeThread.output,
  error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsOrchestrationV2SubscribeCommandOutputRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
  {
    payload: OrchestrationV2RpcSchemas.subscribeCommandOutput.input,
    success: OrchestrationV2RpcSchemas.subscribeCommandOutput.output,
    error: Schema.Union([OrchestrationV2CommandOutputError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2SubscribeSubagentTelemetryRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.subscribeSubagentTelemetry,
  {
    payload: OrchestrationV2RpcSchemas.subscribeSubagentTelemetry.input,
    success: OrchestrationV2RpcSchemas.subscribeSubagentTelemetry.output,
    error: Schema.Union([OrchestrationV2SubagentTelemetryError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

const WsOrchestrationV2GetThreadSubagentsRpc = Rpc.make(
  ORCHESTRATION_V2_WS_METHODS.getThreadSubagents,
  {
    payload: OrchestrationV2RpcSchemas.getThreadSubagents.input,
    success: OrchestrationV2RpcSchemas.getThreadSubagents.output,
    error: Schema.Union([OrchestrationV2GetThreadProjectionError, EnvironmentAuthorizationError]),
  },
);

const WsClaudeVilleFocusRpc = Rpc.make(WS_METHODS.claudevilleFocus, {
  payload: ClaudeVilleFocusInput,
  success: ClaudeVilleFocusResult,
  error: EnvironmentAuthorizationError,
});

const WsCockpitSubscribeUiCommandsRpc = Rpc.make(WS_METHODS.cockpitSubscribeUiCommands, {
  payload: CockpitSubscribeUiCommandsInput,
  success: CockpitUiCommand,
  error: EnvironmentAuthorizationError,
  stream: true,
});

const WsCockpitMarkWindowPresenceRpc = Rpc.make(WS_METHODS.cockpitMarkWindowPresence, {
  payload: CockpitMarkWindowPresenceInput,
  success: Schema.Boolean,
  error: EnvironmentAuthorizationError,
});

const WsSystemRequestDrainAndRestartRpc = Rpc.make(WS_METHODS.systemRequestDrainAndRestart, {
  payload: RequestDrainAndRestartInput,
  success: ServerDrainState,
  error: ServerDrainError,
});

const WsSystemCancelDrainRpc = Rpc.make(WS_METHODS.systemCancelDrain, {
  payload: Schema.Struct({}),
  success: ServerDrainState,
  error: ServerDrainError,
});

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({
    /** Advertise client handling before the server offers /usage-limits, or older clients send it as a prompt. */
    usageLimitsCommand: Schema.optional(Schema.Boolean),
    /** Omit per-cwd provider snapshots; the client fetches its cwd through `server.refreshProviders`. */
    workspaceSnapshotsOnDemand: Schema.optional(Schema.Boolean),
    /** With on-demand snapshots, also omit machine slash commands and skills a cwd snapshot replaces. */
    providerCatalogsOnDemand: Schema.optional(Schema.Boolean),
    /**
     * With on-demand catalogs, send a `catalogDigest` in place of the machine slash command names
     * and skills. The client keeps the lists it holds and loads new ones with a cwd snapshot.
     */
    providerCatalogDigests: Schema.optional(Schema.Boolean),
    /** Send provider changes as `providerStatusDeltas`; older clients reject the event type. */
    providerStatusDeltas: Schema.optional(Schema.Boolean),
  }),
  success: ServerConfigStreamEvent,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
  stream: true,
});

const WsSecretsAnswerRequestRpc = Rpc.make(WS_METHODS.secretsAnswerRequest, {
  payload: SecretRequestAnswerInput.pipe(
    Schema.catchDecoding(() =>
      Effect.fail(new SchemaIssue.InvalidValue({ message: "Invalid secret request answer." })),
    ),
  ),
  error: Schema.Union([SecretRequestError, EnvironmentAuthorizationError]),
});

export const TurnDiffInput = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  repositoryId: Schema.optional(Schema.String.check(Schema.isMaxLength(128))),
  filePath: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
});
export type TurnDiffInput = typeof TurnDiffInput.Type;

export class TurnDiffError extends Schema.TaggedError<TurnDiffError>()("TurnDiffError", {
  code: Schema.Literals([
    "owner_required",
    "not_recorded",
    "invalid_selection",
    "diff_unavailable",
  ]),
}) {}

export const TURN_DIFF_PATCH_BYTES = 256 * 1024;
export const TURN_DIFF_FILE_LIMIT = 1024;
const TurnDiffResult = Schema.Struct({
  repositories: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      state: Schema.Literals(["changed", "unchanged", "unavailable"]),
    }),
  ),
  files: Schema.Array(Schema.String).check(Schema.isMaxLength(TURN_DIFF_FILE_LIMIT)),
  patch: Schema.String.check(Schema.isMaxLength(TURN_DIFF_PATCH_BYTES)),
  truncated: Schema.Boolean,
});
export type TurnDiffResult = typeof TurnDiffResult.Type;

export const ApplyCheckpointInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  operation: Schema.Union([
    CheckpointRequest,
    Schema.Struct({ type: Schema.Literal("resume"), requestId: CommandId }),
  ]),
});
export type ApplyCheckpointInput = typeof ApplyCheckpointInput.Type;

export class ApplyCheckpointError extends Schema.TaggedError<ApplyCheckpointError>()(
  "ApplyCheckpointError",
  {
    code: Schema.Literals(["owner_required", "unavailable", "conflict", "fork_available"]),
    detail: Schema.optional(Schema.String),
  },
) {}

const WsApplyCheckpointRpc = Rpc.make(WS_METHODS.threadsApplyCheckpoint, {
  payload: ApplyCheckpointInput,
  success: Schema.Struct({ requestId: CommandId, sequence: NonNegativeInt }),
  error: ApplyCheckpointError,
});

const WsThreadsTurnDiffRpc = Rpc.make(WS_METHODS.threadsTurnDiff, {
  payload: TurnDiffInput,
  success: TurnDiffResult,
  error: TurnDiffError,
});

const WsThreadsVerifyGateDiffRpc = Rpc.make(WS_METHODS.threadsVerifyGateDiff, {
  payload: VerifyGateDiffInput,
  success: VerifyGateDiffResult,
  error: VerifyGateError,
});

const WsThreadsRunVerifyGateRpc = Rpc.make(WS_METHODS.threadsRunVerifyGate, {
  payload: RunVerifyGateInput,
  success: VerifyGateToolResult,
  error: Schema.Union([VerifyGateError, VerifyGateFailure, OrchestratorMcpFailure]),
});
const WsThreadsVerifyGateStatusRpc = Rpc.make(WS_METHODS.threadsVerifyGateStatus, {
  payload: VerifyGateStatusInput,
  success: VerifyGateStatusResult,
  error: Schema.Union([VerifyGateError, OrchestratorMcpFailure]),
});

const WsThreadsVerifyGateHistoryRpc = Rpc.make(WS_METHODS.threadsVerifyGateHistory, {
  payload: VerifyGateHistoryInput,
  success: VerifyGateHistoryResult,
  error: VerifyGateError,
});

export const WsRpcGroup = RpcGroup.make(
  WsThreadsVerifyGateHistoryRpc,
  WsThreadsRunVerifyGateRpc,
  WsThreadsVerifyGateStatusRpc,
  WsThreadsVerifyGateDiffRpc,
  WsThreadsTurnDiffRpc,
  WsApplyCheckpointRpc,
  WsServerRefreshProvidersRpc,
  WsServerUpdateSettingsRpc,
  WsSubscribeServerConfigRpc,
  WsSystemRequestDrainAndRestartRpc,
  WsSystemCancelDrainRpc,
  WsProviderAuthStartRpc,
  WsProviderAuthRespondRpc,
  WsProviderAuthCancelRpc,
  WsProviderAuthLogoutRpc,
  WsProviderAuthSubscribeRpc,
  WsSecretsAnswerRequestRpc,
  WsPullRequestsSummaryRpc,
  WsPullRequestsChecksRpc,
  WsPullRequestsRunActionRpc,
  WsPullRequestsSubscribeLinkedThreadRefreshesRpc,
  WsSourceControlLookupRepositoryRpc,
  WsProjectCloneStartRpc,
  WsProjectCloneCancelRpc,
  WsSubscribeProjectClonesRpc,
  WsProjectsMutateRpc,
  WsProjectsEnsureScratchRpc,
  WsProjectsCreateNewRpc,
  WsShellOpenInEditorRpc,
  WsShellOpenExternalRpc,
  WsFilesystemBrowseRpc,
  WsWorkspaceAddTaskFolderRepositoryRpc,
  WsAssetsCreateUrlRpc,
  WsAssetsCreateMarkdownMediaUrlsRpc,
  WsAttachmentsCreateUploadUrlRpc,
  WsAttachmentsDeleteRpc,
  WsSubscribeWorktreeSetupRpc,
  WsWorktreeSetupCancelRpc,
  WsVcsListRefsRpc,
  WsVcsRemoveWorktreeRpc,
  WsOrchestrationV2DispatchCommandRpc,
  WsGetQuotaSwitchOfferRpc,
  WsSwitchQuotaAndContinueRpc,
  WsGetQuotaPoolsRpc,
  WsOrchestrationV2GetNativeChildWorkRpc,
  WsOrchestrationV2ForceStopThreadRpc,
  WsOrchestrationV2GetTurnItemRpc,
  WsOrchestrationV2GetThreadSubagentsRpc,
  WsOrchestrationV2SearchThreadsRpc,
  WsOrchestrationV2GetThreadFamilyRpc,
  WsOrchestrationV2GetOlderSettledThreadsRpc,
  WsOrchestrationV2LaunchThreadRpc,
  WsOrchestrationV2SubscribeShellRpc,
  WsOrchestrationV2SubscribeThreadRpc,
  WsOrchestrationV2SubscribeCommandOutputRpc,
  WsOrchestrationV2SubscribeSubagentTelemetryRpc,
  WsClaudeVilleFocusRpc,
  WsCockpitSubscribeUiCommandsRpc,
  WsCockpitMarkWindowPresenceRpc,
);

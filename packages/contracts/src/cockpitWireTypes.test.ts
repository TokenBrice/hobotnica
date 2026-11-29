/// <reference types="vite-plus/client" />
import type * as Brand from "effect/Brand";
import type * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import goldenFixture from "./__fixtures__/orchestrationV2.golden.json" with { type: "json" };
import cockpitWireTypesSource from "./cockpitWireTypes.ts?raw";
import {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
} from "./assets.ts";
import {
  LocalAuthCreateSessionRequest,
  LocalAuthCreateSessionResult,
  LocalAuthDeleteSessionResult,
  LocalAuthSessionState,
} from "./auth.ts";
import {
  ClaudeVilleFocusInput,
  ClaudeVilleFocusResult,
  CockpitFocusRequest,
  CockpitSubscribeUiCommandsInput,
  CockpitUiCommand,
} from "./cockpitUi.ts";
import type {
  RpcAckFrame,
  RpcChunkFrame,
  RpcDefectFrame,
  RpcExitFrame,
  RpcInterruptFrame,
  RpcPingFrame,
  RpcPongFrame,
  RpcRequestFrame,
  WireAssetCreateUrlInput,
  WireAssetCreateUrlResult,
  WireAttachmentCreateUploadUrlInput,
  WireAttachmentCreateUploadUrlResult,
  WireAttachmentDeleteInput,
  WireClaudeVilleFocusInput,
  WireClaudeVilleFocusResult,
  WireCockpitFocusRequest,
  WireCockpitSubscribeUiCommandsInput,
  WireCockpitUiCommand,
  WireCommandOutputFrame,
  WireEnvironmentHttpError,
  WireExecutionEnvironmentDescriptor,
  WireFilesystemBrowseInput,
  WireFilesystemBrowseResult,
  WireLaunchEditorInput,
  WireLocalAuthCreateSessionRequest,
  WireLocalAuthCreateSessionResult,
  WireLocalAuthDeleteSessionResult,
  WireLocalAuthLaunchNonceResult,
  WireLocalAuthSessionState,
  WireOpenExternalUrlInput,
  WireOrchestrationV2CompactedThreadHistoryPage,
  WireOrchestrationV2CompactedThreadSnapshotStreamItem,
  WireOrchestrationV2DispatchCommandResult,
  WireOrchestrationV2ForceStopThreadInput,
  WireOrchestrationV2ForceStopThreadResult,
  WireOrchestrationV2GetNativeChildWorkInput,
  WireOrchestrationV2GetNativeChildWorkResult,
  WireOrchestrationV2GetOlderSettledThreadsInput,
  WireOrchestrationV2GetThreadFamilyInput,
  WireOrchestrationV2GetThreadSubagentsInput,
  WireOrchestrationV2GetThreadSubagentsResult,
  WireOrchestrationV2GetTurnItemInput,
  WireOrchestrationV2GetTurnItemResult,
  WireOrchestrationV2OlderSettledThreadsPage,
  WireOrchestrationV2RawThreadSnapshotStreamItem,
  WireOrchestrationV2RawThreadStreamItem,
  WireOrchestrationV2RawUnknownEventStreamItem,
  WireOrchestrationV2SearchThreadsInput,
  WireOrchestrationV2SearchThreadsResult,
  WireOrchestrationV2ShellHttpSnapshot,
  WireOrchestrationV2ShellResumable,
  WireOrchestrationV2ShellStreamItem,
  WireOrchestrationV2SubagentTelemetryFrame,
  WireOrchestrationV2SubscribeCommandOutputInput,
  WireOrchestrationV2SubscribeShellInput,
  WireOrchestrationV2SubscribeSubagentTelemetryInput,
  WireOrchestrationV2SubscribeThreadInput,
  WireOrchestrationV2ThreadEventStreamItem,
  WireOrchestrationV2ThreadFamily,
  WireOrchestrationV2ThreadHistoryPage,
  WireOrchestrationV2ThreadLaunchInput,
  WireOrchestrationV2ThreadLaunchResult,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2ThreadSnapshotStreamItem,
  WireOrchestrationV2ThreadStreamItem,
  WireProject,
  WireProjectCloneActionInput,
  WireProjectCloneActionResult,
  WireProjectCloneListEvent,
  WireProjectCloneStartInput,
  WireProjectCloneStartResult,
  WireProjectCloneSubscribeInput,
  WireProjectCreateNewInput,
  WireProjectCreateNewResult,
  WireProjectEnsureScratchResult,
  WireProjectMutation,
  WireProjectSnapshot,
  WireProviderAuthCancelInput,
  WireProviderAuthRespondInput,
  WireProviderAuthStartInput,
  WireProviderAuthState,
  WireProviderSetupInput,
  WireProviderStatus,
  WireProviderStatusDelta,
  WirePublicOrchestrationV2Command,
  WirePublicOrchestrationV2CommandType,
  WirePullRequestActionInput,
  WirePullRequestChecks,
  WirePullRequestRef,
  WirePullRequestSummary,
  WireSecretRequestAnswerInput,
  WireServerConfigStreamEvent,
  WireServerProviderUpdatedPayload,
  WireServerRefreshProvidersInput,
  WireServerSettings,
  WireServerUpdateSettingsInput,
  WireSourceControlRepositoryInfo,
  WireSourceControlRepositoryLookupInput,
  WireSubscribeServerConfigInput,
  WireVcsListRefsInput,
  WireVcsListRefsResult,
  WireVcsRemoveWorktreeInput,
  WireWorktreeSetupCancelInput,
  WireWorktreeSetupCancelResult,
  WireWorktreeSetupEvent,
  WireWorktreeSetupSubscribeInput,
  WireWsRpcTag,
} from "./cockpitWireTypes.ts";
import { LaunchEditorInput, OpenExternalUrlInput } from "./editor.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { EnvironmentHttpCommonError, LocalAuthLaunchNonceResult } from "./environmentHttp.ts";
import { FilesystemBrowseInput, FilesystemBrowseResult } from "./filesystem.ts";
import { VcsListRefsInput, VcsListRefsResult, VcsRemoveWorktreeInput } from "./git.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2ForceStopThreadInput,
  OrchestrationV2ForceStopThreadResult,
  OrchestrationV2GetNativeChildWorkInput,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2GetOlderSettledThreadsInput,
  OrchestrationV2GetThreadFamilyInput,
  OrchestrationV2GetTurnItemInput,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2OlderSettledThreadsPage,
  OrchestrationV2SearchThreadsInput,
  OrchestrationV2SearchThreadsResult,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellResumable,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2SubscribeCommandOutputInput,
  OrchestrationV2SubscribeShellInput,
  OrchestrationV2SubscribeThreadInput,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2ThreadLaunchResult,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItem,
  PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES,
  PublicOrchestrationV2Command,
} from "./orchestrationV2.ts";
import {
  Project,
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectEnsureScratchResult,
  ProjectMutation,
  ProjectSnapshot,
} from "./project.ts";
import {
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneListEvent,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneSubscribeInput,
} from "./projectClone.ts";
import {
  ProviderAuthCancelInput,
  ProviderAuthRespondInput,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderSetupInput,
} from "./providerSetup.ts";
import {
  PullRequestActionInput,
  PullRequestChecks,
  PullRequestRef,
  PullRequestSummary,
} from "./pullRequest.ts";
import {
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
} from "./rpc.ts";
import { SecretRequestAnswerInput } from "./secretRequest.ts";
import {
  ServerConfigStreamEvent,
  ServerProvider,
  ServerProviderDelta,
  ServerProviderUpdatedPayload,
} from "./server.ts";
import { ClientServerSettingsPatch, ServerSettings } from "./settings.ts";
import {
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "./sourceControl.ts";
import {
  ProviderInstanceEnvironmentVariable,
  ProviderInstanceMutation,
} from "./providerInstance.ts";
import {
  OrchestrationV2GetThreadSubagentsInput,
  OrchestrationV2GetThreadSubagentsResult,
  OrchestrationV2SubagentTelemetryFrame,
  OrchestrationV2SubscribeSubagentTelemetryInput,
} from "./subagentTelemetry.ts";
import {
  WorktreeSetupCancelInput,
  WorktreeSetupCancelResult,
  WorktreeSetupStreamEvent,
  WorktreeSetupSubscribeInput,
} from "./worktreeSetup.ts";

type AssertTrue<T extends true> = T;
type AssertFalse<T extends false> = T;
type AssertExtends<From extends To, To> = [From, To];
type IsAssignable<From, To> = [From] extends [To] ? true : false;
type IsExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type OptionalKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? K : never;
}[keyof T];
type RequiredKeys<T> = Exclude<keyof T, OptionalKeys<T>>;
type UnbrandKey<K> = K extends Brand.Brand<string> ? string : K;
type NormalizeWireType<T> = T extends string | number | boolean | null | undefined | bigint | symbol
  ? T
  : T extends Date | DateTime.Utc
    ? string
    : T extends Duration.Duration
      ? number
      : T extends ProviderInstanceEnvironmentVariable
        ? NormalizeWireInput<typeof ProviderInstanceEnvironmentVariable.Encoded>
        : T extends Array<infer U>
          ? Array<NormalizeWireType<U>>
          : T extends ReadonlyArray<infer U>
            ? ReadonlyArray<NormalizeWireType<U>>
            : T extends object
              ? string extends UnbrandKey<keyof T>
                ? { readonly [K in keyof T as UnbrandKey<K> & string]: NormalizeWireType<T[K]> }
                : { readonly [K in RequiredKeys<T>]: NormalizeWireType<T[K]> } & {
                    readonly [K in OptionalKeys<T>]?: NormalizeWireType<Exclude<T[K], undefined>>;
                  }
              : T;
type JsonEncoded<S extends Schema.Top> = NormalizeWireType<S["Type"]>;
type NormalizeWireInput<T> =
  T extends Brand.Brand<string>
    ? T extends string
      ? string
      : T extends number
        ? number
        : T
    : T extends string | number | boolean | null | undefined | bigint | symbol
      ? T
      : T extends Date | DateTime.Utc
        ? string
        : T extends Duration.Duration
          ? number
          : T extends Array<infer U>
            ? Array<NormalizeWireInput<U>>
            : T extends ReadonlyArray<infer U>
              ? ReadonlyArray<NormalizeWireInput<U>>
              : T extends object
                ? string extends UnbrandKey<keyof T>
                  ? { readonly [K in keyof T as UnbrandKey<K> & string]: NormalizeWireInput<T[K]> }
                  : { readonly [K in RequiredKeys<T>]: NormalizeWireInput<T[K]> } & {
                      readonly [K in OptionalKeys<T>]?: NormalizeWireInput<
                        Exclude<T[K], undefined>
                      >;
                    }
                : T;
type JsonEncodedInput<S extends Schema.Top> = NormalizeWireInput<S["Encoded"]>;

const ServerUpdateSettingsInputSchema = Schema.Struct({
  patch: ClientServerSettingsPatch,
  providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
});

// Sanity check that JsonEncoded produces structured types rather than never/any.
type _SanityNotNeverOrAny = AssertFalse<IsAssignable<JsonEncoded<typeof ServerSettings>, number>>;

const decodeTelemetryFrame = Schema.decodeSync(
  Schema.toCodecJson(OrchestrationV2SubagentTelemetryFrame),
);
const decodeThreadSubagentsResult = Schema.decodeSync(
  Schema.toCodecJson(OrchestrationV2GetThreadSubagentsResult),
);
const decodeCommandOutputFrame = Schema.decodeSync(
  Schema.toCodecJson(OrchestrationV2CommandOutputFrame),
);
const decodeCockpitUiCommand = Schema.decodeSync(Schema.toCodecJson(CockpitUiCommand));
const decodeClaudeVilleFocusResult = Schema.decodeSync(Schema.toCodecJson(ClaudeVilleFocusResult));
const decodeSecretRequestAnswerInput = Schema.decodeSync(
  Schema.toCodecJson(SecretRequestAnswerInput),
);
const decodeLocalAuthSessionState = Schema.decodeSync(Schema.toCodecJson(LocalAuthSessionState));
const decodeFilesystemBrowseInput = Schema.decodeSync(Schema.toCodecJson(FilesystemBrowseInput));
const decodeFilesystemBrowseResult = Schema.decodeSync(Schema.toCodecJson(FilesystemBrowseResult));
const decodeProjectCreateNewInput = Schema.decodeSync(Schema.toCodecJson(ProjectCreateNewInput));
const decodeProjectCreateNewResult = Schema.decodeSync(Schema.toCodecJson(ProjectCreateNewResult));
const decodeProjectCloneStartInput = Schema.decodeSync(Schema.toCodecJson(ProjectCloneStartInput));
const decodeProjectCloneStartResult = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneStartResult),
);
const decodeProjectCloneActionInput = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneActionInput),
);
const decodeProjectCloneActionResult = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneActionResult),
);
const decodeProjectCloneSubscribeInput = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneSubscribeInput),
);
const decodeProjectCloneListEvent = Schema.decodeSync(Schema.toCodecJson(ProjectCloneListEvent));
const decodeSourceControlRepositoryLookupInput = Schema.decodeSync(
  Schema.toCodecJson(SourceControlRepositoryLookupInput),
);
const decodeSourceControlRepositoryInfo = Schema.decodeSync(
  Schema.toCodecJson(SourceControlRepositoryInfo),
);
const decodeProviderAuthStartInput = Schema.decodeSync(Schema.toCodecJson(ProviderAuthStartInput));
const decodeProviderAuthRespondInput = Schema.decodeSync(
  Schema.toCodecJson(ProviderAuthRespondInput),
);
const decodeProviderAuthCancelInput = Schema.decodeSync(
  Schema.toCodecJson(ProviderAuthCancelInput),
);
const decodeProviderSetupInput = Schema.decodeSync(Schema.toCodecJson(ProviderSetupInput));
const decodeProviderAuthState = Schema.decodeSync(Schema.toCodecJson(ProviderAuthState));

type ContractWsRpcTag =
  | (typeof WS_METHODS)[keyof typeof WS_METHODS]
  | (typeof ORCHESTRATION_V2_WS_METHODS)[keyof typeof ORCHESTRATION_V2_WS_METHODS];

// 1. Exact 45 WS RPC tags & 25 public orchestration commands
type _CheckWsRpcTagsExact = AssertTrue<IsExact<WireWsRpcTag, ContractWsRpcTag>>;
type _CheckPublicCommandTypesExact = AssertTrue<
  IsExact<WirePublicOrchestrationV2CommandType, PublicOrchestrationV2Command["type"]>
>;

// 2. Server-to-client JSON-encoded schema assignability into cockpitWireTypes
type _CheckServerConfigStream = AssertExtends<
  JsonEncoded<typeof ServerConfigStreamEvent>,
  WireServerConfigStreamEvent
>;
type _CheckServerProvider = AssertExtends<JsonEncoded<typeof ServerProvider>, WireProviderStatus>;
type _CheckServerProviderDelta = AssertExtends<
  JsonEncoded<typeof ServerProviderDelta>,
  WireProviderStatusDelta
>;
type _CheckServerProviderUpdated = AssertExtends<
  JsonEncoded<typeof ServerProviderUpdatedPayload>,
  WireServerProviderUpdatedPayload
>;
type _CheckServerSettings = AssertExtends<JsonEncoded<typeof ServerSettings>, WireServerSettings>;
type _CheckShellHttpSnapshot = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ShellHttpSnapshot>,
  WireOrchestrationV2ShellHttpSnapshot
>;
type _CheckShellResumable = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ShellResumable>,
  WireOrchestrationV2ShellResumable
>;
type _CheckShellStreamItem = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ShellStreamItem>,
  WireOrchestrationV2ShellStreamItem
>;
type _CheckThreadShell = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ThreadShell>,
  WireOrchestrationV2ThreadShell
>;
type _CheckThreadStreamItem = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ThreadStreamItem>,
  WireOrchestrationV2RawThreadStreamItem
>;
type _CheckThreadHistoryPage = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ThreadHistoryPage>,
  WireOrchestrationV2ThreadHistoryPage | WireOrchestrationV2CompactedThreadHistoryPage
>;
type _CheckCommandOutputFrame = AssertExtends<
  JsonEncoded<typeof OrchestrationV2CommandOutputFrame>,
  WireCommandOutputFrame
>;
type _CheckWorktreeSetupEvent = AssertExtends<
  JsonEncoded<typeof WorktreeSetupStreamEvent>,
  WireWorktreeSetupEvent
>;
type _CheckWorktreeSetupCancelResult = AssertExtends<
  JsonEncoded<typeof WorktreeSetupCancelResult>,
  WireWorktreeSetupCancelResult
>;
type _CheckThreadFamily = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ThreadFamily>,
  WireOrchestrationV2ThreadFamily
>;
type _CheckOlderSettledPage = AssertExtends<
  JsonEncoded<typeof OrchestrationV2OlderSettledThreadsPage>,
  WireOrchestrationV2OlderSettledThreadsPage
>;
type _CheckForceStopResult = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ForceStopThreadResult>,
  WireOrchestrationV2ForceStopThreadResult
>;
type _CheckNativeChildWorkResult = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetNativeChildWorkResult>,
  WireOrchestrationV2GetNativeChildWorkResult
>;
type _CheckGetTurnItemResult = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetTurnItemResult>,
  WireOrchestrationV2GetTurnItemResult
>;
type _CheckSearchThreadsResult = AssertExtends<
  JsonEncoded<typeof OrchestrationV2SearchThreadsResult>,
  WireOrchestrationV2SearchThreadsResult
>;
type _CheckThreadLaunchResult = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ThreadLaunchResult>,
  WireOrchestrationV2ThreadLaunchResult
>;
type _CheckDispatchCommandResult = AssertExtends<
  JsonEncoded<typeof OrchestrationV2DispatchCommandResult>,
  WireOrchestrationV2DispatchCommandResult
>;
type _CheckSubagentTelemetryFrame = AssertExtends<
  JsonEncoded<typeof OrchestrationV2SubagentTelemetryFrame>,
  WireOrchestrationV2SubagentTelemetryFrame
>;
type _CheckGetThreadSubagentsResult = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetThreadSubagentsResult>,
  WireOrchestrationV2GetThreadSubagentsResult
>;
type _CheckClaudeVilleFocusResult = AssertExtends<
  JsonEncoded<typeof ClaudeVilleFocusResult>,
  WireClaudeVilleFocusResult
>;
type _CheckCockpitUiCommand = AssertExtends<
  JsonEncoded<typeof CockpitUiCommand>,
  WireCockpitUiCommand
>;
type _CheckPullRequestSummary = AssertExtends<
  JsonEncoded<typeof PullRequestSummary>,
  WirePullRequestSummary
>;
type _CheckPullRequestChecks = AssertExtends<
  JsonEncoded<typeof PullRequestChecks>,
  WirePullRequestChecks
>;
type _CheckProject = AssertExtends<JsonEncoded<typeof Project>, WireProject>;
type _CheckProjectSnapshot = AssertExtends<
  JsonEncoded<typeof ProjectSnapshot>,
  WireProjectSnapshot
>;
type _CheckProjectEnsureScratchResult = AssertExtends<
  JsonEncoded<typeof ProjectEnsureScratchResult>,
  WireProjectEnsureScratchResult
>;
type _CheckProjectCreateNewResult = AssertExtends<
  JsonEncoded<typeof ProjectCreateNewResult>,
  WireProjectCreateNewResult
>;
type _CheckProjectCloneStartResult = AssertExtends<
  JsonEncoded<typeof ProjectCloneStartResult>,
  WireProjectCloneStartResult
>;
type _CheckProjectCloneActionResult = AssertExtends<
  JsonEncoded<typeof ProjectCloneActionResult>,
  WireProjectCloneActionResult
>;
type _CheckProjectCloneListEvent = AssertExtends<
  JsonEncoded<typeof ProjectCloneListEvent>,
  WireProjectCloneListEvent
>;
type _CheckSourceControlRepositoryInfo = AssertExtends<
  JsonEncoded<typeof SourceControlRepositoryInfo>,
  WireSourceControlRepositoryInfo
>;
type _CheckProviderAuthState = AssertExtends<
  JsonEncoded<typeof ProviderAuthState>,
  WireProviderAuthState
>;
type _CheckFilesystemBrowseResult = AssertExtends<
  JsonEncoded<typeof FilesystemBrowseResult>,
  WireFilesystemBrowseResult
>;
type _CheckVcsListRefsResult = AssertExtends<
  JsonEncoded<typeof VcsListRefsResult>,
  WireVcsListRefsResult
>;
type _CheckAttachmentUploadResult = AssertExtends<
  JsonEncoded<typeof AttachmentCreateUploadUrlResult>,
  WireAttachmentCreateUploadUrlResult
>;
type _CheckAssetCreateUrlResult = AssertExtends<
  JsonEncoded<typeof AssetCreateUrlResult>,
  WireAssetCreateUrlResult
>;
type _CheckEnvironmentDescriptor = AssertExtends<
  JsonEncoded<typeof ExecutionEnvironmentDescriptor>,
  WireExecutionEnvironmentDescriptor
>;
type _CheckLocalAuthSessionState = AssertExtends<
  JsonEncoded<typeof LocalAuthSessionState>,
  WireLocalAuthSessionState
>;
type _CheckLocalAuthCreateSessionResult = AssertExtends<
  JsonEncoded<typeof LocalAuthCreateSessionResult>,
  WireLocalAuthCreateSessionResult
>;
type _CheckLocalAuthLaunchNonceResult = AssertExtends<
  JsonEncoded<typeof LocalAuthLaunchNonceResult>,
  WireLocalAuthLaunchNonceResult
>;
type _CheckLocalAuthDeleteSessionResult = AssertExtends<
  JsonEncoded<typeof LocalAuthDeleteSessionResult>,
  WireLocalAuthDeleteSessionResult
>;
type _CheckEnvironmentHttpError = AssertExtends<
  JsonEncoded<typeof EnvironmentHttpCommonError>,
  WireEnvironmentHttpError
>;

// 3. Client-to-server input payloads parity
type _CheckPublicCommandInput = AssertExtends<
  JsonEncoded<typeof PublicOrchestrationV2Command>,
  WirePublicOrchestrationV2Command
>;
type _CheckSecretRequestAnswerInput = AssertExtends<
  JsonEncoded<typeof SecretRequestAnswerInput>,
  WireSecretRequestAnswerInput
>;
type _CheckProjectMutationInput = AssertExtends<
  JsonEncoded<typeof ProjectMutation>,
  WireProjectMutation
>;
type _CheckProjectCreateNewInput = AssertExtends<
  JsonEncoded<typeof ProjectCreateNewInput>,
  WireProjectCreateNewInput
>;
type _CheckProjectCloneStartInput = AssertExtends<
  JsonEncoded<typeof ProjectCloneStartInput>,
  WireProjectCloneStartInput
>;
type _CheckProjectCloneActionInput = AssertExtends<
  JsonEncoded<typeof ProjectCloneActionInput>,
  WireProjectCloneActionInput
>;
type _CheckProjectCloneSubscribeInput = AssertExtends<
  JsonEncoded<typeof ProjectCloneSubscribeInput>,
  WireProjectCloneSubscribeInput
>;
type _CheckSourceControlRepositoryLookupInput = AssertExtends<
  JsonEncoded<typeof SourceControlRepositoryLookupInput>,
  WireSourceControlRepositoryLookupInput
>;
type _CheckProviderAuthStartInput = AssertExtends<
  JsonEncoded<typeof ProviderAuthStartInput>,
  WireProviderAuthStartInput
>;
type _CheckProviderAuthRespondInput = AssertExtends<
  JsonEncoded<typeof ProviderAuthRespondInput>,
  WireProviderAuthRespondInput
>;
type _CheckProviderAuthCancelInput = AssertExtends<
  JsonEncoded<typeof ProviderAuthCancelInput>,
  WireProviderAuthCancelInput
>;
type _CheckProviderSetupInput = AssertExtends<
  JsonEncoded<typeof ProviderSetupInput>,
  WireProviderSetupInput
>;
type _CheckPullRequestRefInput = AssertExtends<
  JsonEncoded<typeof PullRequestRef>,
  WirePullRequestRef
>;
type _CheckPullRequestActionInput = AssertExtends<
  JsonEncoded<typeof PullRequestActionInput>,
  WirePullRequestActionInput
>;
type _CheckLaunchEditorInput = AssertExtends<
  JsonEncoded<typeof LaunchEditorInput>,
  WireLaunchEditorInput
>;
type _CheckOpenExternalUrlInput = AssertExtends<
  JsonEncoded<typeof OpenExternalUrlInput>,
  WireOpenExternalUrlInput
>;
type _CheckFilesystemBrowseInput = AssertExtends<
  JsonEncoded<typeof FilesystemBrowseInput>,
  WireFilesystemBrowseInput
>;
type _CheckVcsListRefsInput = AssertExtends<
  JsonEncoded<typeof VcsListRefsInput>,
  WireVcsListRefsInput
>;
type _CheckVcsRemoveWorktreeInput = AssertExtends<
  JsonEncoded<typeof VcsRemoveWorktreeInput>,
  WireVcsRemoveWorktreeInput
>;
type _CheckAssetCreateUrlInput = AssertExtends<
  JsonEncoded<typeof AssetCreateUrlInput>,
  WireAssetCreateUrlInput
>;
type _CheckAttachmentUploadInput = AssertExtends<
  JsonEncoded<typeof AttachmentCreateUploadUrlInput>,
  WireAttachmentCreateUploadUrlInput
>;
type _CheckAttachmentDeleteInput = AssertExtends<
  JsonEncoded<typeof AttachmentDeleteInput>,
  WireAttachmentDeleteInput
>;
type _CheckWorktreeSetupSubscribeInput = AssertExtends<
  JsonEncoded<typeof WorktreeSetupSubscribeInput>,
  WireWorktreeSetupSubscribeInput
>;
type _CheckWorktreeSetupCancelInput = AssertExtends<
  JsonEncoded<typeof WorktreeSetupCancelInput>,
  WireWorktreeSetupCancelInput
>;
type _CheckThreadLaunchInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ThreadLaunchInput>,
  WireOrchestrationV2ThreadLaunchInput
>;
type _CheckSubscribeShellInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2SubscribeShellInput>,
  WireOrchestrationV2SubscribeShellInput
>;
type _CheckSubscribeThreadInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2SubscribeThreadInput>,
  WireOrchestrationV2SubscribeThreadInput
>;
type _CheckSubscribeCommandOutputInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2SubscribeCommandOutputInput>,
  WireOrchestrationV2SubscribeCommandOutputInput
>;
type _CheckSubscribeSubagentTelemetryInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2SubscribeSubagentTelemetryInput>,
  WireOrchestrationV2SubscribeSubagentTelemetryInput
>;
type _CheckGetThreadSubagentsInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetThreadSubagentsInput>,
  WireOrchestrationV2GetThreadSubagentsInput
>;
type _CheckSearchThreadsInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2SearchThreadsInput>,
  WireOrchestrationV2SearchThreadsInput
>;
type _CheckGetThreadFamilyInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetThreadFamilyInput>,
  WireOrchestrationV2GetThreadFamilyInput
>;
type _CheckGetOlderSettledInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetOlderSettledThreadsInput>,
  WireOrchestrationV2GetOlderSettledThreadsInput
>;
type _CheckForceStopInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2ForceStopThreadInput>,
  WireOrchestrationV2ForceStopThreadInput
>;
type _CheckNativeChildWorkInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetNativeChildWorkInput>,
  WireOrchestrationV2GetNativeChildWorkInput
>;
type _CheckGetTurnItemInput = AssertExtends<
  JsonEncoded<typeof OrchestrationV2GetTurnItemInput>,
  WireOrchestrationV2GetTurnItemInput
>;
type _CheckClaudeVilleFocusInput = AssertExtends<
  JsonEncoded<typeof ClaudeVilleFocusInput>,
  WireClaudeVilleFocusInput
>;
type _CheckCockpitFocusRequest = AssertExtends<
  JsonEncoded<typeof CockpitFocusRequest>,
  WireCockpitFocusRequest
>;
type _CheckCockpitSubscribeUiCommandsInput = AssertExtends<
  JsonEncoded<typeof CockpitSubscribeUiCommandsInput>,
  WireCockpitSubscribeUiCommandsInput
>;
type _CheckLocalAuthCreateSessionRequest = AssertExtends<
  JsonEncoded<typeof LocalAuthCreateSessionRequest>,
  WireLocalAuthCreateSessionRequest
>;
type _CheckServerRefreshProvidersInput = AssertExtends<
  JsonEncoded<typeof WsServerRefreshProvidersRpc.payloadSchema>,
  WireServerRefreshProvidersInput
>;
type _CheckServerUpdateSettingsInput = AssertExtends<
  JsonEncoded<typeof ServerUpdateSettingsInputSchema>,
  WireServerUpdateSettingsInput
>;
type _CheckSubscribeServerConfigInput = AssertExtends<
  JsonEncoded<typeof WsSubscribeServerConfigRpc.payloadSchema>,
  WireSubscribeServerConfigInput
>;

// 4. Reverse client-to-server input assignability (cockpit wire type -> server schema encoded input)
// Ensures cockpit outbound payload types can never silently widen beyond what the server schema accepts.
type _CheckReversePublicCommandInput = AssertExtends<
  WirePublicOrchestrationV2Command,
  JsonEncodedInput<typeof PublicOrchestrationV2Command>
>;
type _CheckReverseSecretRequestAnswerInput = AssertExtends<
  WireSecretRequestAnswerInput,
  JsonEncodedInput<typeof SecretRequestAnswerInput>
>;
type _CheckReverseServerRefreshProvidersInput = AssertExtends<
  WireServerRefreshProvidersInput,
  JsonEncodedInput<typeof WsServerRefreshProvidersRpc.payloadSchema>
>;
type _CheckReverseServerUpdateSettingsInput = AssertExtends<
  WireServerUpdateSettingsInput,
  JsonEncodedInput<typeof ServerUpdateSettingsInputSchema>
>;
type _CheckReverseSubscribeServerConfigInput = AssertExtends<
  WireSubscribeServerConfigInput,
  JsonEncodedInput<typeof WsSubscribeServerConfigRpc.payloadSchema>
>;
type _CheckReverseProjectMutationInput = AssertExtends<
  WireProjectMutation,
  JsonEncodedInput<typeof ProjectMutation>
>;
type _CheckReverseProjectCreateNewInput = AssertExtends<
  WireProjectCreateNewInput,
  JsonEncodedInput<typeof ProjectCreateNewInput>
>;
type _CheckReverseProjectCloneStartInput = AssertExtends<
  WireProjectCloneStartInput,
  JsonEncodedInput<typeof ProjectCloneStartInput>
>;
type _CheckReverseProjectCloneActionInput = AssertExtends<
  WireProjectCloneActionInput,
  JsonEncodedInput<typeof ProjectCloneActionInput>
>;
type _CheckReverseProjectCloneSubscribeInput = AssertExtends<
  WireProjectCloneSubscribeInput,
  JsonEncodedInput<typeof ProjectCloneSubscribeInput>
>;
type _CheckReverseSourceControlRepositoryLookupInput = AssertExtends<
  WireSourceControlRepositoryLookupInput,
  JsonEncodedInput<typeof SourceControlRepositoryLookupInput>
>;
type _CheckReverseProviderAuthStartInput = AssertExtends<
  WireProviderAuthStartInput,
  JsonEncodedInput<typeof ProviderAuthStartInput>
>;
type _CheckReverseProviderAuthRespondInput = AssertExtends<
  WireProviderAuthRespondInput,
  JsonEncodedInput<typeof ProviderAuthRespondInput>
>;
type _CheckReverseProviderAuthCancelInput = AssertExtends<
  WireProviderAuthCancelInput,
  JsonEncodedInput<typeof ProviderAuthCancelInput>
>;
type _CheckReverseProviderSetupInput = AssertExtends<
  WireProviderSetupInput,
  JsonEncodedInput<typeof ProviderSetupInput>
>;
type _CheckReversePullRequestRefInput = AssertExtends<
  WirePullRequestRef,
  JsonEncodedInput<typeof PullRequestRef>
>;
type _CheckReversePullRequestActionInput = AssertExtends<
  WirePullRequestActionInput,
  JsonEncodedInput<typeof PullRequestActionInput>
>;
type _CheckReverseLaunchEditorInput = AssertExtends<
  WireLaunchEditorInput,
  JsonEncodedInput<typeof LaunchEditorInput>
>;
type _CheckReverseOpenExternalUrlInput = AssertExtends<
  WireOpenExternalUrlInput,
  JsonEncodedInput<typeof OpenExternalUrlInput>
>;
type _CheckReverseFilesystemBrowseInput = AssertExtends<
  WireFilesystemBrowseInput,
  JsonEncodedInput<typeof FilesystemBrowseInput>
>;
type _CheckReverseVcsListRefsInput = AssertExtends<
  WireVcsListRefsInput,
  JsonEncodedInput<typeof VcsListRefsInput>
>;
type _CheckReverseVcsRemoveWorktreeInput = AssertExtends<
  WireVcsRemoveWorktreeInput,
  JsonEncodedInput<typeof VcsRemoveWorktreeInput>
>;
type _CheckReverseAssetCreateUrlInput = AssertExtends<
  WireAssetCreateUrlInput,
  JsonEncodedInput<typeof AssetCreateUrlInput>
>;
type _CheckReverseAttachmentUploadInput = AssertExtends<
  WireAttachmentCreateUploadUrlInput,
  JsonEncodedInput<typeof AttachmentCreateUploadUrlInput>
>;
type _CheckReverseAttachmentDeleteInput = AssertExtends<
  WireAttachmentDeleteInput,
  JsonEncodedInput<typeof AttachmentDeleteInput>
>;
type _CheckReverseWorktreeSetupSubscribeInput = AssertExtends<
  WireWorktreeSetupSubscribeInput,
  JsonEncodedInput<typeof WorktreeSetupSubscribeInput>
>;
type _CheckReverseWorktreeSetupCancelInput = AssertExtends<
  WireWorktreeSetupCancelInput,
  JsonEncodedInput<typeof WorktreeSetupCancelInput>
>;
type _CheckReverseThreadLaunchInput = AssertExtends<
  WireOrchestrationV2ThreadLaunchInput,
  JsonEncodedInput<typeof OrchestrationV2ThreadLaunchInput>
>;
type _CheckReverseSubscribeShellInput = AssertExtends<
  WireOrchestrationV2SubscribeShellInput,
  JsonEncodedInput<typeof OrchestrationV2SubscribeShellInput>
>;
type _CheckReverseSubscribeThreadInput = AssertExtends<
  WireOrchestrationV2SubscribeThreadInput,
  JsonEncodedInput<typeof OrchestrationV2SubscribeThreadInput>
>;
type _CheckReverseSubscribeCommandOutputInput = AssertExtends<
  WireOrchestrationV2SubscribeCommandOutputInput,
  JsonEncodedInput<typeof OrchestrationV2SubscribeCommandOutputInput>
>;
type _CheckReverseSubscribeSubagentTelemetryInput = AssertExtends<
  WireOrchestrationV2SubscribeSubagentTelemetryInput,
  JsonEncodedInput<typeof OrchestrationV2SubscribeSubagentTelemetryInput>
>;
type _CheckReverseGetThreadSubagentsInput = AssertExtends<
  WireOrchestrationV2GetThreadSubagentsInput,
  JsonEncodedInput<typeof OrchestrationV2GetThreadSubagentsInput>
>;
type _CheckReverseSearchThreadsInput = AssertExtends<
  WireOrchestrationV2SearchThreadsInput,
  JsonEncodedInput<typeof OrchestrationV2SearchThreadsInput>
>;
type _CheckReverseGetThreadFamilyInput = AssertExtends<
  WireOrchestrationV2GetThreadFamilyInput,
  JsonEncodedInput<typeof OrchestrationV2GetThreadFamilyInput>
>;
type _CheckReverseGetOlderSettledInput = AssertExtends<
  WireOrchestrationV2GetOlderSettledThreadsInput,
  JsonEncodedInput<typeof OrchestrationV2GetOlderSettledThreadsInput>
>;
type _CheckReverseForceStopInput = AssertExtends<
  WireOrchestrationV2ForceStopThreadInput,
  JsonEncodedInput<typeof OrchestrationV2ForceStopThreadInput>
>;
type _CheckReverseNativeChildWorkInput = AssertExtends<
  WireOrchestrationV2GetNativeChildWorkInput,
  JsonEncodedInput<typeof OrchestrationV2GetNativeChildWorkInput>
>;
type _CheckReverseGetTurnItemInput = AssertExtends<
  WireOrchestrationV2GetTurnItemInput,
  JsonEncodedInput<typeof OrchestrationV2GetTurnItemInput>
>;
type _CheckReverseClaudeVilleFocusInput = AssertExtends<
  WireClaudeVilleFocusInput,
  JsonEncodedInput<typeof ClaudeVilleFocusInput>
>;
type _CheckReverseCockpitFocusRequest = AssertExtends<
  WireCockpitFocusRequest,
  JsonEncodedInput<typeof CockpitFocusRequest>
>;
type _CheckReverseCockpitSubscribeUiCommandsInput = AssertExtends<
  WireCockpitSubscribeUiCommandsInput,
  JsonEncodedInput<typeof CockpitSubscribeUiCommandsInput>
>;
type _CheckReverseLocalAuthCreateSessionRequest = AssertExtends<
  WireLocalAuthCreateSessionRequest,
  JsonEncodedInput<typeof LocalAuthCreateSessionRequest>
>;

// Keep compile-time checks referenced without emitting runtime overhead.
type _AllCompileTimeChecks = [
  _SanityNotNeverOrAny,
  _CheckWsRpcTagsExact,
  _CheckPublicCommandTypesExact,
  _CheckServerConfigStream,
  _CheckServerProvider,
  _CheckServerProviderDelta,
  _CheckServerProviderUpdated,
  _CheckServerSettings,
  _CheckShellHttpSnapshot,
  _CheckShellResumable,
  _CheckShellStreamItem,
  _CheckThreadShell,
  _CheckThreadStreamItem,
  _CheckThreadHistoryPage,
  _CheckCommandOutputFrame,
  _CheckWorktreeSetupEvent,
  _CheckWorktreeSetupCancelResult,
  _CheckThreadFamily,
  _CheckOlderSettledPage,
  _CheckForceStopResult,
  _CheckNativeChildWorkResult,
  _CheckGetTurnItemResult,
  _CheckSearchThreadsResult,
  _CheckThreadLaunchResult,
  _CheckDispatchCommandResult,
  _CheckSubagentTelemetryFrame,
  _CheckGetThreadSubagentsResult,
  _CheckClaudeVilleFocusResult,
  _CheckCockpitUiCommand,
  _CheckPullRequestSummary,
  _CheckPullRequestChecks,
  _CheckProject,
  _CheckProjectSnapshot,
  _CheckProjectEnsureScratchResult,
  _CheckProjectCreateNewResult,
  _CheckProjectCloneStartResult,
  _CheckProjectCloneActionResult,
  _CheckProjectCloneListEvent,
  _CheckSourceControlRepositoryInfo,
  _CheckProviderAuthState,
  _CheckFilesystemBrowseResult,
  _CheckVcsListRefsResult,
  _CheckAttachmentUploadResult,
  _CheckAssetCreateUrlResult,
  _CheckEnvironmentDescriptor,
  _CheckLocalAuthSessionState,
  _CheckLocalAuthCreateSessionResult,
  _CheckLocalAuthLaunchNonceResult,
  _CheckLocalAuthDeleteSessionResult,
  _CheckEnvironmentHttpError,
  _CheckPublicCommandInput,
  _CheckSecretRequestAnswerInput,
  _CheckProjectMutationInput,
  _CheckProjectCreateNewInput,
  _CheckProjectCloneStartInput,
  _CheckProjectCloneActionInput,
  _CheckProjectCloneSubscribeInput,
  _CheckSourceControlRepositoryLookupInput,
  _CheckProviderAuthStartInput,
  _CheckProviderAuthRespondInput,
  _CheckProviderAuthCancelInput,
  _CheckProviderSetupInput,
  _CheckPullRequestRefInput,
  _CheckPullRequestActionInput,
  _CheckLaunchEditorInput,
  _CheckOpenExternalUrlInput,
  _CheckFilesystemBrowseInput,
  _CheckVcsListRefsInput,
  _CheckVcsRemoveWorktreeInput,
  _CheckAssetCreateUrlInput,
  _CheckAttachmentUploadInput,
  _CheckAttachmentDeleteInput,
  _CheckWorktreeSetupSubscribeInput,
  _CheckWorktreeSetupCancelInput,
  _CheckThreadLaunchInput,
  _CheckSubscribeShellInput,
  _CheckSubscribeThreadInput,
  _CheckSubscribeCommandOutputInput,
  _CheckSubscribeSubagentTelemetryInput,
  _CheckGetThreadSubagentsInput,
  _CheckSearchThreadsInput,
  _CheckGetThreadFamilyInput,
  _CheckGetOlderSettledInput,
  _CheckForceStopInput,
  _CheckNativeChildWorkInput,
  _CheckGetTurnItemInput,
  _CheckClaudeVilleFocusInput,
  _CheckCockpitFocusRequest,
  _CheckCockpitSubscribeUiCommandsInput,
  _CheckLocalAuthCreateSessionRequest,
  _CheckServerRefreshProvidersInput,
  _CheckServerUpdateSettingsInput,
  _CheckSubscribeServerConfigInput,
  _CheckReversePublicCommandInput,
  _CheckReverseSecretRequestAnswerInput,
  _CheckReverseServerRefreshProvidersInput,
  _CheckReverseServerUpdateSettingsInput,
  _CheckReverseSubscribeServerConfigInput,
  _CheckReverseProjectMutationInput,
  _CheckReverseProjectCreateNewInput,
  _CheckReverseProjectCloneStartInput,
  _CheckReverseProjectCloneActionInput,
  _CheckReverseProjectCloneSubscribeInput,
  _CheckReverseSourceControlRepositoryLookupInput,
  _CheckReverseProviderAuthStartInput,
  _CheckReverseProviderAuthRespondInput,
  _CheckReverseProviderAuthCancelInput,
  _CheckReverseProviderSetupInput,
  _CheckReversePullRequestRefInput,
  _CheckReversePullRequestActionInput,
  _CheckReverseLaunchEditorInput,
  _CheckReverseOpenExternalUrlInput,
  _CheckReverseFilesystemBrowseInput,
  _CheckReverseVcsListRefsInput,
  _CheckReverseVcsRemoveWorktreeInput,
  _CheckReverseAssetCreateUrlInput,
  _CheckReverseAttachmentUploadInput,
  _CheckReverseAttachmentDeleteInput,
  _CheckReverseWorktreeSetupSubscribeInput,
  _CheckReverseWorktreeSetupCancelInput,
  _CheckReverseThreadLaunchInput,
  _CheckReverseSubscribeShellInput,
  _CheckReverseSubscribeThreadInput,
  _CheckReverseSubscribeCommandOutputInput,
  _CheckReverseSubscribeSubagentTelemetryInput,
  _CheckReverseGetThreadSubagentsInput,
  _CheckReverseSearchThreadsInput,
  _CheckReverseGetThreadFamilyInput,
  _CheckReverseGetOlderSettledInput,
  _CheckReverseForceStopInput,
  _CheckReverseNativeChildWorkInput,
  _CheckReverseGetTurnItemInput,
  _CheckReverseClaudeVilleFocusInput,
  _CheckReverseCockpitFocusRequest,
  _CheckReverseCockpitSubscribeUiCommandsInput,
  _CheckReverseLocalAuthCreateSessionRequest,
];

interface GoldenFixtureWireView {
  readonly schemaVersion: number;
  readonly rpcFraming: {
    readonly clientToServer: {
      readonly requestUnary: RpcRequestFrame<WirePublicOrchestrationV2Command, WireWsRpcTag>;
      readonly requestStream: RpcRequestFrame<
        WireOrchestrationV2SubscribeThreadInput,
        WireWsRpcTag
      >;
      readonly ack: RpcAckFrame;
      readonly interrupt: RpcInterruptFrame;
      readonly ping: RpcPingFrame;
    };
    readonly serverToClient: {
      readonly chunkSingle: RpcChunkFrame<WireOrchestrationV2ThreadEventStreamItem>;
      readonly chunkBatch: readonly [
        RpcChunkFrame<WireOrchestrationV2ThreadEventStreamItem>,
        RpcChunkFrame<WireOrchestrationV2ShellStreamItem>,
      ];
      readonly exitSuccess: RpcExitFrame<WireOrchestrationV2DispatchCommandResult>;
      readonly exitStreamSuccess: RpcExitFrame<unknown>;
      readonly exitFailureFail: RpcExitFrame<unknown>;
      readonly exitFailureDie: RpcExitFrame<unknown>;
      readonly exitFailureInterrupt: RpcExitFrame<unknown>;
      readonly pong: RpcPongFrame;
      readonly defect: RpcDefectFrame;
    };
  };
  readonly shellStream: {
    readonly snapshot: WireOrchestrationV2ShellStreamItem;
    readonly projectUpdated: WireOrchestrationV2ShellStreamItem;
    readonly projectRemoved: WireOrchestrationV2ShellStreamItem;
    readonly threadUpdated: WireOrchestrationV2ShellStreamItem;
    readonly threadRemoved: WireOrchestrationV2ShellStreamItem;
    readonly synchronized: WireOrchestrationV2ShellStreamItem;
    readonly snapshotRequired: WireOrchestrationV2ShellStreamItem;
  };
  readonly shellHttp: {
    readonly snapshot: WireOrchestrationV2ShellHttpSnapshot;
    readonly resumable: WireOrchestrationV2ShellResumable;
  };
  readonly threadStream: {
    readonly snapshotFull: WireOrchestrationV2ThreadSnapshotStreamItem;
    readonly snapshotBounded: WireOrchestrationV2ThreadSnapshotStreamItem;
    readonly snapshotBoundedWithIdTable: WireOrchestrationV2CompactedThreadSnapshotStreamItem;
    readonly synchronized: Extract<
      WireOrchestrationV2ThreadStreamItem,
      { readonly kind: "synchronized" }
    >;
    readonly events: ReadonlyArray<WireOrchestrationV2ThreadEventStreamItem>;
    readonly forwardCompatibility: {
      readonly unknownEvent: WireOrchestrationV2RawUnknownEventStreamItem;
      readonly unknownTurnItemEvent: WireOrchestrationV2RawUnknownEventStreamItem;
      readonly snapshotWithUnknownTurnItem: WireOrchestrationV2RawThreadSnapshotStreamItem;
    };
  };
  readonly threadHistoryPages: {
    readonly standardPage: WireOrchestrationV2ThreadHistoryPage;
    readonly standardPageWithIdTable: WireOrchestrationV2CompactedThreadHistoryPage;
    readonly workAnchorPage: WireOrchestrationV2ThreadHistoryPage;
  };
  readonly serverConfigStream: {
    readonly snapshot: Extract<WireServerConfigStreamEvent, { readonly type: "snapshot" }>;
    readonly providerStatusDeltas: Extract<
      WireServerConfigStreamEvent,
      { readonly type: "providerStatusDeltas" }
    >;
    readonly settingsUpdated: Extract<
      WireServerConfigStreamEvent,
      { readonly type: "settingsUpdated" }
    >;
  };
  readonly auxiliary: {
    readonly commandOutputFrames: ReadonlyArray<WireCommandOutputFrame>;
    readonly worktreeSetupEvents: ReadonlyArray<WireWorktreeSetupEvent>;
    readonly threadFamily: WireOrchestrationV2ThreadFamily;
    readonly nativeChildWork: WireOrchestrationV2GetNativeChildWorkResult;
    readonly turnItemResult: WireOrchestrationV2GetTurnItemResult;
    readonly searchThreadsResult: WireOrchestrationV2SearchThreadsResult;
    readonly pullRequestSummary: WirePullRequestSummary;
    readonly pullRequestChecks: WirePullRequestChecks;
    readonly attachmentUploadUrl: WireAttachmentCreateUploadUrlResult;
    readonly assetCreateUrl: WireAssetCreateUrlResult;
  };
}

describe("cockpitWireTypes.ts zero-Effect and golden fixture parity", () => {
  it("contains zero import statements, zero runtime code, and zero references to effect", () => {
    expect(cockpitWireTypesSource.length).toBeGreaterThan(1_000);
    expect(cockpitWireTypesSource).not.toMatch(/^\s*import\b/m);
    expect(cockpitWireTypesSource).not.toMatch(/effect/i);
    expect(cockpitWireTypesSource).not.toMatch(
      /^\s*export\s+(?:const|let|var|function|class|enum)\b/m,
    );
    expect(cockpitWireTypesSource).not.toMatch(/[:<|&]\s*any\b|\bas\s+any\b/);
  });

  it("matches all 45 mounted WS RPC tags and all 30 public orchestration commands", () => {
    const mountedTags = [...WsRpcGroup.requests.keys()].toSorted();
    const constantTags = [
      ...Object.values(WS_METHODS),
      ...Object.values(ORCHESTRATION_V2_WS_METHODS),
    ].toSorted();

    expect(mountedTags).toHaveLength(45);
    expect(mountedTags).toEqual(constantTags);

    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toHaveLength(30);
    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toContain("thread.pin.reorder");
    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toContain("thread.active.reorder");
    for (const forbidden of [
      "thread.archive",
      "thread.unarchive",
      "prepared-run.fail",
      "thread.guest-share.close",
      "thread.guest-message.dismiss",
    ]) {
      expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).not.toContain(forbidden);
    }

    const _checks: _AllCompileTimeChecks | undefined = undefined;
    expect(_checks).toBeUndefined();
  });

  it("validates every orchestrationV2.golden.json section against cockpitWireTypes", () => {
    const fixture = goldenFixture as unknown as GoldenFixtureWireView;

    // 1. RPC framing
    expect(fixture.rpcFraming.clientToServer.requestUnary._tag).toBe("Request");
    expect(fixture.rpcFraming.clientToServer.requestUnary.tag).toBe(
      "orchestration.dispatchCommand",
    );
    expect(fixture.rpcFraming.clientToServer.requestUnary.payload.type).toBe("thread.pin");
    expect(fixture.rpcFraming.clientToServer.requestStream.tag).toBe(
      "orchestration.subscribeThread",
    );
    expect(fixture.rpcFraming.clientToServer.ack._tag).toBe("Ack");
    expect(fixture.rpcFraming.clientToServer.interrupt._tag).toBe("Interrupt");
    expect(fixture.rpcFraming.clientToServer.ping._tag).toBe("Ping");
    expect(fixture.rpcFraming.serverToClient.chunkSingle._tag).toBe("Chunk");
    expect(fixture.rpcFraming.serverToClient.chunkBatch).toHaveLength(2);
    expect(fixture.rpcFraming.serverToClient.exitSuccess.exit._tag).toBe("Success");
    expect(fixture.rpcFraming.serverToClient.exitFailureFail.exit._tag).toBe("Failure");
    expect(fixture.rpcFraming.serverToClient.exitFailureDie.exit._tag).toBe("Failure");
    expect(fixture.rpcFraming.serverToClient.exitFailureInterrupt.exit._tag).toBe("Failure");
    expect(fixture.rpcFraming.serverToClient.pong._tag).toBe("Pong");
    expect(fixture.rpcFraming.serverToClient.defect._tag).toBe("Defect");

    // 2. Shell stream + HTTP snapshot (including Stage 1d subagent/operator counters)
    expect(fixture.shellStream.snapshot.kind).toBe("snapshot");
    expect(fixture.shellStream.projectUpdated.kind).toBe("project.updated");
    expect(fixture.shellStream.projectRemoved.kind).toBe("project.removed");
    expect(fixture.shellStream.threadUpdated.kind).toBe("thread.updated");
    expect(fixture.shellStream.threadRemoved.kind).toBe("thread.removed");
    expect(fixture.shellStream.synchronized.kind).toBe("synchronized");
    expect(fixture.shellStream.snapshotRequired.kind).toBe("snapshot-required");
    expect(fixture.shellHttp.snapshot.threads[0]?.activeSubagentCount).toBe(1);
    expect(fixture.shellHttp.snapshot.threads[0]?.pendingOperatorActionCount).toBe(1);
    expect(fixture.shellHttp.resumable.resumable).toBe(true);

    // 3. Thread stream (full, bounded, compacted ID table, events, forward compatibility)
    expect(fixture.threadStream.snapshotFull.kind).toBe("snapshot");
    expect(fixture.threadStream.snapshotBounded.hasMoreHistory).toBe(true);
    expect(fixture.threadStream.snapshotBoundedWithIdTable.ids.length).toBeGreaterThan(0);
    expect(fixture.threadStream.synchronized.kind).toBe("synchronized");
    expect(fixture.threadStream.events.length).toBeGreaterThanOrEqual(40);
    expect(fixture.threadStream.forwardCompatibility.unknownEvent.event.type).toBe(
      "run.from-a-future-server",
    );
    expect(fixture.threadStream.forwardCompatibility.unknownTurnItemEvent.event.type).toBe(
      "turn-item.updated",
    );
    expect(
      fixture.threadStream.forwardCompatibility.snapshotWithUnknownTurnItem.projection.turnItems
        .length,
    ).toBeGreaterThan(fixture.threadStream.snapshotFull.projection.turnItems.length);

    // 4. Thread history pages (standard, compacted ID table, view=work anchor page)
    expect(fixture.threadHistoryPages.standardPage.hasMoreHistory).toBe(true);
    expect(fixture.threadHistoryPages.standardPageWithIdTable.ids.length).toBeGreaterThan(0);
    expect(fixture.threadHistoryPages.workAnchorPage.items.map((row) => row.item.type)).toEqual([
      "reasoning",
      "command_execution",
      "file_change",
      "dynamic_tool",
    ]);

    // 5. Server config stream
    expect(fixture.serverConfigStream.snapshot.type).toBe("snapshot");
    expect(fixture.serverConfigStream.snapshot.config.providers.length).toBeGreaterThan(0);
    expect(fixture.serverConfigStream.providerStatusDeltas.type).toBe("providerStatusDeltas");
    expect(fixture.serverConfigStream.settingsUpdated.type).toBe("settingsUpdated");

    // 6. Auxiliary payloads
    expect(fixture.auxiliary.commandOutputFrames).toHaveLength(2);
    expect(fixture.auxiliary.worktreeSetupEvents).toHaveLength(2);
    expect(fixture.auxiliary.threadFamily.threads).toHaveLength(2);
    expect(fixture.auxiliary.nativeChildWork.children).toHaveLength(1);
    expect(fixture.auxiliary.turnItemResult.item?.type).toBe("command_execution");
    expect(fixture.auxiliary.searchThreadsResult.matches).toHaveLength(1);
    expect(fixture.auxiliary.pullRequestSummary.number).toBe(108);
    expect(fixture.auxiliary.pullRequestChecks.checks).toHaveLength(1);
    expect(fixture.auxiliary.attachmentUploadUrl.attachmentId).toBe("att-upload-1");
    expect(fixture.auxiliary.assetCreateUrl.fileRevision).toBe("sha256:abc123");
  });

  it("matches Stage 1d subagent telemetry, paginated subagents, focus, auth, and secret answer wire shapes", () => {
    const telemetryFrame = {
      type: "snapshot",
      serverTimeMs: 1_780_000_000_000,
      entries: [
        {
          key: "thread-sub-1",
          subagentId: "node-sub-1",
          owningThreadId: "thread-root-1",
          parentThreadId: "thread-root-1",
          childThreadId: "thread-sub-1",
          origin: "app_owned",
          waveId: "run-1:wave-1",
          role: "auditor",
          title: "Verify wire types",
          providerDriver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          model: "claude-opus-5-5",
          effort: "high",
          nativeSessionId: null,
          cwd: "/workspace/hobotnica",
          projectName: "hobotnica",
          phase: "tool_running",
          activeToolName: "file_change",
          currentActivityLabel: "Editing cockpitWireTypes.ts",
          latestSnippet: "Synced 35 WS RPCs",
          workingSet: [
            {
              path: "/workspace/hobotnica/packages/contracts/src/cockpitWireTypes.ts",
              op: "edit",
              at: 1_780_000_000_000,
              source: "push",
            },
          ],
          toolCallCount: 24,
          planProgress: {
            completed: 1,
            total: 4,
            currentStep: "Write tests",
            steps: [
              { text: "Read contracts", status: "completed" },
              { text: "Write tests", status: "running" },
              { text: "Skip legacy check", status: "skipped" },
              { text: "Old lint gate", status: "failed" },
            ],
          },
          tokenUsage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 },
          pendingActions: [
            {
              kind: "approval",
              targetThreadId: "thread-sub-1",
              requestId: "req-1",
              audience: "operator",
              summary: "Run verification suite",
              awaitingSinceMs: 1_780_000_000_000,
            },
          ],
          failureSummary: null,
          failureClass: null,
          startedAtMs: 1_780_000_000_000,
          updatedAtMs: 1_780_000_000_000,
          completedAtMs: null,
        },
      ],
    } satisfies WireOrchestrationV2SubagentTelemetryFrame;
    expect(decodeTelemetryFrame(telemetryFrame)).toEqual(telemetryFrame);

    const subagentsPage = {
      entries: [
        {
          key: "thread-sub-1",
          subagentId: "node-sub-1",
          threadId: "thread-root-1",
          runId: "run-1",
          origin: "app_owned",
          driver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          childThreadId: "thread-sub-1",
          waveId: "run-1:wave-1",
          role: "auditor",
          title: "Verify wire types",
          model: "claude-opus-5-5",
          effort: "high",
          status: "running",
          phase: "tool_running",
          promptPreview: "Verify every wire type",
          resultPreview: null,
          activeToolName: "file_change",
          currentActivityLabel: "Editing cockpitWireTypes.ts",
          latestSnippet: "Synced 35 WS RPCs",
          toolCallCount: 24,
          failureSummary: null,
          failureClass: null,
          planProgress: {
            completed: 1,
            total: 4,
            currentStep: "Write tests",
            steps: [{ text: "Write tests", status: "running" }],
          },
          tokenUsage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 },
          pendingActionCount: 1,
          startedAtMs: 1_780_000_000_000,
          updatedAtMs: 1_780_000_000_000,
          completedAtMs: null,
        },
      ],
      nextCursor: null,
    } satisfies WireOrchestrationV2GetThreadSubagentsResult;
    expect(decodeThreadSubagentsResult(subagentsPage)).toEqual(subagentsPage);

    const truncatedFrame = {
      kind: "replace",
      text: "tail output\n",
      truncated: true,
      droppedLines: 42,
      running: true,
    } satisfies WireCommandOutputFrame;
    expect(decodeCommandOutputFrame(truncatedFrame)).toEqual(truncatedFrame);

    const uiCommand = {
      type: "focus",
      threadId: "thread-root-1",
      subagentId: "node-sub-1",
      childThreadId: "thread-sub-1",
      issuedAtMs: 1_780_000_000_000,
    } satisfies WireCockpitUiCommand;
    expect(decodeCockpitUiCommand(uiCommand)).toEqual(uiCommand);

    const focusResult = { ok: true, status: "focused" } satisfies WireClaudeVilleFocusResult;
    expect(decodeClaudeVilleFocusResult(focusResult)).toEqual(focusResult);

    const secretAnswers: ReadonlyArray<WireSecretRequestAnswerInput> = [
      { threadId: "t1", turnItemId: "i1", answer: { type: "save", secret: "sk-123" } },
      {
        threadId: "t1",
        turnItemId: "i1",
        answer: { type: "save", values: { email: "dev@example.com", token: "tok-1" } },
      },
      { threadId: "t1", turnItemId: "i1", answer: { type: "decline" } },
      {
        threadId: "t1",
        turnItemId: "i1",
        answer: { type: "reference", reference: { provider: "op", reference: "op://vault/item" } },
      },
    ];
    for (const answer of secretAnswers) {
      expect(decodeSecretRequestAnswerInput(answer as unknown as Schema.Json)).toEqual(answer);
    }

    const authSession = {
      authenticated: true,
      mode: "local",
      environmentId: "env-local",
    } satisfies WireLocalAuthSessionState;
    expect(decodeLocalAuthSessionState(authSession)).toEqual(authSession);
  });

  it("decodes v1.1 filesystem browse, provider auth, project creation, clone, and repo lookup wire shapes", () => {
    const browseInput = {
      partialPath: "~/code",
      cwd: "/home/dev",
      showHidden: true,
    } satisfies WireFilesystemBrowseInput;
    expect(decodeFilesystemBrowseInput(browseInput)).toEqual(browseInput);

    const browseResult = {
      parentPath: "/home/dev/code",
      entries: [{ name: ".config", fullPath: "/home/dev/code/.config" }],
      truncated: true,
    } satisfies WireFilesystemBrowseResult;
    expect(decodeFilesystemBrowseResult(browseResult)).toEqual(browseResult);

    const createNewInput = {
      name: "My App",
      parentPath: "/home/dev/projects",
    } satisfies WireProjectCreateNewInput;
    expect(decodeProjectCreateNewInput(createNewInput)).toEqual(createNewInput);

    const createNewResult = {
      projectId: "proj-1",
      workspaceRoot: "/home/dev/projects/my-app",
      commitError: "Git has no name or email on this machine.",
    } satisfies WireProjectCreateNewResult;
    expect(decodeProjectCreateNewResult(createNewResult)).toEqual(createNewResult);

    const repoLookupInput = {
      provider: "github",
      repository: "pingdotgg/t3code",
      cwd: "/home/dev/code",
    } satisfies WireSourceControlRepositoryLookupInput;
    expect(decodeSourceControlRepositoryLookupInput(repoLookupInput)).toEqual(repoLookupInput);

    const repoInfo = {
      provider: "github",
      nameWithOwner: "pingdotgg/t3code",
      url: "https://github.com/pingdotgg/t3code",
      sshUrl: "git@github.com:pingdotgg/t3code.git",
    } satisfies WireSourceControlRepositoryInfo;
    expect(decodeSourceControlRepositoryInfo(repoInfo)).toEqual(repoInfo);

    const cloneStartInput = {
      projectId: "proj-clone-1",
      title: "t3code",
      createdAt: "2026-11-27T22:00:00.000Z",
      provider: "github",
      repository: "pingdotgg/t3code",
      destinationPath: "/home/dev/code/t3code",
      protocol: "https",
    } satisfies WireProjectCloneStartInput;
    expect(decodeProjectCloneStartInput(cloneStartInput)).toEqual(cloneStartInput);

    const cloneStartResult = {
      projectId: "proj-clone-1",
      cwd: "/home/dev/code/t3code",
      remoteUrl: "https://github.com/pingdotgg/t3code.git",
      repository: repoInfo,
    } satisfies WireProjectCloneStartResult;
    expect(decodeProjectCloneStartResult(cloneStartResult)).toEqual(cloneStartResult);

    const cloneCancelInput = {
      projectId: "proj-clone-1",
    } satisfies WireProjectCloneActionInput;
    expect(decodeProjectCloneActionInput(cloneCancelInput)).toEqual(cloneCancelInput);

    const cloneCancelResult = { applied: true } satisfies WireProjectCloneActionResult;
    expect(decodeProjectCloneActionResult(cloneCancelResult)).toEqual(cloneCancelResult);

    const cloneSubInput = {} satisfies WireProjectCloneSubscribeInput;
    expect(decodeProjectCloneSubscribeInput(cloneSubInput)).toEqual(cloneSubInput);

    const cloneListEvent = [
      {
        projectId: "proj-clone-1",
        remoteUrl: "https://github.com/pingdotgg/t3code.git",
        destinationPath: "/home/dev/code/t3code",
        repository: repoInfo,
        phase: "running",
        stage: "receiving",
        percent: 42,
        detail: "1.2 MiB/s",
        stalled: false,
        error: null,
        startedAt: "2026-11-27T22:00:00.000Z",
        endedAt: null,
        sequence: 3,
      },
    ] satisfies WireProjectCloneListEvent;
    expect(decodeProjectCloneListEvent(cloneListEvent)).toEqual(cloneListEvent);

    const authStartInput = {
      instanceId: "antigravity",
      methodId: "oauth-google",
      returnUrl: "http://127.0.0.1:3873/",
      callbackMode: "server",
    } satisfies WireProviderAuthStartInput;
    expect(decodeProviderAuthStartInput(authStartInput)).toEqual(authStartInput);

    const authRespondInputs: ReadonlyArray<WireProviderAuthRespondInput> = [
      {
        instanceId: "antigravity",
        flowId: "flow-1",
        interactionId: "int-1",
        response: { type: "browser", action: "accept" },
      },
      {
        instanceId: "glm-acp",
        flowId: "flow-2",
        interactionId: "int-2",
        response: { type: "credentials", values: { apiKey: "sk-test" } },
      },
      {
        instanceId: "claudeAgent",
        flowId: "flow-3",
        interactionId: "int-3",
        response: { type: "terminal", data: "\r", binary: false, size: { cols: 80, rows: 24 } },
      },
    ];
    for (const input of authRespondInputs) {
      expect(decodeProviderAuthRespondInput(input as unknown as Schema.Json)).toEqual(input);
    }

    const authCancelInput = {
      instanceId: "antigravity",
      flowId: "flow-1",
    } satisfies WireProviderAuthCancelInput;
    expect(decodeProviderAuthCancelInput(authCancelInput)).toEqual(authCancelInput);

    const authSetupInput = { instanceId: "antigravity" } satisfies WireProviderSetupInput;
    expect(decodeProviderSetupInput(authSetupInput)).toEqual(authSetupInput);

    const authState = {
      instanceId: "antigravity",
      phase: "waiting",
      flowId: "flow-1",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      expiresAt: "2026-11-27T22:10:00.000Z",
      message: "Complete sign-in in your browser.",
      methods: [
        {
          id: "oauth-google",
          accountEmail: "dev@example.com",
          canRemove: true,
          name: "Google Sign-In",
          description: "Authenticate with Google",
          type: "agent",
        },
      ],
      interaction: {
        type: "browser",
        id: "int-1",
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        requiresConsent: true,
        acceptsCallback: true,
      },
      credentialOwner: "hobotnica",
    } satisfies WireProviderAuthState;
    expect(decodeProviderAuthState(authState)).toEqual(authState);
    expect(decodeProviderAuthState({ ...authState, credentialOwner: "t3" })).toEqual(authState);
  });
});

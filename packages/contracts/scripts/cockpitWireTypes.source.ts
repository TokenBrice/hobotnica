// Source of `src/cockpitWireTypes.gen.ts`: each exported `Wire*` alias names a JSON wire shape,
// usually `JsonEmitted` (server sends) or `JsonEncoded` (cockpit sends) of a contract schema.
// `scripts/generate-cockpit-wire-types.ts` expands them into plain declarations, so the cockpit
// never loads Effect. After editing this file or a schema it reads, regenerate.
import type * as Brand from "effect/Brand";
import type * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as Schema from "effect/Schema";

import type { AcpRegistryUrlAuthAction } from "../src/acpRegistry.ts";
import type {
  AgentFeedbackKind,
  AgentFeedbackPreview,
  AgentFeedbackRequestStatus,
  AgentFeedbackTrace,
} from "../src/agentFeedback.ts";
import type {
  AssetCreateMarkdownMediaUrlsInput,
  AssetCreateMarkdownMediaUrlsResult,
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AssetImageDimensions,
  AssetResource,
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
  NativeAppIconReference,
} from "../src/assets.ts";
import type { AssistantCitation } from "../src/assistantCitations.ts";
import type {
  AuthMcpClientAccess,
  LocalAuthCreateSessionRequest,
  LocalAuthCreateSessionResult,
  LocalAuthDeleteSessionResult,
  LocalAuthSessionState,
  ServerAuthDescriptor,
} from "../src/auth.ts";
import type { IsoDateTime } from "../src/baseSchemas.ts";
import type {
  ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
  ChatUnknownAttachment,
  PastedTextAttachmentSource,
  SnapShotAccessibility,
  SnapShotAccessibilityNode,
  SnapShotSource,
} from "../src/chatAttachment.ts";
import type {
  ClaudeVilleFocusInput,
  ClaudeVilleFocusResult,
  ClaudeVilleFocusStatus,
  CockpitFocusRequest,
  CockpitSubscribeUiCommandsInput,
  CockpitUiCommand,
  CockpitUiInsertDraftCommand,
} from "../src/cockpitUi.ts";
import type {
  ComposerContextRecord,
  ElementContextDetails,
  ElementContextSource,
  GuestMessageAttribution,
  OrchestrationMessageContext,
  PullRequestContextMetadata,
} from "../src/composerContext.ts";
import type { EditorId, LaunchEditorInput, OpenExternalUrlInput } from "../src/editor.ts";
import type {
  EnvironmentMachineKind,
  ExecutionEnvironmentCapabilities,
  ExecutionEnvironmentDescriptor,
  ExecutionEnvironmentPlatform,
  RepositoryIdentity,
  RepositoryIdentityLocator,
  RepositoryOrigin,
  ServerInstallation,
  ThreadEnvMode,
  WorktreeSubmodules,
} from "../src/environment.ts";
import type {
  EnvironmentAuthInvalidReason,
  EnvironmentHttpCommonError,
  EnvironmentOrchestrationShellSnapshotQuery,
  EnvironmentOrchestrationThreadBoundedSnapshotQuery,
  EnvironmentInternalErrorReason,
  EnvironmentOrchestrationThreadHistoryQuery,
  EnvironmentRequestInvalidReason,
  LocalAuthLaunchNonceResult,
} from "../src/environmentHttp.ts";
import type {
  FilesystemBrowseEntry,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
} from "../src/filesystem.ts";
import type {
  VcsListRefsInput,
  VcsListRefsResult,
  VcsRef,
  VcsRemoveWorktreeInput,
} from "../src/git.ts";
import type {
  ThreadGuestMessage,
  ThreadGuestMessageStatus,
  ThreadGuestShare,
} from "../src/guestShare.ts";
import type { ThreadIssueKey, ThreadIssueLink, ThreadIssueLinkSource } from "../src/issue.ts";
import type {
  KeybindingShortcut,
  KeybindingWhenNode,
  ResolvedKeybindingRule,
} from "../src/keybindings.ts";
import type { ManagedPolicySummary } from "../src/managedPolicy.ts";
import type {
  BooleanProviderOptionDescriptor,
  CustomModelSetting,
  ModelCapabilities,
  ProviderOptionChoice,
  ProviderOptionDescriptor,
  ProviderOptionSelections,
  ProviderOptionSelection,
  ProviderOptionSelectionValue,
  SelectProviderOptionDescriptor,
} from "../src/model.ts";
import type { ModelSelection } from "../src/modelSelection.ts";
import type { OrchestrationProjectShell } from "../src/orchestrationProject.ts";
import type {
  CheckpointOperation,
  OrchestrationV2CommandOutputFrame,
  ChildWorkspaceArtifact,
  DelegatedStructuredResult,
  DelegatedVerdict,
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ContextSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2ContextTransferResolution,
  OrchestrationV2ContextTransferType,
  OrchestrationV2ConversationMessage,
  OrchestrationV2CreationSource,
  OrchestrationV2DelegatedCompletionCohort,
  OrchestrationV2DelegatedCompletionDelivery,
  OrchestrationV2DelegatedCompletionTaskDelivery,
  OrchestrationV2DelegatedCompletionTaskDeliveryState,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2FileChangeDetail,
  OrchestrationV2FileSearchResult,
  OrchestrationV2ForceStopThreadInput,
  OrchestrationV2ForceStopThreadResult,
  OrchestrationV2GetNativeChildWorkInput,
  OrchestrationV2GetNativeChildWorkResult,
  OrchestrationV2GetOlderSettledThreadsInput,
  OrchestrationV2GetThreadFamilyInput,
  OrchestrationV2GetTurnItemInput,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2IdleCompaction,
  OrchestrationV2LimitRecovery,
  OrchestrationV2LimitRecoveryUpdate,
  OrchestrationV2LinkOrigin,
  OrchestrationV2LinkRequestStatus,
  OrchestrationV2LinkedSender,
  OrchestrationV2ModelSwitch,
  OrchestrationV2NativeChildStep,
  OrchestrationV2NativeChildWork,
  OrchestrationV2NativeRefStrength,
  OrchestrationV2Notification,
  OrchestrationV2NotificationSource,
  OrchestrationV2OlderSettledCount,
  OrchestrationV2OlderSettledCursor,
  OrchestrationV2OlderSettledThreads,
  OrchestrationV2OlderSettledThreadsPage,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2PendingRuntimeRequestSummary,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderGoalStatus,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderSessionDetached,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2RestartCancelledBackgroundWork,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RunBackgroundWorkCancelled,
  OrchestrationV2RunOutput,
  OrchestrationV2RunOutputSubmitted,
  OrchestrationV2RunStatus,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2SearchThreadsInput,
  OrchestrationV2SearchThreadsResult,
  OrchestrationV2SecretRequestField,
  OrchestrationV2SecretRequestStatus,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellResumable,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ShellThreadStatus,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentWorkflow,
  OrchestrationV2SubscribeCommandOutputInput,
  OrchestrationV2SubscribeShellInput,
  OrchestrationV2SubscribeThreadInput,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ThreadHistoryOrigin,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2ThreadLaunchResult,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadOpens,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2ThreadTranscript,
  OrchestrationV2ThreadVisit,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2UserInputQuestion,
  OrchestrationV2UserMessageInputIntent,
  OrchestrationV2WaveSynthesis,
  OrchestrationV2WebSearchResult,
  OrchestrationV2WorkflowAgent,
  OrchestrationV2WorkflowOrigin,
  OrchestrationV2WorkflowPhase,
  OrchestrationV2WorkflowRunHandles,
  PublicOrchestrationV2Command,
  RunLedgerRollup,
  WorktreeCleanupOutcome,
  WorktreeCleanupState,
} from "../src/orchestrationV2.ts";
import type {
  Project,
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  ProjectEnsureScratchResult,
  ProjectIconColor,
  ProjectIconOverride,
  ProjectMutation,
  ProjectScript,
  ProjectScriptIcon,
  ProjectSnapshot,
  ProjectTrackedFolder,
} from "../src/project.ts";
import type {
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneListEvent,
  ProjectClonePhase,
  ProjectCloneSnapshot,
  ProjectCloneStage,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneSubscribeInput,
} from "../src/projectClone.ts";
import type { ProviderInstanceConfig, ProviderInstanceMutation } from "../src/providerInstance.ts";
import type {
  ProviderApprovalDecision,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  RuntimeMode,
  UserInputAttachmentAnswerPayload,
  UserInputAttachments,
} from "../src/providerPolicy.ts";
import type {
  ThreadTokenUsageSnapshot,
  ToolActivityIcon,
  ToolActivityNativeAppReference,
  ToolActivitySource,
  ToolActivitySurface,
  TurnTokenUsage,
} from "../src/providerRuntime.ts";
import type {
  ProviderAuthCancelInput,
  ProviderAuthInteraction,
  ProviderAuthMethod,
  ProviderAuthRespondInput,
  ProviderAuthResponse,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderSetupInput,
} from "../src/providerSetup.ts";
import type {
  HttpQuotaAccount,
  ServerProviderResetCreditOption,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "../src/providerUsageLimits.ts";
import type {
  PullRequestAction,
  PullRequestActionInput,
  PullRequestActor,
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecks,
  PullRequestChecksState,
  PullRequestMergeMethod,
  PullRequestMergeability,
  PullRequestRef,
  PullRequestReviewDecision,
  PullRequestStackHead,
  PullRequestStackMembership,
  PullRequestState,
  PullRequestSummary,
  PullRequestUpdateMethod,
} from "../src/pullRequest.ts";
import type { TurnDiffInput, WsRpcGroup } from "../src/rpc.ts";
import type { SecretReference } from "../src/secretReference.ts";
import type { SecretRequestAnswerInput } from "../src/secretRequest.ts";
import type {
  EnvironmentTheme,
  ServerBuildInfo,
  ServerConfig,
  ServerConfigIssue,
  ServerConfigStreamEvent,
  ServerDrainState,
  ServerEventLoopStall,
  ServerObservability,
  ServerProviderAuth,
  ServerProviderAuthStatus,
  ServerProviderAvailability,
  ServerProviderCompatibilityAdvisory,
  ServerProviderCompatibilityStatus,
  ServerProviderModel,
  ServerProviderSkill,
  ServerProviderSlashCommand,
  ServerProviderState,
  ServerProviderSubProvider,
  ServerProviderUpdateRequiredModel,
  ServerProviderUpdateState,
  ServerProviderUpdatedPayload,
  ServerProviderVersionAdvisory,
  ServerProviderWorkspaceSnapshot,
} from "../src/server.ts";
import type {
  BackgroundActivityOverrides,
  BackgroundActivitySettings,
  ClientServerSettingsPatch,
  ModelFavorite,
  ProjectSettingsOverrides,
  ProviderModelPreferences,
  SecretProviderConfig,
  ServerSettings,
  SnoozePresetDay,
  SnoozePresetSetting,
  SourceControlWritingStyleSettings,
  StorageCleanupSettings,
  TeamRoster,
  TeamRosterSeat,
  TextGeneratorConfig,
  UsageModelPriceOverride,
  WorktreeCleanup,
  WorktreeCleanupRules,
  WorktreeKeepWhen,
} from "../src/settings.ts";
import type { SettingsSecretValue } from "../src/settingsSecretValue.ts";
import type {
  SourceControlCloneProtocol,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "../src/sourceControl.ts";
import type {
  DelegatedTaskPause,
  OrchestrationV2GetThreadSubagentsInput,
  OrchestrationV2GetThreadSubagentsResult,
  OrchestrationV2SubagentSummary,
  OrchestrationV2SubagentTelemetryFrame,
  OrchestrationV2SubscribeSubagentTelemetryInput,
  SubagentActivityOrigin,
  SubagentActivityPhase,
  SubagentPendingAction,
  SubagentPendingActionAudience,
  SubagentPendingActionKind,
  SubagentPlanProgress,
  SubagentTelemetryEntry,
  SubagentTokenUsage,
  SubagentWorkingSetEntry,
  SubagentWorkingSetOp,
} from "../src/subagentTelemetry.ts";
import type {
  PullRequestWatchUntil,
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
  ThreadPullRequestLinkSource,
  ThreadPullRequestSnapshot,
  ThreadPullRequestStack,
  ThreadPullRequestStackLayer,
  ThreadPullRequestWatch,
} from "../src/threadPullRequest.ts";
import type { OrchestrationThreadSearchMatch } from "../src/threadSearch.ts";
import type {
  LastThreadTitleRegeneration,
  ThreadTitleRegeneration,
  ThreadTitleRegenerationStatus,
} from "../src/threadTitle.ts";
import type { UsageModelFilter } from "../src/usage.ts";
import type {
  ApprovedVerifyGate,
  ProposedVerifyGate,
  VerifyGateDefinition,
  VerifyGateDiffInput,
  VerifyGateDiffResult,
  VerifyGateRequiredError,
  VerifyGateResult,
  VerifyGateStatusResult,
} from "../src/verifyGate.ts";
import type {
  WorktreeSetupCancelInput,
  WorktreeSetupCancelResult,
  WorktreeSetupPhase,
  WorktreeSetupSnapshot,
  WorktreeSetupStage,
  WorktreeSetupStageId,
  WorktreeSetupStageStatus,
  WorktreeSetupSubscribeInput,
} from "../src/worktreeSetup.ts";

export type IsExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type IsIdentical<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export type UnbrandKey<K> = K extends Brand.Brand<string> ? string : K;
export type OptionalKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? K : never }[keyof T];
export type RequiredKeys<T> = Exclude<keyof T, OptionalKeys<T>>;

export type Discriminants = "type" | "_tag" | "kind" | "operation";
export type MatchingVariant<E, D> = D extends object
  ? D extends Pick<E, Extract<Discriminants, keyof E>>
    ? D
    : never
  : never;
export type PresentAt<D, K> = D extends unknown ? (K extends keyof D ? D[K] : never) : never;
export type ValueAt<D, K> = [PresentAt<D, K>] extends [never] ? unknown : PresentAt<D, K>;
export type ArrayItem<T> = T extends ReadonlyArray<infer Item> ? Item : never;
export type RecordValue<T> = T extends object ? T[keyof T] : never;
export type EmittedRequiredKeys<E, D> =
  | RequiredKeys<E>
  | ([D] extends [never] ? never : Exclude<keyof E & RequiredKeys<D>, "defaultThreadEnvMode">);
export type OpenDiscriminant<E, D> = [D] extends [never]
  ? never
  : {
      [K in Extract<Discriminants, keyof E & keyof D>]-?: string extends E[K]
        ? string extends UnbrandKey<D[K]>
          ? never
          : K
        : never;
    }[Extract<Discriminants, keyof E & keyof D>];
// These encoders write canonical fields for legacy model selections, icons, and kind fallbacks.
export type HasCanonicalEncoding<E, D> = [D] extends [never]
  ? false
  : IsExact<E, typeof ModelSelection.Encoded> extends true
    ? unknown extends D
      ? false
      : true
    : IsExact<NonNullable<D>, ProjectIconOverride> extends true
      ? true
      : "kind" extends OpenDiscriminant<E, D>
        ? IsExact<D, OrchestrationV2NotificationSource> extends true
          ? true
          : IsExact<D, OrchestrationV2PendingBackgroundTask>
        : false;
export type CompatibilityDiscriminant<E, D> =
  HasCanonicalEncoding<E, D> extends true ? never : OpenDiscriminant<E, D>;

// Compare encoded fields. Decoded types refine open compatibility transforms and keys that
// the server always emits from decoding defaults. OmittedWhenNull can leave defaultThreadEnvMode absent.
export type NormalizeWire<E, D = unknown> =
  IsExact<E, Schema.Json> extends true ? Schema.Json : NormalizeWireValue<E, D>;

export type NormalizeWireValue<E, D> = unknown extends E
  ? [D] extends [never]
    ? unknown
    : IsExact<unknown, D> extends true
      ? unknown
      : NormalizeWire<D>
  : E extends Brand.Brand<string>
    ? E extends string
      ? string
      : E extends number
        ? number
        : E
    : E extends Date | DateTime.Utc
      ? string
      : E extends Duration.Duration
        ? number
        : E extends string | number | boolean | null | undefined | void
          ? E
          : E extends ReadonlyArray<infer Item>
            ? number extends E["length"]
              ? E extends readonly [unknown, ...Array<unknown>]
                ? { [K in keyof E]: NormalizeWire<E[K], ValueAt<D, K>> }
                : E extends unknown[]
                  ? Array<NormalizeWire<Item, ArrayItem<D>>>
                  : ReadonlyArray<NormalizeWire<Item, ArrayItem<D>>>
              : { [K in keyof E]: NormalizeWire<E[K], ValueAt<D, K>> }
            : E extends object
              ? string extends UnbrandKey<keyof E>
                ? { readonly [K in keyof E as UnbrandKey<K>]: NormalizeWire<E[K], RecordValue<D>> }
                : CompatibilityDiscriminant<E, D> extends never
                  ? HasCanonicalEncoding<E, D> extends true
                    ? NormalizeWire<NonNullable<D>>
                    : NormalizeObject<E, MatchingVariant<E, D>>
                  : never
              : E;

export type NormalizeObject<E, D> = {
  readonly [K in EmittedRequiredKeys<E, D> as UnbrandKey<K>]-?: NormalizeWire<
    K extends RequiredKeys<E> ? E[K] : Exclude<E[K], undefined>,
    ValueAt<D, K>
  >;
} & {
  readonly [K in Exclude<keyof E, EmittedRequiredKeys<E, D>> as UnbrandKey<K>]?: Exclude<
    NormalizeWire<Exclude<E[K], undefined>, ValueAt<D, K>>,
    undefined
  >;
};

export type JsonEncoded<S extends Schema.Constraint> = NormalizeWire<S["Encoded"]>;
export type JsonEmitted<S extends Schema.Constraint> = S extends {
  readonly to: { readonly schema: infer Inner extends Schema.Constraint };
}
  ? JsonEmitted<Inner>
  : NormalizeWire<S["Encoded"], S["Type"]>;

export type MountedRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;
export type EmittedResponseSchema<Rpc extends MountedRpc> = Rpc["successSchema"] extends {
  readonly success: infer Item extends Schema.Constraint;
}
  ? Item
  : Rpc["successSchema"];
export type RpcResponse<Rpc extends MountedRpc> = Rpc["successSchema"] extends {
  readonly success: Schema.Constraint;
}
  ? JsonEmitted<EmittedResponseSchema<Rpc>>
  : JsonUnaryResponse<JsonEmitted<EmittedResponseSchema<Rpc>>>;
// Effect's JSON codec encodes undefined success values as null. Void RPCs keep their caller type.
export type JsonUnaryResponse<T> = [T] extends [void]
  ? T
  : undefined extends T
    ? Exclude<T, undefined> | null
    : T;

export type EncodedWsRpcMap = {
  [Rpc in MountedRpc as Rpc["_tag"]]: {
    readonly payload: JsonEncoded<Rpc["payloadSchema"]>;
    readonly response: RpcResponse<Rpc>;
    readonly stream: Rpc["successSchema"] extends { readonly success: Schema.Constraint }
      ? true
      : false;
  };
};

// Helpers for wire shapes that no single schema names.
type FieldOf<T, K extends PropertyKey> = NonNullable<
  T extends unknown ? (K extends keyof T ? T[K] : never) : never
>;
type ElementOf<T> = T extends ReadonlyArray<infer Item> ? Item : never;
type WithType<T, Type extends string> = T extends { readonly type: infer Types }
  ? Type extends Types
    ? T
    : never
  : never;
type TurnItemOf<Type extends string> = Extract<
  WireOrchestrationV2TurnItem,
  { readonly type: Type }
>;
type CommandOf<Type extends string> = Extract<
  WirePublicOrchestrationV2Command,
  { readonly type: Type }
>;
type WithField<T, K extends PropertyKey, V> = T extends unknown
  ? K extends keyof T
    ? Omit<T, K> & { readonly [P in K]: V }
    : T
  : never;
type PartialKeys<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
type Compacted<T> = Omit<T, "projection" | "idTable"> & {
  readonly projection: { readonly [key: string]: unknown };
  readonly ids: WireRecordIdTable;
};
type WsRpcEntry<Payload, Response, Stream extends boolean> = {
  readonly payload: Payload;
  readonly response: Response;
  readonly stream: Stream;
};

// Mutual assignability alone equates weak (all-optional) objects with records.
type SameShape<A, B> = IsExact<A, B> extends true ? IsExact<keyof A, keyof B> : false;

// Inputs the cockpit sends in canonical form, while the server also decodes legacy model
// selections and option objects, and attachment types newer than this cockpit.
type CanonicalInput<T> =
  SameShape<T, WireChatAttachment> extends true
    ? WireSendableChatAttachment
    : SameShape<
          Exclude<T, null | undefined>,
          JsonEncoded<typeof ProviderOptionSelections>
        > extends true
      ? ReadonlyArray<WireProviderOptionSelection> | Extract<T, null | undefined>
      : T extends unknown
        ? CanonicalInputMember<T>
        : never;
type CanonicalInputMember<T> =
  SameShape<T, JsonEncoded<typeof ModelSelection>> extends true
    ? WireModelSelection
    : IsExact<T, Schema.Json> extends true
      ? T
      : T extends readonly [unknown, ...Array<unknown>]
        ? { [K in keyof T]: CanonicalInput<T[K]> }
        : T extends Array<infer Item>
          ? Array<CanonicalInput<Item>>
          : T extends ReadonlyArray<infer Item>
            ? ReadonlyArray<CanonicalInput<Item>>
            : T extends object
              ? { readonly [K in keyof T]: CanonicalInput<T[K]> }
              : T;

/**
 * The WS surface the cockpit types against. Settings, keybindings, and thread streams stay
 * compatible with other server versions, so a few entries differ from the mounted schemas:
 * canonical command payloads where the server also decodes legacy inputs, and thread frames
 * that may be compacted or carry events this cockpit does not know yet.
 */
type CockpitWsRpcMap = Omit<
  EncodedWsRpcMap,
  | "server.updateSettings"
  | "projects.mutate"
  | "orchestration.dispatchCommand"
  | "orchestration.launchThread"
  | "orchestration.subscribeThread"
> & {
  readonly "server.updateSettings": WsRpcEntry<
    WireServerUpdateSettingsInput,
    WireServerSettings,
    false
  >;
  readonly "projects.mutate": WsRpcEntry<
    WireProjectMutation,
    EncodedWsRpcMap["projects.mutate"]["response"],
    false
  >;
  readonly "orchestration.dispatchCommand": WsRpcEntry<
    WirePublicOrchestrationV2Command,
    EncodedWsRpcMap["orchestration.dispatchCommand"]["response"],
    false
  >;
  readonly "orchestration.launchThread": WsRpcEntry<
    WireOrchestrationV2ThreadLaunchInput,
    EncodedWsRpcMap["orchestration.launchThread"]["response"],
    false
  >;
  readonly "orchestration.subscribeThread": WsRpcEntry<
    EncodedWsRpcMap["orchestration.subscribeThread"]["payload"],
    WireOrchestrationV2RawThreadStreamItem,
    true
  >;
};

/**
 * Schema shapes the cockpit reads through a looser alias so it keeps working against other
 * server versions. The generator prints the alias wherever the schema shape occurs.
 */
export type CockpitWireOverrides = {
  readonly WireServerSettings: JsonEmitted<typeof ServerSettings>;
  readonly WireResolvedKeybindingRule: JsonEmitted<typeof ResolvedKeybindingRule>;
  readonly WireProjectSettingsOverrides: JsonEmitted<typeof ProjectSettingsOverrides>;
  readonly WireProviderInstanceEnvironmentVariable: ProviderInstanceEnvironmentElement;
  readonly WireOrchestrationV2ThreadStreamItem: JsonEmitted<typeof OrchestrationV2ThreadStreamItem>;
};
type ProviderInstanceEnvironmentElement = ElementOf<
  FieldOf<JsonEmitted<typeof ProviderInstanceConfig>, "environment">
>;

export type WireJsonValue = Schema.Json;
export type WireJsonObject = Schema.JsonObject;

export type WireIsoDateTime = JsonEmitted<typeof IsoDateTime>;
/** Interned string/number ID table emitted when `acceptCompactIds` / `compactIds=1` is enabled. */
export type WireRecordIdTable = ReadonlyArray<string | number>;
export type WireProviderOptionSelectionValue = JsonEmitted<typeof ProviderOptionSelectionValue>;
export type WireProviderOptionSelection = JsonEmitted<typeof ProviderOptionSelection>;
export type WireModelSelection = JsonEmitted<typeof ModelSelection>;
export type WireModelSelectionPatch = Partial<WireModelSelection>;
export type WireProviderOptionChoice = JsonEmitted<typeof ProviderOptionChoice>;
export type WireSelectProviderOptionDescriptor = JsonEmitted<typeof SelectProviderOptionDescriptor>;
export type WireBooleanProviderOptionDescriptor = JsonEmitted<
  typeof BooleanProviderOptionDescriptor
>;
export type WireProviderOptionDescriptor = JsonEmitted<typeof ProviderOptionDescriptor>;
export type WireModelCapabilities = JsonEmitted<typeof ModelCapabilities>;
export type WireCustomModelSetting = JsonEmitted<typeof CustomModelSetting>;
export type WireRuntimeMode = JsonEmitted<typeof RuntimeMode>;
export type WireProviderInteractionMode = JsonEmitted<typeof ProviderInteractionMode>;
export type WireProviderRequestKind = JsonEmitted<typeof ProviderRequestKind>;
export type WireProviderApprovalDecision = JsonEmitted<typeof ProviderApprovalDecision>;
export type WireProviderApprovalFullAccessOverride = JsonEmitted<
  typeof ProviderApprovalFullAccessOverride
>;
export type WireProviderApprovalOption = JsonEmitted<typeof ProviderApprovalOption>;
export type WireProviderApprovalPushHooks = JsonEmitted<typeof ProviderApprovalPushHooks>;
export type WireProviderUserInputAnswers = JsonEmitted<typeof ProviderUserInputAnswers>;
export type WireSnapShotAccessibilityBounds = NonNullable<WireSnapShotAccessibilityNode["bounds"]>;
export type WireSnapShotAccessibilityState = NonNullable<WireSnapShotAccessibilityNode["state"]>;
export type WireSnapShotAccessibilityNode = JsonEmitted<typeof SnapShotAccessibilityNode>;
export type WireSnapShotAccessibility = JsonEmitted<typeof SnapShotAccessibility>;
export type WireSnapShotSource = JsonEmitted<typeof SnapShotSource>;
export type WirePastedTextAttachmentSource = JsonEmitted<typeof PastedTextAttachmentSource>;
export type WireChatImageAttachment = JsonEmitted<typeof ChatImageAttachment>;
export type WireChatFileAttachment = JsonEmitted<typeof ChatFileAttachment>;
export type WireChatUnknownAttachment = JsonEmitted<typeof ChatUnknownAttachment>;
export type WireSendableChatAttachment = WireChatImageAttachment | WireChatFileAttachment;
export type WireChatAttachment = JsonEmitted<typeof ChatAttachment>;
export type WireUserInputAttachments = JsonEmitted<typeof UserInputAttachments>;
export type WireUserInputAttachmentAnswerPayload = JsonEmitted<
  typeof UserInputAttachmentAnswerPayload
>;
export type WireAssistantCitation = JsonEmitted<typeof AssistantCitation>;
export type WirePullRequestContextMetadata = JsonEmitted<typeof PullRequestContextMetadata>;
export type WireElementContextSource = JsonEmitted<typeof ElementContextSource>;
export type WireElementContextDetails = JsonEmitted<typeof ElementContextDetails>;
export type WireComposerContextRecord = JsonEmitted<typeof ComposerContextRecord>;
export type WireGuestMessageAttribution = JsonEmitted<typeof GuestMessageAttribution>;
export type WireOrchestrationMessageContext = JsonEmitted<typeof OrchestrationMessageContext>;
export type WirePullRequestState = JsonEmitted<typeof PullRequestState>;
export type WirePullRequestReviewDecision = JsonEmitted<typeof PullRequestReviewDecision>;
export type WirePullRequestChecksState = JsonEmitted<typeof PullRequestChecksState>;
export type WirePullRequestMergeability = JsonEmitted<typeof PullRequestMergeability>;
export type WirePullRequestMergeMethod = JsonEmitted<typeof PullRequestMergeMethod>;
export type WirePullRequestUpdateMethod = JsonEmitted<typeof PullRequestUpdateMethod>;
export type WirePullRequestAction = JsonEmitted<typeof PullRequestAction>;
export type WirePullRequestCheckStatus = JsonEmitted<typeof PullRequestCheckStatus>;
export type WirePullRequestRef = JsonEmitted<typeof PullRequestRef>;
export type WirePullRequestStackHead = JsonEmitted<typeof PullRequestStackHead>;
export type WirePullRequestActionInput = JsonEncoded<typeof PullRequestActionInput>;
export type WirePullRequestActor = JsonEmitted<typeof PullRequestActor>;
export type WirePullRequestCheck = JsonEmitted<typeof PullRequestCheck>;
export type WirePullRequestStackMembership = JsonEmitted<typeof PullRequestStackMembership>;
export type WirePullRequestSummary = JsonEmitted<typeof PullRequestSummary>;
export type WirePullRequestChecks = JsonEmitted<typeof PullRequestChecks>;
export type WireThreadLinkedPullRequest = JsonEncoded<typeof ThreadLinkedPullRequest>;
export type WireThreadPullRequestLinkSource = JsonEmitted<typeof ThreadPullRequestLinkSource>;
export type WireThreadPullRequestSnapshot = JsonEmitted<typeof ThreadPullRequestSnapshot>;
export type WireThreadPullRequestStackLayer = JsonEmitted<typeof ThreadPullRequestStackLayer>;
export type WireThreadPullRequestStack = JsonEmitted<typeof ThreadPullRequestStack>;
export type WireThreadPullRequestKey = JsonEmitted<typeof ThreadPullRequestKey>;
export type WirePullRequestWatchUntil = JsonEmitted<typeof PullRequestWatchUntil>;
export type WireThreadPullRequestWatch = JsonEmitted<typeof ThreadPullRequestWatch>;
export type WireThreadPullRequestLink = JsonEmitted<typeof ThreadPullRequestLink>;
export type WireThreadIssueLinkSource = JsonEmitted<typeof ThreadIssueLinkSource>;
export type WireThreadIssueKey = JsonEmitted<typeof ThreadIssueKey>;
export type WireThreadIssueLink = JsonEmitted<typeof ThreadIssueLink>;
export type WireThreadEnvMode = JsonEmitted<typeof ThreadEnvMode>;
export type WireWorktreeSubmodules = JsonEmitted<typeof WorktreeSubmodules>;
export type WireRepositoryIdentityLocator = JsonEmitted<typeof RepositoryIdentityLocator>;
export type WireRepositoryOrigin = JsonEmitted<typeof RepositoryOrigin>;
export type WireRepositoryIdentity = JsonEmitted<typeof RepositoryIdentity>;
export type WireProjectScriptIcon = JsonEmitted<typeof ProjectScriptIcon>;
export type WireProjectScript = JsonEmitted<typeof ProjectScript>;
export type WireProjectTrackedFolder = JsonEmitted<typeof ProjectTrackedFolder>;
export type WireProjectAddedFolder = ElementOf<FieldOf<WireProjectMutation, "trackFolders">>;
export type WireProjectIconColor = JsonEmitted<typeof ProjectIconColor>;
export type WireProjectIcon = NonNullable<WireProject["projectIcon"]>;
export type WireVerifyGateDefinition = JsonEmitted<typeof VerifyGateDefinition>;
export type WireApprovedVerifyGate = JsonEmitted<typeof ApprovedVerifyGate>;
export type WireProposedVerifyGate = JsonEmitted<typeof ProposedVerifyGate>;
export type WireVerifyGateResult = JsonEmitted<typeof VerifyGateResult>;
export type WireVerifyGateRequiredError = JsonEmitted<typeof VerifyGateRequiredError>;
export type WireVerifyGateStatusResult = JsonEmitted<typeof VerifyGateStatusResult>;
export type WireTurnDiffInput = JsonEncoded<typeof TurnDiffInput>;
export type WireTurnDiffResult = EncodedWsRpcMap["threads.turnDiff"]["response"];
export type WireVerifyGateDiffInput = JsonEncoded<typeof VerifyGateDiffInput>;
export type WireVerifyGateDiffResult = JsonEmitted<typeof VerifyGateDiffResult>;
export type WireOrchestrationProjectShell = JsonEmitted<typeof OrchestrationProjectShell>;
export type WireProject = JsonEmitted<typeof Project>;
export type WireProjectSnapshot = JsonEmitted<typeof ProjectSnapshot>;
export type WireProjectMutation = JsonEmitted<typeof ProjectMutation>;
export type WireProjectEnsureScratchResult = JsonEmitted<typeof ProjectEnsureScratchResult>;
export type WireProjectCreateNewInput = JsonEncoded<typeof ProjectCreateNewInput>;
export type WireProjectCreateNewResult = JsonEmitted<typeof ProjectCreateNewResult>;
export type WireSourceControlCloneProtocol = JsonEmitted<typeof SourceControlCloneProtocol>;
export type WireSourceControlRepositoryInfo = JsonEmitted<typeof SourceControlRepositoryInfo>;
export type WireSourceControlRepositoryLookupInput = JsonEncoded<
  typeof SourceControlRepositoryLookupInput
>;
export type WireSourceControlLookupRepositoryInput = WireSourceControlRepositoryLookupInput;
export type WireSourceControlLookupRepositoryResult = WireSourceControlRepositoryInfo;
export type WireProjectCloneStage = JsonEmitted<typeof ProjectCloneStage>;
export type WireProjectClonePhase = JsonEmitted<typeof ProjectClonePhase>;
export type WireProjectCloneSnapshot = JsonEmitted<typeof ProjectCloneSnapshot>;
export type WireProjectCloneSubscribeInput = JsonEncoded<typeof ProjectCloneSubscribeInput>;
export type WireProjectCloneListEvent = JsonEmitted<typeof ProjectCloneListEvent>;
export type WireProjectCloneStartInput = JsonEncoded<typeof ProjectCloneStartInput>;
export type WireProjectCloneStartResult = JsonEmitted<typeof ProjectCloneStartResult>;
export type WireProjectCloneActionInput = JsonEncoded<typeof ProjectCloneActionInput>;
export type WireProjectCloneActionResult = JsonEmitted<typeof ProjectCloneActionResult>;
export type WireProjectCloneCancelInput = WireProjectCloneActionInput;
export type WireProjectCloneCancelResult = WireProjectCloneActionResult;
export type WireProviderSetupInput = JsonEncoded<typeof ProviderSetupInput>;
export type WireProviderAuthLogoutInput = WireProviderSetupInput;
export type WireProviderAuthSubscribeInput = WireProviderSetupInput;
export type WireProviderAuthMethodType = WireProviderAuthMethod["type"];
export type WireProviderAuthMethod = JsonEmitted<typeof ProviderAuthMethod>;
export type WireProviderAuthCredentialField = ElementOf<
  FieldOf<WireProviderAuthInteraction, "fields">
>;
export type WireProviderAuthInteraction = JsonEmitted<typeof ProviderAuthInteraction>;
export type WireProviderAuthTerminalSize = FieldOf<WireProviderAuthResponse, "size">;
export type WireProviderAuthResponse = JsonEmitted<typeof ProviderAuthResponse>;
export type WireProviderAuthCallbackMode = NonNullable<WireProviderAuthStartInput["callbackMode"]>;
export type WireProviderAuthStartInput = JsonEncoded<typeof ProviderAuthStartInput>;
export type WireProviderAuthRespondInput = JsonEncoded<typeof ProviderAuthRespondInput>;
export type WireProviderAuthCancelInput = JsonEncoded<typeof ProviderAuthCancelInput>;
export type WireProviderAuthPhase = WireProviderAuthState["phase"];
export type WireProviderCredentialOwner = NonNullable<WireProviderAuthState["credentialOwner"]>;
export type WireProviderAuthState = JsonEmitted<typeof ProviderAuthState>;
export type WireFilesystemBrowseInput = JsonEncoded<typeof FilesystemBrowseInput>;
export type WireFilesystemBrowseEntry = JsonEmitted<typeof FilesystemBrowseEntry>;
export type WireFilesystemBrowseResult = JsonEmitted<typeof FilesystemBrowseResult>;
export type WireVcsRef = JsonEmitted<typeof VcsRef>;
export type WireVcsListRefsInput = JsonEncoded<typeof VcsListRefsInput>;
export type WireVcsListRefsResult = JsonEmitted<typeof VcsListRefsResult>;
export type WireVcsRemoveWorktreeInput = JsonEncoded<typeof VcsRemoveWorktreeInput>;
export type WireEditorId = JsonEmitted<typeof EditorId>;
export type WireLaunchEditorInput = JsonEncoded<typeof LaunchEditorInput>;
export type WireOpenExternalUrlInput = JsonEncoded<typeof OpenExternalUrlInput>;
export type WireOrchestrationV2Actor = JsonEmitted<typeof OrchestrationV2Actor>;
export type WireOrchestrationV2CreationSource = JsonEmitted<typeof OrchestrationV2CreationSource>;
export type WireOrchestrationV2ThreadHistoryOrigin = JsonEmitted<
  typeof OrchestrationV2ThreadHistoryOrigin
>;
export type WireAuthMcpClientAccess = JsonEmitted<typeof AuthMcpClientAccess>;
export type WireOrchestrationV2LinkOrigin = JsonEmitted<typeof OrchestrationV2LinkOrigin>;
export type WireOrchestrationV2DelegatedFrom = JsonEmitted<typeof OrchestrationV2DelegatedFrom>;
export type WireOrchestrationV2LinkedSender = JsonEmitted<typeof OrchestrationV2LinkedSender>;
export type WireOrchestrationV2WorkflowOrigin = JsonEmitted<typeof OrchestrationV2WorkflowOrigin>;
export type WireOrchestrationV2NativeRefStrength = JsonEmitted<
  typeof OrchestrationV2NativeRefStrength
>;
export type WireOrchestrationV2ProviderRef = JsonEmitted<typeof OrchestrationV2ProviderRef>;
export type WireOrchestrationV2AppThreadLineage = JsonEmitted<
  typeof OrchestrationV2AppThreadLineage
>;
export type WireOrchestrationV2ForkedFrom = NonNullable<
  WireOrchestrationV2ThreadShell["forkedFrom"]
>;
export type WireOrchestrationV2ThreadForkSourcePoint = JsonEmitted<
  typeof OrchestrationV2ThreadForkSourcePoint
>;
export type WireOrchestrationV2LimitRecovery = JsonEmitted<typeof OrchestrationV2LimitRecovery>;
export type WireOrchestrationV2LimitRecoveryUpdate = JsonEmitted<
  typeof OrchestrationV2LimitRecoveryUpdate
>;
export type WireOrchestrationV2ThreadOpens = JsonEmitted<typeof OrchestrationV2ThreadOpens>;
export type WireThreadTitleRegeneration = JsonEmitted<typeof ThreadTitleRegeneration>;
export type WireThreadTitleRegenerationStatus = JsonEmitted<typeof ThreadTitleRegenerationStatus>;
export type WireLastThreadTitleRegeneration = JsonEmitted<typeof LastThreadTitleRegeneration>;
export type WireThreadGuestMessageStatus = JsonEmitted<typeof ThreadGuestMessageStatus>;
export type WireThreadGuestMessage = JsonEmitted<typeof ThreadGuestMessage>;
export type WireThreadGuestShare = JsonEmitted<typeof ThreadGuestShare>;
export type WireOrchestrationV2RunStatus = JsonEmitted<typeof OrchestrationV2RunStatus>;
export type WireOrchestrationV2ShellThreadStatus = JsonEmitted<
  typeof OrchestrationV2ShellThreadStatus
>;
export type WireOrchestrationV2RuntimeRequestKind = WireOrchestrationV2RuntimeRequest["kind"];
export type WireOrchestrationV2ProviderFailureClass = JsonEmitted<
  typeof OrchestrationV2ProviderFailureClass
>;
export type WireOrchestrationV2PendingRuntimeRequestSummary = JsonEmitted<
  typeof OrchestrationV2PendingRuntimeRequestSummary
>;
export type WireOrchestrationV2LatestVisibleMessageSummary = NonNullable<
  WireOrchestrationV2ThreadShell["latestVisibleMessage"]
>;
export type WireOrchestrationV2PendingBackgroundTask = JsonEmitted<
  typeof OrchestrationV2PendingBackgroundTask
>;
export type WireOrchestrationV2ProviderGoalStatus = JsonEmitted<
  typeof OrchestrationV2ProviderGoalStatus
>;
export type WireOrchestrationV2ProviderGoal = JsonEmitted<typeof OrchestrationV2ProviderGoal>;
export type WireWorktreeCleanupOutcome = JsonEmitted<typeof WorktreeCleanupOutcome>;
export type WireWorktreeCleanupState = JsonEmitted<typeof WorktreeCleanupState>;
export type WireCheckpointOperation = JsonEmitted<typeof CheckpointOperation>;
export type WireOrchestrationV2ThreadShell = JsonEmitted<typeof OrchestrationV2ThreadShell>;
export type WireOrchestrationV2OlderSettledCount = JsonEmitted<
  typeof OrchestrationV2OlderSettledCount
>;
export type WireOrchestrationV2OlderSettledThreads = JsonEmitted<
  typeof OrchestrationV2OlderSettledThreads
>;
export type WireOrchestrationV2ShellSnapshot = JsonEmitted<typeof OrchestrationV2ShellSnapshot>;
export type WireOrchestrationV2ShellHttpSnapshot = JsonEmitted<
  typeof OrchestrationV2ShellHttpSnapshot
>;
export type WireOrchestrationV2ShellResumable = JsonEmitted<typeof OrchestrationV2ShellResumable>;
export type WireOrchestrationV2ShellHttpResponse =
  | WireOrchestrationV2ShellHttpSnapshot
  | WireOrchestrationV2ShellResumable;
export type WireOrchestrationV2ShellStreamItem = JsonEmitted<typeof OrchestrationV2ShellStreamItem>;
export type WireOrchestrationV2AppThread = JsonEmitted<typeof OrchestrationV2AppThread>;
export type WireOrchestrationV2ThreadVisit = JsonEmitted<typeof OrchestrationV2ThreadVisit>;
export type WireOrchestrationV2DelegatedCompletionTaskDeliveryState = JsonEmitted<
  typeof OrchestrationV2DelegatedCompletionTaskDeliveryState
>;
export type WireOrchestrationV2DelegatedCompletionTaskDelivery = JsonEmitted<
  typeof OrchestrationV2DelegatedCompletionTaskDelivery
>;
export type WireOrchestrationV2DelegatedCompletionDelivery = JsonEmitted<
  typeof OrchestrationV2DelegatedCompletionDelivery
>;
export type WireOrchestrationV2DelegatedCompletionCohort = JsonEmitted<
  typeof OrchestrationV2DelegatedCompletionCohort
>;
export type WireOrchestrationV2RestartCancelledBackgroundWork = JsonEmitted<
  typeof OrchestrationV2RestartCancelledBackgroundWork
>;
export type WireOrchestrationV2RunBackgroundWorkCancelled = JsonEmitted<
  typeof OrchestrationV2RunBackgroundWorkCancelled
>;
export type WireChildWorkspaceArtifact = JsonEmitted<typeof ChildWorkspaceArtifact>;
export type WireOrchestrationV2ThreadLaunchWorkspaceStrategy = JsonEmitted<
  typeof OrchestrationV2ThreadLaunchWorkspaceStrategy
>;
export type WireOrchestrationV2RunOutput = JsonEmitted<typeof OrchestrationV2RunOutput>;
export type WireOrchestrationV2RunOutputSubmitted = JsonEmitted<
  typeof OrchestrationV2RunOutputSubmitted
>;
export type WireOrchestrationV2Run = JsonEmitted<typeof OrchestrationV2Run>;
export type WireOrchestrationV2RunAttempt = JsonEmitted<typeof OrchestrationV2RunAttempt>;
export type WireOrchestrationV2ExecutionNodeKind = WireOrchestrationV2ExecutionNode["kind"];
export type WireOrchestrationV2ExecutionNodeStatus = WireOrchestrationV2ExecutionNode["status"];
export type WireOrchestrationV2ExecutionNode = JsonEmitted<typeof OrchestrationV2ExecutionNode>;
export type WireOrchestrationV2WorkflowPhase = JsonEmitted<typeof OrchestrationV2WorkflowPhase>;
export type WireOrchestrationV2WorkflowAgent = JsonEmitted<typeof OrchestrationV2WorkflowAgent>;
export type WireOrchestrationV2WorkflowRunHandles = JsonEmitted<
  typeof OrchestrationV2WorkflowRunHandles
>;
export type WireOrchestrationV2SubagentWorkflow = JsonEmitted<
  typeof OrchestrationV2SubagentWorkflow
>;
export type WireOrchestrationV2RemoteTaskChild = JsonEmitted<typeof OrchestrationV2RemoteTaskChild>;
export type WireOrchestrationV2SubagentOrigin = WireOrchestrationV2Subagent["origin"];
export type WireDelegatedTaskPause = JsonEmitted<typeof DelegatedTaskPause>;
export type WireOrchestrationV2SubagentStatus = WireOrchestrationV2Subagent["status"];
export type WireOrchestrationV2Subagent = JsonEmitted<typeof OrchestrationV2Subagent>;
export type WireOrchestrationV2CheckpointScope = JsonEmitted<typeof OrchestrationV2CheckpointScope>;
export type WireOrchestrationV2ProviderCapabilities = JsonEmitted<
  typeof OrchestrationV2ProviderCapabilities
>;
export type WireOrchestrationV2ProviderSession = JsonEmitted<typeof OrchestrationV2ProviderSession>;
export type WireOrchestrationV2ProviderSessionDetached = JsonEmitted<
  typeof OrchestrationV2ProviderSessionDetached
>;
export type WireThreadTokenUsageSnapshot = JsonEmitted<typeof ThreadTokenUsageSnapshot>;
export type WireTurnTokenUsage = JsonEmitted<typeof TurnTokenUsage>;
export type WireOrchestrationV2ProviderTurnTokenUsage = JsonEmitted<
  typeof OrchestrationV2ProviderTurnTokenUsage
>;
export type WireOrchestrationV2ProviderThreadNativeMetadata = JsonEmitted<
  typeof OrchestrationV2ProviderThreadNativeMetadata
>;
export type WireOrchestrationV2ProviderThread = JsonEmitted<typeof OrchestrationV2ProviderThread>;
export type WireOrchestrationV2ProviderTurn = JsonEmitted<typeof OrchestrationV2ProviderTurn>;
export type WireOrchestrationV2RuntimeRequestResponseCapability =
  WireOrchestrationV2RuntimeRequest["responseCapability"];
export type WireOrchestrationV2RuntimeRequest = JsonEncoded<typeof OrchestrationV2RuntimeRequest>;
export type WireOrchestrationV2NotificationOutcome = WireOrchestrationV2Notification["outcome"];
export type WirePullRequestWakeSection = NonNullable<WireMonitorPullRequestStamp["section"]>;
export type WireMonitorPullRequestStamp = FieldOf<
  WireOrchestrationV2NotificationSource,
  "pullRequest"
>;
export type WireOrchestrationV2NotificationSource = JsonEmitted<
  typeof OrchestrationV2NotificationSource
>;
export type WireOrchestrationV2Notification = JsonEmitted<typeof OrchestrationV2Notification>;
export type WireOrchestrationV2IdleCompaction = JsonEmitted<typeof OrchestrationV2IdleCompaction>;
export type WireOrchestrationV2ConversationMessage = JsonEmitted<
  typeof OrchestrationV2ConversationMessage
>;
export type WireOrchestrationV2PlanStep = JsonEmitted<typeof OrchestrationV2PlanStep>;
export type WireOrchestrationV2PlanArtifact = JsonEmitted<typeof OrchestrationV2PlanArtifact>;
export type WireOrchestrationV2HistoricalMessage = JsonEmitted<
  typeof OrchestrationV2HistoricalMessage
>;
export type WireOrchestrationV2ContextHandoffStrategy =
  WireOrchestrationV2ContextHandoff["strategy"];
export type WireOrchestrationV2ContextHandoff = JsonEmitted<typeof OrchestrationV2ContextHandoff>;
export type WireOrchestrationV2ContextTransferType = JsonEmitted<
  typeof OrchestrationV2ContextTransferType
>;
export type WireOrchestrationV2ContextSourcePoint = JsonEmitted<
  typeof OrchestrationV2ContextSourcePoint
>;
export type WireOrchestrationV2ContextTransferResolution = JsonEmitted<
  typeof OrchestrationV2ContextTransferResolution
>;
export type WireOrchestrationV2ContextTransfer = JsonEmitted<typeof OrchestrationV2ContextTransfer>;
export type WireOrchestrationV2TurnItemStatus = JsonEmitted<typeof OrchestrationV2TurnItemStatus>;
export type WireOrchestrationV2TurnItemDeferredWork = NonNullable<
  WireOrchestrationV2TurnItemBase["deferredWork"]
>;
export type WireToolActivitySurface = JsonEmitted<typeof ToolActivitySurface>;
export type WireToolActivityNativeAppReference = JsonEmitted<typeof ToolActivityNativeAppReference>;
export type WireToolActivityIcon = JsonEmitted<typeof ToolActivityIcon>;
export type WireToolActivitySource = JsonEmitted<typeof ToolActivitySource>;
/** Fields every turn item carries. */
export type WireOrchestrationV2TurnItemBase = Omit<
  Pick<TurnItemOf<"reasoning">, keyof WireOrchestrationV2TurnItem>,
  "type"
>;
export type WireOrchestrationV2UserInputQuestionOption = ElementOf<
  WireOrchestrationV2UserInputQuestion["options"]
>;
export type WireOrchestrationV2UserInputQuestion = JsonEmitted<
  typeof OrchestrationV2UserInputQuestion
>;
export type WireOrchestrationV2FileChangeDetail = JsonEmitted<
  typeof OrchestrationV2FileChangeDetail
>;
export type WireOrchestrationV2FileSearchResult = JsonEmitted<
  typeof OrchestrationV2FileSearchResult
>;
export type WireOrchestrationV2WebSearchResult = JsonEmitted<typeof OrchestrationV2WebSearchResult>;
export type WireOrchestrationV2ProviderFailure = JsonEmitted<typeof OrchestrationV2ProviderFailure>;
export type WireOrchestrationV2ProviderRetry = JsonEmitted<typeof OrchestrationV2ProviderRetry>;
export type WireOrchestrationV2UserMessageInputIntent = JsonEmitted<
  typeof OrchestrationV2UserMessageInputIntent
>;
export type WireOrchestrationV2SystemNoticeLevel = NonNullable<
  WireOrchestrationV2SystemNoticeTurnItem["level"]
>;
export type WireOrchestrationV2ModelSwitch = JsonEmitted<typeof OrchestrationV2ModelSwitch>;
export type WireOrchestrationV2SecretRequestStatus = JsonEmitted<
  typeof OrchestrationV2SecretRequestStatus
>;
export type WireOrchestrationV2SecretRequestField = JsonEmitted<
  typeof OrchestrationV2SecretRequestField
>;
export type WireOrchestrationV2LinkRequestStatus = JsonEmitted<
  typeof OrchestrationV2LinkRequestStatus
>;
export type WireAgentFeedbackKind = JsonEmitted<typeof AgentFeedbackKind>;
export type WireAgentFeedbackRequestStatus = JsonEmitted<typeof AgentFeedbackRequestStatus>;
export type WireAgentFeedbackTrace = JsonEmitted<typeof AgentFeedbackTrace>;
export type WireAgentFeedbackPreview = JsonEmitted<typeof AgentFeedbackPreview>;
export type WireOrchestrationV2NotificationTurnItem = TurnItemOf<"notification">;
export type WireOrchestrationV2UserMessageTurnItem = TurnItemOf<"user_message">;
export type WireOrchestrationV2AssistantMessageTurnItem = TurnItemOf<"assistant_message">;
export type WireOrchestrationV2ReasoningTurnItem = TurnItemOf<"reasoning">;
export type WireOrchestrationV2ProposedPlanTurnItem = TurnItemOf<"proposed_plan">;
export type WireOrchestrationV2TodoListTurnItem = TurnItemOf<"todo_list">;
export type WireOrchestrationV2UserInputRequestTurnItem = TurnItemOf<"user_input_request">;
export type WireOrchestrationV2FileChangeTurnItem = TurnItemOf<"file_change">;
export type WireOrchestrationV2CommandExecutionTurnItem = TurnItemOf<"command_execution">;
export type WireOrchestrationV2FileSearchTurnItem = TurnItemOf<"file_search">;
export type WireOrchestrationV2WebSearchTurnItem = TurnItemOf<"web_search">;
export type WireOrchestrationV2ApprovalRequestTurnItem = TurnItemOf<"approval_request">;
export type WireOrchestrationV2RunInterruptRequestTurnItem = TurnItemOf<"run_interrupt_request">;
export type WireOrchestrationV2RunInterruptResultTurnItem = TurnItemOf<"run_interrupt_result">;
export type WireOrchestrationV2SystemNoticeTurnItem = TurnItemOf<"system_notice">;
export type WireOrchestrationV2ErrorTurnItem = TurnItemOf<"error">;
export type WireOrchestrationV2CompactionTurnItem = TurnItemOf<"compaction">;
export type WireOrchestrationV2HandoffTurnItem = TurnItemOf<"handoff">;
export type WireOrchestrationV2ForkTurnItem = TurnItemOf<"fork">;
export type WireOrchestrationV2ThreadCreatedTurnItem = TurnItemOf<"thread_created">;
export type WireOrchestrationV2SecretRequestTurnItem = TurnItemOf<"secret_request">;
export type WireOrchestrationV2LinkRequestTurnItem = TurnItemOf<"link_request">;
export type WireOrchestrationV2FeedbackRequestTurnItem = TurnItemOf<"feedback_request">;
export type WireDelegatedStructuredResult = JsonEmitted<typeof DelegatedStructuredResult>;
export type WireDelegatedVerdict = JsonEmitted<typeof DelegatedVerdict>;
export type WireOrchestrationV2SubagentTurnItem = TurnItemOf<"subagent">;
export type WireOrchestrationV2DynamicToolTurnItem = TurnItemOf<"dynamic_tool">;
export type WireOrchestrationV2TurnItem = JsonEmitted<typeof OrchestrationV2TurnItem>;
export type WireOrchestrationV2ProjectedTurnItem = JsonEmitted<
  typeof OrchestrationV2ProjectedTurnItem
>;
export type WireRunLedgerRollup = JsonEmitted<typeof RunLedgerRollup>;
export type WireOrchestrationV2WaveSynthesis = JsonEmitted<typeof OrchestrationV2WaveSynthesis>;
export type WireOrchestrationV2ThreadProjection = JsonEmitted<
  typeof OrchestrationV2ThreadProjection
>;
export type WireOrchestrationV2ThreadTranscript = JsonEmitted<
  typeof OrchestrationV2ThreadTranscript
>;
export type WireOrchestrationV2ThreadDetailSnapshot = JsonEmitted<
  typeof OrchestrationV2ThreadDetailSnapshot
>;
export type WireOrchestrationV2ThreadBoundedSnapshot = JsonEmitted<
  typeof OrchestrationV2ThreadBoundedSnapshot
>;
/**
 * Raw wire shape of a bounded snapshot when `acceptCompactIds` is enabled (`ids` table present
 * and record `id`/`*Id`/`*Ids` fields hold numeric indices until expanded).
 */
export type WireOrchestrationV2CompactedThreadBoundedSnapshot =
  Compacted<WireOrchestrationV2ThreadBoundedSnapshot>;
/** Fields every domain event carries. */
export type WireOrchestrationV2DomainEventBase = Omit<
  WireOrchestrationV2DomainEvent,
  "type" | "payload"
>;
export type WireOrchestrationV2ThreadStateEventType = WithType<
  WireOrchestrationV2DomainEvent,
  "thread.deleted"
>["type"];
export type WireOrchestrationV2DomainEvent = JsonEmitted<typeof OrchestrationV2DomainEvent>;
export type WireOrchestrationV2ThreadSnapshotStreamItem = Extract<
  JsonEmitted<typeof OrchestrationV2ThreadStreamItem>,
  { readonly kind: "snapshot" }
>;
/**
 * Raw wire shape of a thread snapshot when `acceptCompactIds` is enabled (`ids` table present
 * and record `id`/`*Id`/`*Ids` fields hold numeric indices until expanded).
 */
export type WireOrchestrationV2CompactedThreadSnapshotStreamItem =
  Compacted<WireOrchestrationV2ThreadSnapshotStreamItem>;
export type WireOrchestrationV2ThreadEventStreamItem = Extract<
  JsonEmitted<typeof OrchestrationV2ThreadStreamItem>,
  { readonly kind: "event" }
>;
/** Stream item the server sends for an event this cockpit version may not know. */
export type WireOrchestrationV2UnknownThreadStreamItem = {
  readonly kind: "unknown-event";
  readonly sequence: number;
  readonly eventType: string;
};
/** Forward-compatible raw turn item from a newer server before client filtering. */
export type WireOrchestrationV2UnknownTurnItem = WireOrchestrationV2TurnItemBase & {
  readonly type: string;
  readonly [key: string]: unknown;
};
/** Forward-compatible raw projected turn item wrapper containing an unknown future item. */
export type WireOrchestrationV2RawProjectedTurnItem = Omit<
  WireOrchestrationV2ProjectedTurnItem,
  "item"
> & {
  readonly item: WireOrchestrationV2TurnItem | WireOrchestrationV2UnknownTurnItem;
};
/** Forward-compatible raw thread snapshot that may contain unknown future turn items. */
export type WireOrchestrationV2RawThreadSnapshotStreamItem = Omit<
  WireOrchestrationV2ThreadSnapshotStreamItem,
  "projection"
> & {
  readonly projection: Omit<
    WireOrchestrationV2ThreadProjection,
    "turnItems" | "visibleTurnItems"
  > & {
    readonly turnItems: ReadonlyArray<
      WireOrchestrationV2TurnItem | WireOrchestrationV2UnknownTurnItem
    >;
    readonly visibleTurnItems?: ReadonlyArray<WireOrchestrationV2RawProjectedTurnItem>;
  };
};
/** Forward-compatible raw wire event emitted by a newer server before client filtering. */
export type WireOrchestrationV2RawUnknownEventStreamItem = {
  readonly kind: "event";
  readonly sequence: number;
  readonly event: {
    readonly type: string;
    readonly payload?: unknown;
    readonly [key: string]: unknown;
  };
};
export type WireOrchestrationV2ThreadStreamItem =
  | JsonEmitted<typeof OrchestrationV2ThreadStreamItem>
  | WireOrchestrationV2UnknownThreadStreamItem;
/**
 * Unnormalized wire union for `orchestration.subscribeThread` frames before client-side
 * ID-table expansion and forward-compatibility filtering of unknown future events/turn items.
 */
export type WireOrchestrationV2RawThreadStreamItem =
  | WireOrchestrationV2ThreadStreamItem
  | WireOrchestrationV2CompactedThreadSnapshotStreamItem
  | WireOrchestrationV2RawThreadSnapshotStreamItem
  | WireOrchestrationV2RawUnknownEventStreamItem;
export type WireOrchestrationV2ThreadHistoryPage = JsonEmitted<
  typeof OrchestrationV2ThreadHistoryPage
>;
/** Raw wire shape of a history page when `compactIds=1` is requested (`ids` table present). */
export type WireOrchestrationV2CompactedThreadHistoryPage = Omit<
  WireOrchestrationV2ThreadHistoryPage,
  "items" | "subagents" | "idTable"
> & {
  readonly items: ReadonlyArray<{ readonly [key: string]: unknown }>;
  readonly subagents?: ReadonlyArray<{ readonly [key: string]: unknown }>;
  readonly ids: WireRecordIdTable;
};
export type WireThreadCreateCommand = CommandOf<"thread.create">;
export type WireMessageDispatchMode = WirePublicMessageDispatchCommand["dispatchMode"];
export type WirePublicMessageDispatchCommand = CommandOf<"message.dispatch">;
export type WireRunInterruptCommand = CommandOf<"run.interrupt">;
export type WireRuntimeRequestRespondCommand = CommandOf<"runtime-request.respond">;
export type WireThreadUserInputDismissCommand = CommandOf<"thread.user-input.dismiss">;
export type WireThreadMetadataUpdateCommand = CommandOf<"thread.metadata.update">;
export type WireThreadPinCommand = CommandOf<"thread.pin">;
export type WireThreadUnpinCommand = CommandOf<"thread.unpin">;
export type WireThreadPinReorderCommand = CommandOf<"thread.pin.reorder">;
export type WireThreadActiveReorderCommand = CommandOf<"thread.active.reorder">;
export type WireThreadSettleCommand = CommandOf<"thread.settle">;
export type WireThreadUnsettleCommand = CommandOf<"thread.unsettle">;
export type WireThreadSnoozeCommand = CommandOf<"thread.snooze">;
export type WireThreadUnsnoozeCommand = CommandOf<"thread.unsnooze">;
export type WireThreadAutoSettleSetCommand = CommandOf<"thread.auto-settle.set">;
export type WireThreadDeleteCommand = CommandOf<"thread.delete">;
export type WireThreadForkCommand = CommandOf<"thread.fork">;
export type WireThreadModelSelectionSetCommand = CommandOf<"thread.model-selection.set">;
export type WireProviderSwitchCommand = CommandOf<"provider.switch">;
export type WireThreadRuntimeModeSetCommand = CommandOf<"thread.runtime-mode.set">;
export type WireThreadInteractionModeSetCommand = CommandOf<"thread.interaction-mode.set">;
export type WireThreadVisitCommand = CommandOf<"thread.visit">;
export type WireDelegatedTaskResumeCommand = CommandOf<"thread.delegatedTask.resume">;
export type WireSubagentStopCommand = CommandOf<"subagent.stop">;
export type WireQueuedRunStartCommand = CommandOf<"queued-run.start">;
export type WireQueuedRunReorderCommand = CommandOf<"queued-run.reorder">;
export type WireQueuedRunCancelCommand = CommandOf<"queued-run.cancel">;
export type WireQueuedRunEditCommand = CommandOf<"queued-run.edit">;
export type WireQueuedMessagePromoteToSteerCommand = CommandOf<"queued-message.promote-to-steer">;
export type WireQueueResumeCommand = CommandOf<"queue.resume">;
export type WirePreparedRunRetryCommand = CommandOf<"prepared-run.retry">;
export type WirePublicOrchestrationV2Command = CanonicalInput<
  JsonEmitted<typeof PublicOrchestrationV2Command>
>;
export type WirePublicOrchestrationV2CommandType = WirePublicOrchestrationV2Command["type"];
export type WireServerProviderState = JsonEmitted<typeof ServerProviderState>;
export type WireServerProviderAuthStatus = JsonEmitted<typeof ServerProviderAuthStatus>;
export type WireServerProviderAvailability = JsonEmitted<typeof ServerProviderAvailability>;
export type WireAcpRegistryUrlAuthAction = JsonEmitted<typeof AcpRegistryUrlAuthAction>;
export type WireServerProviderAuth = JsonEmitted<typeof ServerProviderAuth>;
export type WireServerProviderModel = JsonEmitted<typeof ServerProviderModel>;
export type WireServerProviderSubProvider = JsonEmitted<typeof ServerProviderSubProvider>;
export type WireServerProviderUpdateRequiredModel = JsonEmitted<
  typeof ServerProviderUpdateRequiredModel
>;
export type WireServerProviderSlashCommand = JsonEncoded<typeof ServerProviderSlashCommand>;
export type WireServerProviderSkill = JsonEmitted<typeof ServerProviderSkill>;
export type WireServerProviderWorkspaceSnapshot = JsonEmitted<
  typeof ServerProviderWorkspaceSnapshot
>;
export type WireServerProviderUsageWindow = JsonEmitted<typeof ServerProviderUsageWindow>;
export type WireServerProviderResetCreditOption = JsonEmitted<
  typeof ServerProviderResetCreditOption
>;
export type WireServerProviderResetCredits = JsonEmitted<typeof ServerProviderResetCredits>;
export type WireServerProviderUsageLimits = JsonEmitted<typeof ServerProviderUsageLimits>;
export type WireUsageLimitSourceAccount = JsonEmitted<typeof UsageLimitSourceAccount>;
export type WireHttpQuotaAccount = JsonEmitted<typeof HttpQuotaAccount>;
export type WireUsageLimitSourceSnapshot = JsonEmitted<typeof UsageLimitSourceSnapshot>;
export type WireServerProviderCompatibilityStatus = JsonEmitted<
  typeof ServerProviderCompatibilityStatus
>;
export type WireServerProviderCompatibilityAdvisory = JsonEmitted<
  typeof ServerProviderCompatibilityAdvisory
>;
export type WireServerProviderVersionAdvisory = JsonEmitted<typeof ServerProviderVersionAdvisory>;
export type WireServerProviderUpdateState = JsonEmitted<typeof ServerProviderUpdateState>;
export type WireProviderStatus = ElementOf<WireServerConfig["providers"]>;
export type WireProviderStatusDelta = ElementOf<
  WithType<WireServerConfigStreamEvent, "providerStatusDeltas">["payload"]["providers"]
>;
export type WireServerRefreshProvidersInput = EncodedWsRpcMap["server.refreshProviders"]["payload"];
export type WireServerProviderUpdatedPayload = JsonEmitted<typeof ServerProviderUpdatedPayload>;
export type WireSubscribeServerConfigInput = EncodedWsRpcMap["subscribeServerConfig"]["payload"];
export type WireServerConfigIssue = JsonEmitted<typeof ServerConfigIssue>;
export type WireKeybindingShortcut = JsonEmitted<typeof KeybindingShortcut>;
export type WireKeybindingWhenNode = JsonEmitted<typeof KeybindingWhenNode>;
/** Other server versions may bind commands this cockpit does not know. */
export type WireResolvedKeybindingRule = Omit<
  JsonEmitted<typeof ResolvedKeybindingRule>,
  "command"
> & {
  readonly command: string;
};
export type WireEnvironmentMachineKind = JsonEmitted<typeof EnvironmentMachineKind>;
export type WireExecutionEnvironmentPlatform = JsonEmitted<typeof ExecutionEnvironmentPlatform>;
export type WireServerInstallation = JsonEmitted<typeof ServerInstallation>;
export type WireExecutionEnvironmentCapabilities = JsonEmitted<
  typeof ExecutionEnvironmentCapabilities
>;
export type WireExecutionEnvironmentDescriptor = JsonEmitted<typeof ExecutionEnvironmentDescriptor>;
export type WireServerAuthDescriptor = JsonEmitted<typeof ServerAuthDescriptor>;
export type WireServerObservability = JsonEmitted<typeof ServerObservability>;
export type WireServerEventLoopStall = JsonEmitted<typeof ServerEventLoopStall>;
export type WireEnvironmentTheme = JsonEmitted<typeof EnvironmentTheme>;
export type WireManagedPolicySummary = JsonEmitted<typeof ManagedPolicySummary>;
export type WireSecretReference = JsonEmitted<typeof SecretReference>;
export type WireSettingsSecretValue = JsonEmitted<typeof SettingsSecretValue>;
export type WireProviderInstanceEnvironmentVariable = PartialKeys<
  ProviderInstanceEnvironmentElement,
  "value" | "sensitive"
>;
export type WireProviderInstanceConfig = JsonEmitted<typeof ProviderInstanceConfig>;
export type WireProviderInstanceMutation = JsonEmitted<typeof ProviderInstanceMutation>;
export type WireModelFavorite = JsonEmitted<typeof ModelFavorite>;
export type WireProviderModelPreferences = JsonEmitted<typeof ProviderModelPreferences>;
export type WireSnoozePresetDay = JsonEmitted<typeof SnoozePresetDay>;
export type WireSnoozePresetSetting = JsonEmitted<typeof SnoozePresetSetting>;
export type WireWorktreeKeepWhen = JsonEmitted<typeof WorktreeKeepWhen>;
export type WireWorktreeCleanupRules = JsonEmitted<typeof WorktreeCleanupRules>;
export type WireWorktreeCleanup = JsonEmitted<typeof WorktreeCleanup>;
export type WireStorageCleanupSettings = JsonEmitted<typeof StorageCleanupSettings>;
export type WireSourceControlWritingStyleSettings = JsonEmitted<
  typeof SourceControlWritingStyleSettings
>;
export type WireBackgroundActivityOverrides = JsonEmitted<typeof BackgroundActivityOverrides>;
export type WireBackgroundActivitySettings = NonNullable<
  JsonEmitted<typeof BackgroundActivitySettings>
>;
/** Other server versions may store overrides this cockpit does not know. */
export type WireProjectSettingsOverrides = JsonEmitted<typeof ProjectSettingsOverrides> & {
  readonly [key: string]: unknown;
};
export type WireUsageModelPriceOverride = JsonEmitted<typeof UsageModelPriceOverride>;
export type WireUsageModelFilter = JsonEmitted<typeof UsageModelFilter>;
export type WireTextGeneratorConfig = JsonEmitted<typeof TextGeneratorConfig>;
export type WireSecretProviderConfig = JsonEmitted<typeof SecretProviderConfig>;
export type WireTeamRosterSeat = JsonEmitted<typeof TeamRosterSeat>;
export type WireTeamRoster = JsonEmitted<typeof TeamRoster>;
/** Keys older servers may not send yet. */
export type WireServerSettings = PartialKeys<
  JsonEmitted<typeof ServerSettings>,
  | "teamRosters"
  | "quotaFailoverChain"
  | "defaultInteractionMode"
  | "waylandPresence"
  | "themePreference"
>;
// Patches write canonical values: forward-compatible fields take their decoded type, and nested
// settings keep the keys their decoded type requires. Project override entries round-trip keys
// from other server versions.
type ClientServerSettingsPatchJson = JsonEmitted<typeof ClientServerSettingsPatch>;
type ProjectSettingsOverridesPatchEntry = NonNullable<
  RecordValue<FieldOf<ClientServerSettingsPatchJson, "projectSettingsOverrides">>
> & { readonly [key: string]: unknown };
export type WireClientServerSettingsPatch = CanonicalInput<{
  readonly [K in keyof ClientServerSettingsPatchJson]: K extends "projectSettingsOverrides"
    ? { readonly [key: string]: ProjectSettingsOverridesPatchEntry | null }
    : K extends "textGenerationModelSelection"
      ? WireModelSelectionPatch
      : ClientServerSettingsPatchJson[K];
}>;
export type WireServerUpdateSettingsInput = {
  readonly patch: WireClientServerSettingsPatch;
  readonly providerInstanceMutation?: WireProviderInstanceMutation;
};
export type WireServerBuildInfo = JsonEmitted<typeof ServerBuildInfo>;
export type WireServerDrainState = JsonEmitted<typeof ServerDrainState>;
export type WireServerTheme = NonNullable<WireServerConfig["theme"]>;
export type WireServerConfig = JsonEmitted<typeof ServerConfig>;
export type WireServerConfigStreamEvent = JsonEmitted<typeof ServerConfigStreamEvent>;
export type WireSecretRequestAnswer = WireSecretRequestAnswerInput["answer"];
export type WireSecretRequestAnswerInput = JsonEncoded<typeof SecretRequestAnswerInput>;
export type WireNativeAppIconReference = JsonEmitted<typeof NativeAppIconReference>;
export type WireAssetCreateMarkdownMediaUrlsInput = JsonEncoded<
  typeof AssetCreateMarkdownMediaUrlsInput
>;
export type WireAssetCreateMarkdownMediaUrlsResult = JsonEmitted<
  typeof AssetCreateMarkdownMediaUrlsResult
>;
export type WireAssetResource = JsonEmitted<typeof AssetResource>;
export type WireAssetCreateUrlInput = JsonEncoded<typeof AssetCreateUrlInput>;
export type WireAssetImageDimensions = JsonEmitted<typeof AssetImageDimensions>;
export type WireAssetCreateUrlResult = JsonEmitted<typeof AssetCreateUrlResult>;
export type WireSupportedImageMimeType = Exclude<
  WireAttachmentCreateUploadUrlInput,
  { readonly type: "file" }
>["mimeType"];
export type WireAttachmentCreateUploadUrlInput = JsonEncoded<typeof AttachmentCreateUploadUrlInput>;
export type WireAttachmentCreateUploadUrlResult = JsonEmitted<
  typeof AttachmentCreateUploadUrlResult
>;
export type WireAttachmentDeleteInput = JsonEncoded<typeof AttachmentDeleteInput>;
export type WireCommandOutputFrame = JsonEmitted<typeof OrchestrationV2CommandOutputFrame>;
export type WireOrchestrationV2SubscribeCommandOutputInput = JsonEncoded<
  typeof OrchestrationV2SubscribeCommandOutputInput
>;
export type WireWorktreeSetupStageId = JsonEmitted<typeof WorktreeSetupStageId>;
export type WireWorktreeSetupStageStatus = JsonEmitted<typeof WorktreeSetupStageStatus>;
export type WireWorktreeSetupStage = JsonEmitted<typeof WorktreeSetupStage>;
export type WireWorktreeSetupPhase = JsonEmitted<typeof WorktreeSetupPhase>;
export type WireWorktreeSetupScript = NonNullable<WireWorktreeSetupSnapshot["setupScript"]>;
export type WireWorktreeSetupSnapshot = JsonEmitted<typeof WorktreeSetupSnapshot>;
export type WireWorktreeSetupEvent =
  EncodedWsRpcMap["orchestration.subscribeWorktreeSetup"]["response"];
export type WireWorktreeSetupSubscribeInput = JsonEncoded<typeof WorktreeSetupSubscribeInput>;
export type WireWorktreeSetupCancelInput = JsonEncoded<typeof WorktreeSetupCancelInput>;
export type WireWorktreeSetupCancelResult = JsonEmitted<typeof WorktreeSetupCancelResult>;
export type WireOrchestrationV2GetThreadFamilyInput = JsonEncoded<
  typeof OrchestrationV2GetThreadFamilyInput
>;
export type WireOrchestrationV2ThreadFamily = JsonEmitted<typeof OrchestrationV2ThreadFamily>;
export type WireOrchestrationV2OlderSettledCursor = JsonEmitted<
  typeof OrchestrationV2OlderSettledCursor
>;
export type WireOrchestrationV2GetOlderSettledThreadsInput = JsonEncoded<
  typeof OrchestrationV2GetOlderSettledThreadsInput
>;
export type WireOrchestrationV2OlderSettledThreadsPage = JsonEmitted<
  typeof OrchestrationV2OlderSettledThreadsPage
>;
export type WireOrchestrationV2ForceStopThreadInput = JsonEncoded<
  typeof OrchestrationV2ForceStopThreadInput
>;
export type WireOrchestrationV2ForceStopThreadResult = JsonEmitted<
  typeof OrchestrationV2ForceStopThreadResult
>;
export type WireOrchestrationV2GetNativeChildWorkInput = JsonEncoded<
  typeof OrchestrationV2GetNativeChildWorkInput
>;
export type WireOrchestrationV2NativeChildStep = JsonEmitted<typeof OrchestrationV2NativeChildStep>;
export type WireOrchestrationV2NativeChildWork = JsonEmitted<typeof OrchestrationV2NativeChildWork>;
export type WireOrchestrationV2GetNativeChildWorkResult = JsonEmitted<
  typeof OrchestrationV2GetNativeChildWorkResult
>;
export type WireOrchestrationV2GetTurnItemInput = JsonEncoded<
  typeof OrchestrationV2GetTurnItemInput
>;
export type WireOrchestrationV2GetTurnItemResult = JsonEmitted<
  typeof OrchestrationV2GetTurnItemResult
>;
export type WireOrchestrationV2ThreadLaunchInput = CanonicalInput<
  JsonEmitted<typeof OrchestrationV2ThreadLaunchInput>
>;
export type WireOrchestrationV2ThreadLaunchResult = JsonEmitted<
  typeof OrchestrationV2ThreadLaunchResult
>;
export type WireOrchestrationV2SearchThreadsInput = JsonEncoded<
  typeof OrchestrationV2SearchThreadsInput
>;
export type WireOrchestrationThreadSearchMatch = JsonEmitted<typeof OrchestrationThreadSearchMatch>;
export type WireOrchestrationV2SearchThreadsResult = JsonEmitted<
  typeof OrchestrationV2SearchThreadsResult
>;
export type WireOrchestrationV2DispatchCommandResult = JsonEmitted<
  typeof OrchestrationV2DispatchCommandResult
>;
export type WireOrchestrationV2SubscribeShellInput = JsonEncoded<
  typeof OrchestrationV2SubscribeShellInput
>;
export type WireOrchestrationV2SubscribeThreadInput = JsonEncoded<
  typeof OrchestrationV2SubscribeThreadInput
>;
export type WireSubagentActivityOrigin = JsonEmitted<typeof SubagentActivityOrigin>;
export type WireSubagentActivityPhase = JsonEmitted<typeof SubagentActivityPhase>;
export type WireSubagentWorkingSetOp = JsonEmitted<typeof SubagentWorkingSetOp>;
export type WireSubagentWorkingSetEntry = JsonEmitted<typeof SubagentWorkingSetEntry>;
export type WireSubagentPlanProgress = JsonEmitted<typeof SubagentPlanProgress>;
export type WireSubagentTokenUsage = JsonEmitted<typeof SubagentTokenUsage>;
export type WireSubagentPendingActionKind = JsonEmitted<typeof SubagentPendingActionKind>;
export type WireSubagentPendingActionAudience = JsonEmitted<typeof SubagentPendingActionAudience>;
export type WireSubagentPendingAction = JsonEmitted<typeof SubagentPendingAction>;
export type WireSubagentTelemetryEntry = JsonEmitted<typeof SubagentTelemetryEntry>;
export type WireOrchestrationV2SubscribeSubagentTelemetryInput = JsonEncoded<
  typeof OrchestrationV2SubscribeSubagentTelemetryInput
>;
export type WireOrchestrationV2SubagentTelemetryFrame = JsonEmitted<
  typeof OrchestrationV2SubagentTelemetryFrame
>;
export type WireOrchestrationV2SubagentSummary = JsonEmitted<typeof OrchestrationV2SubagentSummary>;
export type WireOrchestrationV2GetThreadSubagentsInput = JsonEncoded<
  typeof OrchestrationV2GetThreadSubagentsInput
>;
export type WireOrchestrationV2GetThreadSubagentsResult = JsonEmitted<
  typeof OrchestrationV2GetThreadSubagentsResult
>;
export type WireClaudeVilleFocusInput = JsonEncoded<typeof ClaudeVilleFocusInput>;
export type WireClaudeVilleFocusStatus = JsonEmitted<typeof ClaudeVilleFocusStatus>;
export type WireClaudeVilleFocusResult = JsonEmitted<typeof ClaudeVilleFocusResult>;
export type WireCockpitFocusRequest = JsonEncoded<typeof CockpitFocusRequest>;
export type WireCockpitUiCommand = Extract<
  JsonEmitted<typeof CockpitUiCommand>,
  { readonly type: "focus" }
>;
export type WireCockpitUiInsertDraftCommand = JsonEncoded<typeof CockpitUiInsertDraftCommand>;
export type WireCockpitUiCommandEvent = EncodedWsRpcMap["cockpit.subscribeUiCommands"]["response"];
export type WireCockpitSubscribeUiCommandsInput = JsonEncoded<
  typeof CockpitSubscribeUiCommandsInput
>;
export type WireLocalAuthSessionState = JsonEmitted<typeof LocalAuthSessionState>;
export type WireLocalAuthCreateSessionRequest = JsonEncoded<typeof LocalAuthCreateSessionRequest>;
export type WireLocalAuthCreateSessionResult = JsonEmitted<typeof LocalAuthCreateSessionResult>;
export type WireLocalAuthLaunchNonceResult = JsonEmitted<typeof LocalAuthLaunchNonceResult>;
export type WireLocalAuthDeleteSessionResult = JsonEmitted<typeof LocalAuthDeleteSessionResult>;
export type WireEnvironmentOrchestrationShellQuery = JsonEncoded<
  typeof EnvironmentOrchestrationShellSnapshotQuery
>;
export type WireEnvironmentOrchestrationThreadBoundedQuery = JsonEncoded<
  typeof EnvironmentOrchestrationThreadBoundedSnapshotQuery
>;
export type WireOrchestrationHistoryView = NonNullable<
  WireEnvironmentOrchestrationThreadHistoryQuery["view"]
>;
export type WireEnvironmentOrchestrationThreadHistoryQuery = JsonEncoded<
  typeof EnvironmentOrchestrationThreadHistoryQuery
>;
export type WireEnvironmentRequestInvalidReason = JsonEmitted<
  typeof EnvironmentRequestInvalidReason
>;
export type WireEnvironmentAuthInvalidReason = JsonEmitted<typeof EnvironmentAuthInvalidReason>;
export type WireEnvironmentInternalErrorReason = JsonEmitted<typeof EnvironmentInternalErrorReason>;
/** Other server versions may require scopes this cockpit does not know. */
export type WireEnvironmentHttpError = WithField<
  JsonEmitted<typeof EnvironmentHttpCommonError>,
  "requiredScope",
  string
>;
export type WireEmptyObject = {};
/** All mounted unary WS RPC endpoints. */
export type WireWsUnaryRpcMap = {
  readonly [
    Tag in keyof CockpitWsRpcMap as CockpitWsRpcMap[Tag]["stream"] extends false ? Tag : never
  ]: CockpitWsRpcMap[Tag];
};
/** All mounted streaming WS RPC endpoints. */
export type WireWsStreamRpcMap = {
  readonly [
    Tag in keyof CockpitWsRpcMap as CockpitWsRpcMap[Tag]["stream"] extends true ? Tag : never
  ]: CockpitWsRpcMap[Tag];
};
/** Complete WS surface map for `@hobotnica/cockpit`. */
export type WireWsRpcMap = WireWsUnaryRpcMap & WireWsStreamRpcMap;
export type WireWsUnaryRpcTag = keyof WireWsUnaryRpcMap;
export type WireWsStreamRpcTag = keyof WireWsStreamRpcMap;
export type WireWsRpcTag = keyof WireWsRpcMap;

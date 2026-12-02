/**
 * Zero-dependency, type-only JSON wire contracts for `apps/cockpit`.
 * Mirrors `apps/server` JSON-encoded RPC/HTTP codecs with ISO timestamps and zero imports.
 */

/** ISO-8601 UTC timestamp string as encoded on the JSON wire. */
export type WireIsoDateTime = string;

export type WireJsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<WireJsonValue>
  | { readonly [key: string]: WireJsonValue };

export type WireJsonObject = { readonly [key: string]: WireJsonValue };

/** Interned string/number ID table emitted when `acceptCompactIds` / `compactIds=1` is enabled. */
export type WireRecordIdTable = ReadonlyArray<string | number>;

export type RpcRequestId = string | number;
export type RpcHeaderTuple = readonly [string, string];

export interface RpcRequestFrame<TPayload = unknown, TTag extends string = string> {
  readonly _tag: "Request";
  readonly id: RpcRequestId;
  readonly tag: TTag;
  readonly payload: TPayload;
  readonly headers: ReadonlyArray<RpcHeaderTuple>;
  readonly isNotification?: true;
  readonly discard?: true;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly sampled?: boolean;
}

export interface RpcAckFrame {
  readonly _tag: "Ack";
  readonly requestId: RpcRequestId;
}

export interface RpcInterruptFrame {
  readonly _tag: "Interrupt";
  readonly requestId: RpcRequestId;
}

export interface RpcPingFrame {
  readonly _tag: "Ping";
}

export interface RpcEofFrame {
  readonly _tag: "Eof";
}

export type RpcClientFrame<TPayload = unknown, TTag extends string = string> =
  | RpcRequestFrame<TPayload, TTag>
  | RpcAckFrame
  | RpcInterruptFrame
  | RpcPingFrame
  | RpcEofFrame;

export interface RpcChunkFrame<TValue = unknown> {
  readonly _tag: "Chunk";
  readonly requestId: RpcRequestId;
  readonly values: ReadonlyArray<TValue>;
}

export interface RpcCauseFail<TError = unknown> {
  readonly _tag: "Fail";
  readonly error: TError;
}

export interface RpcCauseDie {
  readonly _tag: "Die";
  readonly defect: unknown;
}

export interface RpcCauseInterrupt {
  readonly _tag: "Interrupt";
  readonly fiberId?: number | null;
}

export type RpcCauseReason<TError = unknown> =
  | RpcCauseFail<TError>
  | RpcCauseDie
  | RpcCauseInterrupt;

export interface RpcExitSuccess<TValue = unknown> {
  readonly _tag: "Success";
  readonly value?: TValue;
}

export interface RpcExitFailure<TError = unknown> {
  readonly _tag: "Failure";
  readonly cause: ReadonlyArray<RpcCauseReason<TError>>;
}

export type RpcExit<TValue = unknown, TError = unknown> =
  | RpcExitSuccess<TValue>
  | RpcExitFailure<TError>;

export interface RpcExitFrame<TValue = unknown, TError = unknown> {
  readonly _tag: "Exit";
  readonly requestId: RpcRequestId;
  readonly exit: RpcExit<TValue, TError>;
}

export interface RpcPongFrame {
  readonly _tag: "Pong";
}

export interface RpcDefectFrame {
  readonly _tag: "Defect";
  readonly defect: unknown;
}

export type RpcServerFrame<TValue = unknown, TError = unknown> =
  | RpcChunkFrame<TValue>
  | RpcExitFrame<TValue, TError>
  | RpcPongFrame
  | RpcDefectFrame;

/** JSON RPC wire messages arrive as either one envelope or an array batch. */
export type RpcWireServerMessage<TValue = unknown, TError = unknown> =
  | RpcServerFrame<TValue, TError>
  | ReadonlyArray<RpcServerFrame<TValue, TError>>;

export interface WireRpcTaggedError {
  readonly _tag: string;
  readonly message?: string;
  readonly [key: string]: unknown;
}

export type WireProviderOptionSelectionValue = string | boolean;

export interface WireProviderOptionSelection {
  readonly id: string;
  readonly value: WireProviderOptionSelectionValue;
}

export interface WireModelSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<WireProviderOptionSelection>;
}

export interface WireModelSelectionPatch {
  readonly instanceId?: string;
  readonly model?: string;
  readonly options?: ReadonlyArray<WireProviderOptionSelection>;
}

export interface WireProviderOptionChoice {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

export interface WireSelectProviderOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly type: "select";
  readonly options: ReadonlyArray<WireProviderOptionChoice>;
  readonly currentValue?: string;
  readonly promptInjectedValues?: ReadonlyArray<string>;
  readonly role?: "reasoning" | "mode";
}

export interface WireBooleanProviderOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly type: "boolean";
  readonly currentValue?: boolean;
  readonly role?: "mode";
}

export type WireProviderOptionDescriptor =
  | WireSelectProviderOptionDescriptor
  | WireBooleanProviderOptionDescriptor;

export interface WireModelCapabilities {
  readonly optionDescriptors?: ReadonlyArray<WireProviderOptionDescriptor>;
}

export type WireCustomModelSetting =
  | string
  | {
      readonly slug: string;
      readonly name?: string;
      readonly capabilities?: WireModelCapabilities;
    };

export type WireRuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";
export type WireProviderInteractionMode = "default" | "plan";
export type WireProviderRequestKind =
  | "command"
  | "file-read"
  | "file-change"
  | "mcp-elicitation"
  | "permission";
export type WireProviderApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "acceptAlways"
  | "decline"
  | "cancel";
export type WireProviderApprovalFullAccessOverride = "ask_rule" | "provider_check";

export interface WireProviderApprovalOption {
  readonly decision: WireProviderApprovalDecision;
  readonly label: string;
  readonly warning?: string;
}

export interface WireProviderApprovalPushHooks {
  readonly branch: string;
  readonly files: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<{ readonly name: string; readonly command: string }>;
}

export type WireProviderUserInputAnswers = Readonly<Record<string, unknown>>;

export interface WireSnapShotAccessibilityBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WireSnapShotAccessibilityState {
  readonly active?: boolean;
  readonly busy?: boolean;
  readonly checked?: "on" | "off" | "mixed";
  readonly editable?: boolean;
  readonly enabled?: boolean;
  readonly expanded?: boolean;
  readonly focused?: boolean;
  readonly selected?: boolean;
  readonly visible?: boolean;
}

export interface WireSnapShotAccessibilityNode {
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly description?: string;
  readonly bounds: WireSnapShotAccessibilityBounds | null;
  readonly state?: WireSnapShotAccessibilityState;
  readonly actions?: Array<string>;
  readonly children: Array<WireSnapShotAccessibilityNode>;
}

export type WireSnapShotAccessibility =
  | {
      readonly format: "flat-text";
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly format: "element-tree";
      readonly coordinateSpace: "captured-image";
      readonly imageSize: { readonly width: number; readonly height: number };
      readonly truncated: boolean;
      readonly root: WireSnapShotAccessibilityNode;
    };

export interface WireSnapShotSource {
  readonly kind: "snap-shot";
  readonly capturedAt: WireIsoDateTime;
  readonly appName: string;
  readonly windowTitle: string;
  readonly accessibleText?: string;
  readonly accessibility?: WireSnapShotAccessibility;
  readonly appIdentifier?: string;
  readonly appIconDataUrl?: string;
}

export interface WirePastedTextAttachmentSource {
  readonly _tag: "pasted-text";
}

export interface WireChatImageAttachment {
  readonly type: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly source?: WireSnapShotSource;
}

export interface WireChatFileAttachment {
  readonly type: "file";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly source?: WirePastedTextAttachmentSource;
}

export interface WireChatUnknownAttachment {
  readonly type: string;
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export type WireSendableChatAttachment = WireChatImageAttachment | WireChatFileAttachment;

export type WireChatAttachment = WireSendableChatAttachment | WireChatUnknownAttachment;

export type WireUserInputAttachments = Readonly<
  Record<string, ReadonlyArray<WireChatImageAttachment | WireChatFileAttachment>>
>;

export interface WireUserInputAttachmentAnswerPayload {
  readonly requestId: string;
  readonly questionTextById?: Readonly<Record<string, string>>;
  readonly answers: WireProviderUserInputAnswers;
  readonly attachmentsByQuestionId: WireUserInputAttachments;
}

export interface WireAssistantCitation {
  readonly version: 1;
  readonly environmentId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly comment?: string;
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly suffix: string;
}

export interface WirePullRequestContextMetadata {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly state: WirePullRequestState;
  readonly isDraft: boolean;
}

export interface WireElementContextSource {
  readonly functionName: string | null;
  readonly fileName: string | null;
  readonly lineNumber: number | null;
  readonly columnNumber: number | null;
}

export interface WireElementContextDetails {
  readonly pageUrl: string;
  readonly pageTitle: string | null;
  readonly tagName: string;
  readonly selector: string | null;
  readonly htmlPreview: string;
  readonly componentName: string | null;
  readonly source: WireElementContextSource | null;
  readonly styles: string;
}

interface WireComposerContextRecordBase {
  readonly version: 1;
  readonly contextId: string;
  readonly label: string;
}

export type WireComposerContextRecord =
  | (WireComposerContextRecordBase & {
      readonly kind: "image";
      readonly attachmentId: string;
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly source?: WireSnapShotSource;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "file";
      readonly attachmentId: string;
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "terminal";
      readonly terminalId: string;
      readonly terminalLabel: string;
      readonly lineStart: number;
      readonly lineEnd: number;
      readonly text: string;
    })
  | (WireComposerContextRecordBase & WireElementContextDetails & { readonly kind: "element" })
  | (WireComposerContextRecordBase & {
      readonly kind: "preview-annotation";
      readonly annotationId: string;
      readonly pageUrl: string;
      readonly pageTitle: string | null;
      readonly comment: string;
      readonly targetSummary: string;
      readonly styleChanges: ReadonlyArray<string>;
      readonly elements?: ReadonlyArray<WireElementContextDetails>;
      readonly elementIds?: ReadonlyArray<string>;
      readonly regionCount?: number;
      readonly strokeCount?: number;
      readonly styleChangeDetails?: ReadonlyArray<{
        readonly targetId: string;
        readonly selector: string | null;
        readonly property: string;
        readonly previousValue: string;
        readonly value: string;
      }>;
      readonly screenshotContextId?: string;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "review-comment";
      readonly sectionId: string;
      readonly sectionTitle: string;
      readonly filePath: string;
      readonly startIndex: number;
      readonly endIndex: number;
      readonly rangeLabel: string;
      readonly text: string;
      readonly diff: string;
      readonly fenceLanguage?: string;
      readonly pullRequest?: WirePullRequestContextMetadata;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "mention";
      readonly path: string;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "skill";
      readonly name: string;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "thread";
      readonly environmentId: string;
      readonly threadId: string;
      readonly title: string;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "environment";
      readonly environmentId: string;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: "response";
      readonly citation: WireAssistantCitation;
      readonly itemId: string;
      readonly subagents?: ReadonlyArray<{
        readonly threadId: string;
        readonly title: string;
        readonly environmentId?: string;
      }>;
    })
  | (WireComposerContextRecordBase & {
      readonly kind: string;
      readonly payload: unknown;
    });

export interface WireGuestMessageAttribution {
  readonly guestMessageId: string;
  readonly name: string;
  readonly text: string;
  readonly shareId?: string;
}

export interface WireOrchestrationMessageContext {
  readonly version: 1;
  readonly guest?: WireGuestMessageAttribution;
  readonly records: ReadonlyArray<WireComposerContextRecord>;
}

export type WirePullRequestState = "open" | "closed" | "merged";
export type WirePullRequestReviewDecision = "approved" | "changes-requested" | "review-required";
export type WirePullRequestChecksState = "passing" | "failing" | "pending";
export type WirePullRequestMergeability = "mergeable" | "conflicting" | "unknown";
export type WirePullRequestMergeMethod = "merge" | "squash" | "rebase" | "fast-forward";
export type WirePullRequestUpdateMethod = "merge" | "rebase";
export type WirePullRequestAction =
  | "merge"
  | "ready"
  | "draft"
  | "close"
  | "reopen"
  | "delete-branch"
  | "update-branch"
  | "enable-auto-merge"
  | "disable-auto-merge"
  | "revert"
  | "approve-workflows";
export type WirePullRequestCheckStatus =
  | "pending"
  | "action-required"
  | "success"
  | "failure"
  | "skipped"
  | "neutral"
  | "cancelled";

export interface WirePullRequestRef {
  readonly projectId: string;
  readonly host?: string;
  readonly expectedAccountId?: string;
  readonly allowStale?: boolean;
  readonly repository: string;
  readonly number: number;
}

export interface WirePullRequestStackHead {
  readonly number: number;
  readonly headSha: string;
}

export interface WirePullRequestActionInput extends WirePullRequestRef {
  readonly threadId?: string;
  readonly stackNumber?: number;
  readonly expectedStackHeads?: ReadonlyArray<WirePullRequestStackHead>;
  readonly expectedHeadSha?: string;
  readonly action: WirePullRequestAction;
  readonly mergeMethod?: WirePullRequestMergeMethod;
  readonly updateMethod?: WirePullRequestUpdateMethod;
  readonly replyWithSummary?: true;
}

export interface WirePullRequestActor {
  readonly isBot?: boolean;
  readonly login: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
}

export interface WirePullRequestCheck {
  readonly checkRunId?: string;
  readonly name: string;
  readonly status: WirePullRequestCheckStatus;
  readonly description: string | null;
  readonly url: string | null;
  readonly required?: boolean;
  readonly placeholder?: boolean;
}

export interface WirePullRequestStackMembership {
  readonly number: number;
  readonly position: number;
  readonly size: number;
  readonly base: string;
}

export interface WirePullRequestSummary {
  readonly provider: string;
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: WirePullRequestState;
  readonly isDraft?: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly baseSha?: string;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly updatedAt: WireIsoDateTime;
  readonly observedAt?: number;
  readonly author?: WirePullRequestActor | null;
  readonly additions?: number;
  readonly deletions?: number;
  readonly changedFiles?: number;
  readonly reviewDecision?: WirePullRequestReviewDecision | null;
  readonly checksState?: WirePullRequestChecksState | null;
  readonly mergeability?: WirePullRequestMergeability;
  readonly rebaseRequired?: boolean;
  readonly stack?: WirePullRequestStackMembership | null;
  readonly headSha?: string;
  readonly autoMergeEnabled?: boolean;
  readonly autoMergeMethod?: WirePullRequestMergeMethod;
}

export interface WirePullRequestChecks {
  readonly observedAt?: number;
  readonly state: WirePullRequestState;
  readonly checks: ReadonlyArray<WirePullRequestCheck>;
  readonly workflowApprovalsRequired?: number;
}

export interface WireThreadLinkedPullRequest {
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export type WireThreadPullRequestLinkSource =
  | "manual"
  | "created"
  | "agent"
  | "stack"
  | "stack-dismissed";

export interface WireThreadPullRequestSnapshot {
  readonly state: WirePullRequestState;
  readonly title: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly isDraft: boolean;
  readonly updatedAt: WireIsoDateTime | null;
  readonly syncedAt: WireIsoDateTime;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly author?: WirePullRequestActor | null;
  readonly additions?: number;
  readonly deletions?: number;
  readonly changedFiles?: number;
  readonly reviewDecision?: WirePullRequestReviewDecision | null;
  readonly checksState?: WirePullRequestChecksState | null;
  readonly mergeability?: WirePullRequestMergeability;
  readonly rebaseRequired?: boolean;
}

export interface WireThreadPullRequestStackLayer {
  readonly number: number;
  readonly headBranch: string;
  readonly state: WirePullRequestState;
}

export interface WireThreadPullRequestStack {
  readonly kind: "native";
  readonly id: string;
  readonly number: number;
  readonly url: string;
  readonly base: string;
  readonly layers: ReadonlyArray<WireThreadPullRequestStackLayer>;
}

export interface WireThreadPullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}

export type WirePullRequestWatchUntil = "checks" | "merged";

export interface WireThreadPullRequestWatch {
  readonly generation?: string;
  readonly startedAt: WireIsoDateTime;
  readonly headSha: string | null;
  readonly failedChecks: ReadonlyArray<string>;
  readonly passed: boolean;
  readonly passedChecks: ReadonlyArray<string>;
  readonly owedChecks?: ReadonlyArray<string>;
  readonly awaitingApproval?: ReadonlyArray<string>;
  readonly approvalAnnounced?: boolean;
  readonly remarksThrough: WireIsoDateTime;
  readonly remarkIds: ReadonlyArray<string>;
  readonly conflicting: boolean;
  readonly rebaseRequired?: boolean;
  readonly mergeQueueRemovalId?: string | null;
  readonly wakes: number;
  readonly awaitingBaseline?: "all" | "checks";
  readonly checksAwaitedSince?: WireIsoDateTime | null;
  readonly checksPending?: boolean;
  readonly until?: "merged";
}

export interface WireThreadPullRequestLink extends WireThreadPullRequestKey {
  readonly url: string;
  readonly repositoryWebUrl?: string;
  readonly source: WireThreadPullRequestLinkSource;
  readonly linkedAt: WireIsoDateTime;
  readonly snapshot: WireThreadPullRequestSnapshot | null;
  readonly stack: WireThreadPullRequestStack | null;
  readonly watch?: WireThreadPullRequestWatch;
  readonly endedWatch?: WireThreadPullRequestWatch;
}

export type WireThreadIssueLinkSource = "manual" | "agent";

export interface WireThreadIssueKey {
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}

export interface WireThreadIssueLink extends WireThreadIssueKey {
  readonly projectId: string;
  readonly url: string;
  readonly source: WireThreadIssueLinkSource;
  readonly linkedAt: WireIsoDateTime;
  readonly displayKey: string;
  readonly title: string;
}

export type WireThreadEnvMode = "local" | "worktree";
export type WireWorktreeSubmodules = "recursive" | "top-level" | "none";

export interface WireRepositoryIdentityLocator {
  readonly source: "git-remote";
  readonly remoteName: string;
  readonly remoteUrl: string;
}

export interface WireRepositoryOrigin {
  readonly canonicalKey: string;
  readonly remoteUrl?: string;
  readonly displayName?: string;
}

export interface WireRepositoryIdentity {
  readonly canonicalKey: string;
  readonly locator: WireRepositoryIdentityLocator;
  readonly webUrl?: string;
  readonly rootPath?: string;
  readonly displayName?: string;
  readonly provider?: string;
  readonly owner?: string;
  readonly name?: string;
  readonly origin?: WireRepositoryOrigin;
}

export type WireProjectScriptIcon = "play" | "test" | "lint" | "configure" | "build" | "debug";

export interface WireProjectScript {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  /** @deprecated Retained for historical scripts. */
  readonly icon?: WireProjectScriptIcon;
  readonly runOnWorktreeCreate: boolean;
  readonly runOnSettle?: boolean;
  readonly stopOnSettle?: boolean;
  readonly async?: boolean;
}

type WireProjectScriptInput = Omit<WireProjectScript, "icon">;

export interface WireProjectTrackedFolder {
  readonly folderId?: string;
  readonly path: string;
  readonly name: string;
  readonly discovered?: boolean;
}

export interface WireProjectAddedFolder {
  readonly path: string;
  readonly name: string;
}

export type WireProjectIconColor =
  | "gray"
  | "red"
  | "orange"
  | "amber"
  | "yellow"
  | "lime"
  | "green"
  | "emerald"
  | "teal"
  | "cyan"
  | "sky"
  | "blue"
  | "indigo"
  | "violet"
  | "purple"
  | "fuchsia"
  | "pink"
  | "rose";

export type WireProjectIcon =
  | { readonly kind: "lucide"; readonly name: string; readonly color: WireProjectIconColor }
  | { readonly kind: "emoji"; readonly emoji: string }
  | { readonly kind: "monogram"; readonly text: string; readonly color: WireProjectIconColor };

export interface WireVerifyGateDefinition {
  readonly name: string;
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly isolatedCheckout?: boolean;
  readonly maxConsecutiveFailures?: number;
  readonly requireBefore?: ReadonlyArray<"pr_create" | "pr_merge">;
  readonly autoRunOn?: ReadonlyArray<"pre_pr">;
}

export interface WireApprovedVerifyGate extends WireVerifyGateDefinition {
  readonly definitionHash: string;
  readonly approvedAt: WireIsoDateTime;
}

export interface WireProposedVerifyGate extends WireVerifyGateDefinition {
  readonly definitionHash: string;
  readonly approvalStatus: "unapproved" | "matches" | "differs";
}

export interface WireVerifyGateResult {
  readonly gate: string;
  readonly definitionHash: string;
  readonly passed: boolean;
  readonly verifiedGreen: boolean;
  readonly verificationReason?:
    | "command_failed"
    | "command_unavailable"
    | "timed_out"
    | "aborted"
    | "workspace_snapshot_unavailable"
    | "submodule_snapshot_unavailable"
    | "workspace_mutated_during_gate"
    | "isolated_export_unavailable"
    | "isolated_export_mutated_during_gate";
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly treeOid: string | null;
  readonly submoduleOids: Readonly<
    Record<
      string,
      {
        readonly commitOid: string;
        readonly treeOid: string;
      }
    >
  >;
  readonly commitOid: string | null;
  readonly headSha: string | null;
  readonly submodulePins?: Readonly<
    Record<
      string,
      {
        readonly pinCommitOid: string;
        readonly commonDirHash: string;
      }
    >
  >;
  readonly scopeId: string | null;
  readonly runId: string | null;
  readonly trigger?: "agent" | "operator" | "pre_pr";
  readonly tailOutput: string;
  readonly headOutput?: string;
  readonly mutatedFiles?: ReadonlyArray<string>;
  readonly mutationDetail?:
    | "working_tree_changed"
    | "dirty_submodules"
    | "commit_only"
    | "isolated_export_mutated_during_gate";
  readonly consecutiveFailures: number;
  readonly maxConsecutiveFailures: number;
}

export interface WireVerifyGateRequiredError {
  readonly _tag: "VerifyGateRequiredError";
  readonly action: "pr_create" | "pr_merge";
  readonly gates: ReadonlyArray<{
    readonly gate: string;
    readonly status: "green" | "stale" | "failed" | "unrun";
    readonly reason: string;
  }>;
}

export interface WireVerifyGateStatusResult {
  readonly freshness: "checked";
  readonly proposedGates: ReadonlyArray<WireProposedVerifyGate>;
  readonly snapshotUnavailable: boolean;
  readonly headSha: string | null;
  readonly matchesCommit: boolean;
  readonly gates: ReadonlyArray<{
    readonly gate: string;
    readonly status: "green" | "stale" | "failed" | "unrun";
    readonly command: string;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly isolatedCheckout: boolean;
    readonly lastExitCode: number | null;
    readonly lastDurationMs: number | null;
    readonly lastVerificationReason?: NonNullable<WireVerifyGateResult["verificationReason"]>;
    readonly receipt: { readonly threadId: string; readonly itemId: string } | null;
    readonly requireBefore: ReadonlyArray<"pr_create" | "pr_merge">;
    readonly autoRunOn: ReadonlyArray<"pre_pr">;
    readonly consecutiveFailures: number;
    readonly maxConsecutiveFailures: number;
    readonly canRun: boolean;
    readonly refusalReason?: string;
    readonly running: boolean;
  }>;
}

export interface WireTurnDiffInput {
  readonly threadId: string;
  readonly runId: string;
  readonly repositoryId?: string;
  readonly filePath?: string;
}

export interface WireTurnDiffResult {
  readonly repositories: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly state: "changed" | "unchanged" | "unavailable";
  }>;
  readonly files: ReadonlyArray<string>;
  readonly patch: string;
  readonly truncated: boolean;
}

export interface WireVerifyGateDiffInput {
  readonly threadId: string;
  readonly treeOid: string;
  readonly baseCommitOid?: string;
  readonly resultId?: string;
}

export interface WireVerifyGateDiffResult {
  readonly diff: string;
  readonly truncated: boolean;
  readonly treeOid: string;
  readonly headSha: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly restoreResultId?: string;
}

export interface WireOrchestrationProjectShell {
  readonly id: string;
  readonly title: string;
  readonly hasCustomTitle?: boolean;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: WireRepositoryIdentity | null;
  readonly defaultModelSelection: WireModelSelection | null;
  readonly defaultThreadEnvMode?: WireThreadEnvMode | null;
  readonly autoPull?: boolean;
  readonly faviconPath?: string | null;
  readonly projectIcon?: WireProjectIcon | null;
  readonly fileDefaultInteractionMode?: WireProviderInteractionMode | null;
  readonly proposedVerifyGates?: ReadonlyArray<WireProposedVerifyGate>;
  readonly repoTeamRosters?: ReadonlyArray<WireTeamRoster>;
  readonly scripts: ReadonlyArray<WireProjectScript>;
  readonly trackedFolders?: ReadonlyArray<WireProjectTrackedFolder>;
  readonly pinnedAt?: WireIsoDateTime | null;
  readonly archivedAt?: WireIsoDateTime | null;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
}

export interface WireProject {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: WireRepositoryIdentity | null;
  readonly faviconPath?: string | null;
  readonly projectIcon?: WireProjectIcon | null;
  readonly defaultModelSelection: WireModelSelection | null;
  readonly defaultThreadEnvMode?: WireThreadEnvMode | null;
  readonly autoPull?: boolean;
  readonly scripts: ReadonlyArray<WireProjectScript>;
  readonly trackedFolders?: ReadonlyArray<WireProjectTrackedFolder>;
  readonly pinnedAt?: WireIsoDateTime | null;
  readonly archivedAt?: WireIsoDateTime | null;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
  readonly deletedAt: WireIsoDateTime | null;
}

export interface WireProjectSnapshot {
  readonly projects: ReadonlyArray<WireProject>;
  readonly updatedAt: WireIsoDateTime;
}

export type WireProjectMutation =
  | {
      readonly type: "project.create";
      readonly commandId: string;
      readonly projectId: string;
      readonly title: string;
      readonly workspaceRoot: string;
      readonly createWorkspaceRootIfMissing?: boolean;
      readonly defaultModelSelection?: WireModelSelection | null;
      readonly scripts?: ReadonlyArray<WireProjectScriptInput>;
      readonly trackedFolders?: ReadonlyArray<WireProjectAddedFolder>;
    }
  | {
      readonly type: "project.update";
      readonly commandId: string;
      readonly projectId: string;
      readonly title?: string;
      readonly workspaceRoot?: string;
      readonly defaultModelSelection?: WireModelSelection | null;
      readonly autoPull?: boolean;
      readonly projectIcon?: WireProjectIcon | null;
      readonly faviconPath?: string | null;
      readonly defaultThreadEnvMode?: WireThreadEnvMode | null;
      readonly scripts?: ReadonlyArray<WireProjectScriptInput>;
      readonly trackedFolders?: ReadonlyArray<WireProjectAddedFolder>;
      readonly pinned?: boolean;
      readonly archived?: boolean;
      readonly trackFolders?: ReadonlyArray<WireProjectAddedFolder>;
      readonly untrackFolders?: ReadonlyArray<string>;
    }
  | {
      readonly type: "project.delete";
      readonly commandId: string;
      readonly projectId: string;
      readonly force?: boolean;
    };

export interface WireProjectEnsureScratchResult {
  readonly projectId: string;
}

export interface WireProjectCreateNewInput {
  readonly name: string;
  readonly parentPath?: string;
}

export interface WireProjectCreateNewResult {
  readonly projectId: string;
  readonly workspaceRoot: string;
  readonly commitError?: string;
}

export type WireSourceControlCloneProtocol = "auto" | "ssh" | "https";

export interface WireSourceControlRepositoryInfo {
  readonly provider: string;
  readonly nameWithOwner: string;
  readonly url: string;
  readonly sshUrl: string;
}

export interface WireSourceControlRepositoryLookupInput {
  readonly provider: string;
  readonly repository: string;
  readonly cwd?: string;
}

export type WireSourceControlLookupRepositoryInput = WireSourceControlRepositoryLookupInput;
export type WireSourceControlLookupRepositoryResult = WireSourceControlRepositoryInfo;

export type WireProjectCloneStage =
  | "connecting"
  | "counting"
  | "receiving"
  | "resolving"
  | "checkout";

export type WireProjectClonePhase = "running" | "done" | "failed" | "cancelled";

export interface WireProjectCloneSnapshot {
  readonly projectId: string;
  readonly remoteUrl: string;
  readonly destinationPath: string;
  readonly repository: WireSourceControlRepositoryInfo | null;
  readonly phase: WireProjectClonePhase;
  readonly stage: WireProjectCloneStage;
  readonly percent: number | null;
  readonly detail: string | null;
  readonly stalled?: boolean;
  readonly error: string | null;
  readonly startedAt: WireIsoDateTime;
  readonly endedAt: WireIsoDateTime | null;
  readonly sequence: number;
}

export interface WireProjectCloneSubscribeInput {}

export type WireProjectCloneListEvent = ReadonlyArray<WireProjectCloneSnapshot>;

export interface WireProjectCloneStartInput {
  readonly projectId: string;
  readonly title: string;
  readonly createdAt: WireIsoDateTime;
  readonly provider?: string;
  readonly repository?: string;
  readonly remoteUrl?: string;
  readonly destinationPath: string;
  readonly protocol?: WireSourceControlCloneProtocol;
}

export interface WireProjectCloneStartResult {
  readonly projectId: string;
  readonly cwd: string;
  readonly remoteUrl: string;
  readonly repository: WireSourceControlRepositoryInfo | null;
}

export interface WireProjectCloneActionInput {
  readonly projectId: string;
}

export interface WireProjectCloneActionResult {
  readonly applied: boolean;
}

export type WireProjectCloneCancelInput = WireProjectCloneActionInput;
export type WireProjectCloneCancelResult = WireProjectCloneActionResult;

export interface WireProviderSetupInput {
  readonly instanceId: string;
}

export type WireProviderAuthLogoutInput = WireProviderSetupInput;
export type WireProviderAuthSubscribeInput = WireProviderSetupInput;

export type WireProviderAuthMethodType = "agent" | "terminal" | "credentials";

export interface WireProviderAuthMethod {
  readonly id: string;
  readonly accountEmail?: string;
  readonly canRemove?: boolean;
  readonly name: string;
  readonly description: string | null;
  readonly type: WireProviderAuthMethodType;
}

export interface WireProviderAuthCredentialField {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
}

export type WireProviderAuthInteraction =
  | {
      readonly type: "browser";
      readonly id: string;
      readonly url: string;
      readonly requiresConsent: boolean;
      readonly acceptsCallback?: boolean;
    }
  | {
      readonly type: "deviceCode";
      readonly id: string;
      readonly url: string;
      readonly userCode: string;
    }
  | {
      readonly type: "terminal";
      readonly id: string;
      readonly output: string;
      readonly outputOffset?: number;
    }
  | {
      readonly type: "credentials";
      readonly id: string;
      readonly fields: ReadonlyArray<WireProviderAuthCredentialField>;
    };

export interface WireProviderAuthTerminalSize {
  readonly cols: number;
  readonly rows: number;
}

export type WireProviderAuthResponse =
  | {
      readonly type: "browser";
      readonly action: "accept" | "decline";
    }
  | {
      readonly type: "terminal";
      readonly data: string;
      readonly binary?: boolean;
      readonly size?: WireProviderAuthTerminalSize;
    }
  | {
      readonly type: "credentials";
      readonly values: Readonly<Record<string, string>>;
    };

export type WireProviderAuthCallbackMode = "server" | "client";

export interface WireProviderAuthStartInput {
  readonly instanceId: string;
  readonly methodId?: string;
  readonly returnUrl?: string;
  readonly callbackMode?: WireProviderAuthCallbackMode;
}

export interface WireProviderAuthRespondInput {
  readonly instanceId: string;
  readonly flowId: string;
  readonly interactionId: string;
  readonly response: WireProviderAuthResponse;
}

export interface WireProviderAuthCancelInput {
  readonly instanceId: string;
  readonly flowId: string;
}

export type WireProviderAuthPhase =
  | "idle"
  | "starting"
  | "waiting"
  | "verifying"
  | "succeeded"
  | "failed"
  | "cancelled";

export type WireProviderCredentialOwner = "provider" | "hobotnica";

export interface WireProviderAuthState {
  readonly instanceId: string;
  readonly phase: WireProviderAuthPhase;
  readonly flowId: string | null;
  readonly authorizationUrl: string | null;
  readonly expiresAt: WireIsoDateTime | null;
  readonly message: string | null;
  readonly methods?: ReadonlyArray<WireProviderAuthMethod>;
  readonly interaction?: WireProviderAuthInteraction | null;
  readonly credentialOwner?: WireProviderCredentialOwner;
}

export interface WireFilesystemBrowseInput {
  readonly partialPath: string;
  readonly cwd?: string;
  readonly showHidden?: boolean;
}

export interface WireFilesystemBrowseEntry {
  readonly name: string;
  readonly fullPath: string;
}

export interface WireFilesystemBrowseResult {
  readonly parentPath: string;
  readonly entries: ReadonlyArray<WireFilesystemBrowseEntry>;
  readonly truncated?: boolean;
}

export interface WireVcsRef {
  readonly name: string;
  readonly isRemote?: boolean;
  readonly remoteName?: string;
  readonly upstreamRef?: string;
  readonly current: boolean;
  readonly isDefault: boolean;
  readonly worktreePath: string | null;
}

export interface WireVcsListRefsInput {
  readonly cwd: string;
  readonly query?: string;
  readonly cursor?: number;
  readonly includeMatchingRemoteRefs?: boolean;
  readonly refKind?: "all" | "local" | "remote";
  readonly refresh?: boolean;
  readonly limit?: number;
}

export interface WireVcsListRefsResult {
  readonly isAtRepositoryRoot?: boolean;
  readonly refs: ReadonlyArray<WireVcsRef>;
  readonly isRepo: boolean;
  readonly hasPrimaryRemote: boolean;
  readonly nextCursor: number | null;
  readonly totalCount: number;
}

export interface WireVcsRemoveWorktreeInput {
  readonly cwd: string;
  readonly path: string;
  readonly force?: boolean;
}

export type WireEditorId =
  | "cursor"
  | "trae"
  | "kiro"
  | "vscode"
  | "vscode-insiders"
  | "vscodium"
  | "zed"
  | "antigravity"
  | "idea"
  | "aqua"
  | "clion"
  | "datagrip"
  | "dataspell"
  | "goland"
  | "phpstorm"
  | "pycharm"
  | "rider"
  | "rubymine"
  | "rustrover"
  | "webstorm"
  | "githobotnica"
  | "file-manager";

export interface WireLaunchEditorInput {
  readonly cwd: string;
  readonly editor: WireEditorId;
  readonly branch?: string;
  readonly prNumber?: number;
  readonly threadId?: string;
  readonly noFocus?: boolean;
  readonly position?: {
    readonly line?: number;
    readonly column?: number;
  };
  readonly projectRoot?: string;
  readonly reveal?: boolean;
}

export interface WireOpenExternalUrlInput {
  readonly url: string;
}

export type WireOrchestrationV2Actor = "user" | "agent" | "system";
export type WireOrchestrationV2CreationSource = "web" | "mobile" | "mcp" | "provider" | "server";
export type WireOrchestrationV2ThreadHistoryOrigin = "native" | "v1_import";
export type WireAuthMcpClientAccess =
  | "read-only"
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

export interface WireOrchestrationV2LinkOrigin {
  readonly sessionId: string;
  readonly label: string;
  readonly access?: WireAuthMcpClientAccess;
}

export interface WireOrchestrationV2DelegatedFrom {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

export interface WireOrchestrationV2LinkedSender {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

export interface WireOrchestrationV2WorkflowOrigin {
  readonly environmentId: string;
  readonly runId: string;
  readonly workflow: string;
  readonly step: string;
}

export type WireOrchestrationV2NativeRefStrength = "strong" | "weak" | "none";

export interface WireOrchestrationV2ProviderRef {
  readonly driver: string;
  readonly nativeId: string | null;
  readonly strength: WireOrchestrationV2NativeRefStrength;
  readonly fingerprint?: string;
  readonly ordinal?: number;
}

export interface WireOrchestrationV2AppThreadLineage {
  readonly parentThreadId: string | null;
  readonly relationshipToParent: "fork" | "subagent" | null;
  readonly rootThreadId: string;
  readonly sideChat?: boolean;
  readonly workflowStep?: boolean;
}

export type WireOrchestrationV2ForkedFrom =
  | { readonly type: "run"; readonly threadId: string; readonly runId: string }
  | { readonly type: "node"; readonly nodeId: string }
  | {
      readonly type: "provider_thread";
      readonly providerThreadId: string;
      readonly providerTurnId?: string;
    };

export type WireOrchestrationV2ThreadForkSourcePoint =
  | { readonly type: "latest_stable" }
  | { readonly type: "run"; readonly runId: string };

export interface WireOrchestrationV2LimitRecovery {
  readonly requestId?: string;
  readonly runId: string;
  readonly resetAt: WireIsoDateTime;
  readonly autoResume: boolean;
  readonly snooze?: boolean;
}

export interface WireOrchestrationV2LimitRecoveryUpdate {
  readonly runId: string;
  readonly resetAt: WireIsoDateTime;
  readonly autoResume?: boolean;
  readonly snooze?: boolean;
}

export interface WireOrchestrationV2ThreadOpens {
  readonly openedAt: number;
  readonly score: number;
  readonly picks: ReadonlyArray<{ readonly query: string; readonly at: number }>;
}

export interface WireThreadTitleRegeneration {
  readonly requestId: string;
  readonly startedAt: WireIsoDateTime;
}

export type WireThreadTitleRegenerationStatus = "renamed" | "unchanged" | "failed";

export interface WireLastThreadTitleRegeneration {
  readonly status: WireThreadTitleRegenerationStatus;
  readonly message?: string;
  readonly requestId: string;
  readonly completedAt: WireIsoDateTime;
}

export type WireThreadGuestMessageStatus = "pending" | "sent" | "dismissed";

export interface WireThreadGuestMessage {
  readonly id: string;
  readonly text: string;
  readonly status: WireThreadGuestMessageStatus;
  readonly submittedAt: WireIsoDateTime;
  readonly attachments?: ReadonlyArray<WireChatAttachment>;
}

export interface WireThreadGuestShare {
  readonly id: string;
  readonly host: string;
  readonly createdAt: WireIsoDateTime;
  readonly expiresAt: WireIsoDateTime;
  readonly guestName: string | null;
  readonly messages: ReadonlyArray<WireThreadGuestMessage>;
}

export type WireOrchestrationV2RunStatus =
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export type WireOrchestrationV2ShellThreadStatus = "idle" | WireOrchestrationV2RunStatus;

export type WireOrchestrationV2RuntimeRequestKind =
  | WireProviderRequestKind
  | "dynamic_tool_call"
  | "user_input"
  | "auth_refresh";

export type WireOrchestrationV2ProviderFailureClass =
  | "usage_limit"
  | "turn_limit_reached"
  | "provider_error"
  | "transport_error"
  | "permission_error"
  | "validation_error"
  | "unknown";

export interface WireOrchestrationV2PendingRuntimeRequestSummary {
  readonly id: string;
  readonly kind: WireOrchestrationV2RuntimeRequestKind;
  readonly createdAt: WireIsoDateTime;
  readonly blocking?: boolean;
  readonly userOnly?: boolean;
}

export interface WireOrchestrationV2LatestVisibleMessageSummary {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly updatedAt: WireIsoDateTime;
}

interface WirePendingBackgroundTaskBase {
  readonly command?: string;
  readonly itemId?: string;
  readonly sourceThreadId?: string;
  readonly taskId: string;
  readonly description?: string;
  readonly parentTaskId?: string;
  readonly nativeItemId?: string;
  readonly runId?: string;
  readonly awaited?: true;
}

export type WireOrchestrationV2PendingBackgroundTask =
  | (WirePendingBackgroundTaskBase & {
      readonly kind: "subagent";
      readonly providerInstanceId?: string;
      readonly childThreadId?: string;
    })
  | (WirePendingBackgroundTaskBase & { readonly kind: "command" })
  | (WirePendingBackgroundTaskBase & { readonly kind: "monitor" })
  | (WirePendingBackgroundTaskBase & { readonly kind: "background_task" });

export type WireOrchestrationV2ProviderGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usage_limited"
  | "budget_limited"
  | "complete";

export interface WireOrchestrationV2ProviderGoal {
  readonly objective: string;
  readonly status: WireOrchestrationV2ProviderGoalStatus;
  readonly tokensUsed?: number;
  readonly tokenBudget?: number | null;
  readonly timeUsedSeconds?: number;
  readonly checks?: number;
  readonly lastCheck?: string;
}

export interface WireWorktreeCleanupOutcome {
  readonly path: string;
  readonly status: "removed" | "already_removed" | "kept";
  readonly reason?: string;
}

export interface WireWorktreeCleanupState {
  readonly status: "pending" | "completed";
  readonly root: string;
  readonly deleteBranch: boolean;
  readonly checkouts: ReadonlyArray<WireWorktreeCleanupOutcome>;
  readonly branches: ReadonlyArray<WireWorktreeCleanupOutcome>;
  readonly reconciled?: boolean;
  readonly checkoutPathsToRemove?: ReadonlyArray<string>;
}

export interface WireCheckpointOperation {
  readonly requestId: string;
  readonly kind: "rollback" | "restore" | "rewind" | "fork" | "restore_green";
  readonly phase:
    | "pending"
    | "running"
    | "requested"
    | "prepared"
    | "provider_in_flight"
    | "provider_applied"
    | "restoring"
    | "completed"
    | "failed"
    | "repair_required";
  readonly targetId: string;
  readonly failureCode?: "unavailable" | "conflict" | "failed" | "fork_available";
  readonly detail?: string;
}

export interface WireOrchestrationV2ThreadShell {
  readonly worktreeCleanupState?: WireWorktreeCleanupState;
  readonly checkpointOperation?: WireCheckpointOperation | null;
  readonly createdBy: WireOrchestrationV2Actor;
  readonly creationSource: WireOrchestrationV2CreationSource;
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly modelSelection: WireModelSelection;
  readonly runtimeMode: WireRuntimeMode;
  readonly interactionMode: WireProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly linkedPullRequest?: WireThreadLinkedPullRequest | null;
  readonly pullRequests?: ReadonlyArray<WireThreadPullRequestLink>;
  readonly branchPullRequest?: WireThreadLinkedPullRequest | null;
  readonly issues?: ReadonlyArray<WireThreadIssueLink>;
  readonly lineage: WireOrchestrationV2AppThreadLineage;
  readonly forkedFrom: WireOrchestrationV2ForkedFrom | null;
  readonly contextForkSource?: { readonly threadId: string; readonly runId: string } | null;
  readonly activeProviderThreadId: string | null;
  readonly historyOrigin?: WireOrchestrationV2ThreadHistoryOrigin;
  readonly linkOrigin?: WireOrchestrationV2LinkOrigin;
  readonly delegatedFrom?: WireOrchestrationV2DelegatedFrom;
  readonly workflowRun?: WireOrchestrationV2WorkflowOrigin;
  readonly latestRunId: string | null;
  readonly latestRunRequestedAt?: WireIsoDateTime | null;
  readonly latestRunStartedAt?: WireIsoDateTime | null;
  readonly latestRunCompletedAt?: WireIsoDateTime | null;
  readonly latestRunStopRequested?: boolean;
  readonly latestRunBackgroundWake?: boolean;
  readonly activeRunId: string | null;
  readonly activityRunStartedAt?: WireIsoDateTime | null;
  readonly activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
  readonly blockedOnThreadWait?: boolean;
  readonly status: WireOrchestrationV2ShellThreadStatus;
  readonly lastError?: string | null;
  readonly lastErrorClass?: WireOrchestrationV2ProviderFailureClass | null;
  readonly lastErrorCode?: string | null;
  readonly usageLimitResetAt?: WireIsoDateTime | null;
  readonly pendingRuntimeRequest: WireOrchestrationV2PendingRuntimeRequestSummary | null;
  readonly activeSubagentCount?: number;
  readonly pendingOperatorActionCount?: number;
  readonly pendingOperatorActions?: ReadonlyArray<{
    readonly kind: "approval" | "question" | "secret" | "paused_task";
    readonly id: string;
    readonly summary: string;
    readonly createdAt: WireIsoDateTime;
  }>;
  readonly pendingGuestMessageCount?: number;
  readonly latestVisibleMessage: WireOrchestrationV2LatestVisibleMessageSummary | null;
  readonly latestUserMessageAt: WireIsoDateTime | null;
  readonly latestUserAuthoredMessageAt?: WireIsoDateTime | null;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingBackgroundTasks?: ReadonlyArray<WireOrchestrationV2PendingBackgroundTask>;
  readonly providerInstanceHistory?: ReadonlyArray<string>;
  readonly goal?: WireOrchestrationV2ProviderGoal | null;
  readonly itemCount: number;
  readonly visibleItemCount: number;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
  readonly archivedAt: WireIsoDateTime | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: WireIsoDateTime | null;
  readonly unsettledAt?: WireIsoDateTime | null;
  readonly snoozedUntil?: WireIsoDateTime | null;
  readonly snoozedAt?: WireIsoDateTime | null;
  readonly limitRecovery?: WireOrchestrationV2LimitRecovery | null;
  readonly pinnedAt?: WireIsoDateTime | null;
  readonly autoSettleDisabledAt?: WireIsoDateTime | null;
  readonly pinOrderKey?: string | null;
  readonly activeOrderKey?: string | null;
  readonly tags?: ReadonlyArray<string>;
  readonly lastVisitedAt?: WireIsoDateTime | null;
  readonly opens?: WireOrchestrationV2ThreadOpens | null;
  readonly titleRegeneration?: WireThreadTitleRegeneration | null;
  readonly lastTitleRegeneration?: WireLastThreadTitleRegeneration | null;
  readonly deletedAt: WireIsoDateTime | null;
}

export interface WireOrchestrationV2OlderSettledCount {
  readonly projectId: string;
  readonly count: number;
}

export interface WireOrchestrationV2OlderSettledThreads {
  readonly before: WireIsoDateTime;
  readonly asOfSequence: number;
  readonly counts: ReadonlyArray<WireOrchestrationV2OlderSettledCount>;
}

export interface WireOrchestrationV2ShellSnapshot {
  readonly schemaVersion: number;
  readonly snapshotSequence: number;
  readonly threads: ReadonlyArray<WireOrchestrationV2ThreadShell>;
  readonly archivedThreads: ReadonlyArray<WireOrchestrationV2ThreadShell>;
  readonly projects: ReadonlyArray<WireOrchestrationProjectShell>;
  readonly olderSettled?: WireOrchestrationV2OlderSettledThreads;
}

export interface WireOrchestrationV2ShellHttpSnapshot extends WireOrchestrationV2ShellSnapshot {
  readonly projectIdentities?: string;
}

export interface WireOrchestrationV2ShellResumable {
  readonly resumable: true;
}

export type WireOrchestrationV2ShellHttpResponse =
  | WireOrchestrationV2ShellHttpSnapshot
  | WireOrchestrationV2ShellResumable;

export type WireOrchestrationV2ShellStreamItem =
  | { readonly kind: "synchronized" }
  | { readonly kind: "snapshot-required" }
  | {
      readonly kind: "snapshot";
      readonly snapshot: WireOrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "project.updated";
      readonly sequence: number;
      readonly project: WireOrchestrationProjectShell;
    }
  | {
      readonly kind: "project.removed";
      readonly sequence: number;
      readonly projectId: string;
    }
  | {
      readonly kind: "thread.updated";
      readonly sequence: number;
      readonly location: "active" | "archive";
      readonly thread: WireOrchestrationV2ThreadShell;
    }
  | {
      readonly kind: "thread.removed";
      readonly sequence: number;
      readonly location: "active" | "archive";
      readonly threadId: string;
    };

export interface WireOrchestrationV2AppThread {
  readonly workspaceAccess?: "read_only";
  readonly delegatedAdmissionLimit?: number;
  readonly worktreeCleanupState?: WireWorktreeCleanupState;
  readonly checkpointOperation?: WireCheckpointOperation | null;
  readonly createdBy: WireOrchestrationV2Actor;
  readonly creationSource: WireOrchestrationV2CreationSource;
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly providerInstanceId: string;
  readonly modelSelection: WireModelSelection;
  readonly runtimeMode: WireRuntimeMode;
  readonly interactionMode: WireProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly linkedPullRequest?: WireThreadLinkedPullRequest | null;
  readonly pullRequests?: ReadonlyArray<WireThreadPullRequestLink>;
  readonly branchPullRequest?: WireThreadLinkedPullRequest | null;
  readonly issues?: ReadonlyArray<WireThreadIssueLink>;
  readonly activeProviderThreadId: string | null;
  readonly historyOrigin?: WireOrchestrationV2ThreadHistoryOrigin;
  readonly linkOrigin?: WireOrchestrationV2LinkOrigin;
  readonly delegatedFrom?: WireOrchestrationV2DelegatedFrom;
  readonly workflowRun?: WireOrchestrationV2WorkflowOrigin;
  readonly lineage: WireOrchestrationV2AppThreadLineage;
  readonly forkedFrom: WireOrchestrationV2ForkedFrom | null;
  readonly contextForkSource?: { readonly threadId: string; readonly runId: string } | null;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
  readonly archivedAt: WireIsoDateTime | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly settledAt: WireIsoDateTime | null;
  readonly unsettledAt?: WireIsoDateTime | null;
  readonly snoozedUntil?: WireIsoDateTime | null;
  readonly snoozedAt?: WireIsoDateTime | null;
  readonly lastSnoozeWakeAt?: WireIsoDateTime | null;
  readonly limitRecovery?: WireOrchestrationV2LimitRecovery | null;
  readonly quotaSelectionRevision?: string;
  readonly guestShare?: WireThreadGuestShare | null;
  readonly pinnedAt?: WireIsoDateTime | null;
  readonly autoSettleDisabledAt?: WireIsoDateTime | null;
  readonly pinOrderKey?: string | null;
  readonly activeOrderKey?: string | null;
  readonly tags?: ReadonlyArray<string>;
  readonly lastVisitedAt: WireIsoDateTime | null;
  readonly opens?: WireOrchestrationV2ThreadOpens | null;
  readonly titleRegeneration?: WireThreadTitleRegeneration | null;
  readonly lastTitleRegeneration?: WireLastThreadTitleRegeneration | null;
  readonly titleRenamed?: boolean;
  readonly rollbackRequestId?: string;
  readonly rollbackFailure?: { readonly requestId: string; readonly message: string } | null;
  readonly rollbackUnrestored?: {
    readonly requestId: string;
    readonly repositories: ReadonlyArray<string>;
  } | null;
  readonly deletedAt: WireIsoDateTime | null;
}

export interface WireOrchestrationV2ThreadVisit {
  readonly lastVisitedAt: WireIsoDateTime | null;
  readonly opens?: WireOrchestrationV2ThreadOpens | null;
}

export type WireOrchestrationV2DelegatedCompletionTaskDeliveryState =
  | "pending"
  | "claimed"
  | "acknowledged"
  | "delivered"
  | "disposed";

export interface WireOrchestrationV2DelegatedCompletionTaskDelivery {
  readonly state: WireOrchestrationV2DelegatedCompletionTaskDeliveryState;
  readonly observedByRunId: string | null;
}

export interface WireOrchestrationV2DelegatedCompletionDelivery {
  readonly generation: number;
  readonly messageId: string;
  readonly taskIds: ReadonlyArray<string>;
  readonly waveNotice?: {
    readonly wakeGroup?: string;
    readonly id: string;
    readonly text: string;
    readonly summaryTruncated?: boolean;
  };
}

export interface WireOrchestrationV2DelegatedCompletionCohort {
  readonly disposition: "open" | "stopped" | "disposed";
  readonly reopenedAfterStop?: true;
  readonly nextGeneration: number;
  readonly pendingWaveNotices?: ReadonlyArray<{
    readonly wakeGroup?: string;
    readonly id: string;
    readonly text: string;
    readonly summaryTruncated?: boolean;
  }>;
  readonly delivery: WireOrchestrationV2DelegatedCompletionDelivery | null;
}

export interface WireOrchestrationV2RestartCancelledBackgroundWork {
  readonly kind: "subagent" | "shell" | "monitor" | "task";
  readonly label: string;
  readonly id?: string;
  readonly awaited?: true;
}

export interface WireOrchestrationV2RunBackgroundWorkCancelled {
  readonly runId: string;
  readonly restartCancelledBackgroundWork: ReadonlyArray<WireOrchestrationV2RestartCancelledBackgroundWork>;
}

export type WireChildWorkspaceArtifact =
  | {
      readonly status: "ready";
      readonly branch: string;
      readonly worktreePath: string;
      readonly baseCommitSha: string;
      readonly headCommitSha: string;
      readonly commitCount: number;
      readonly dirtyFileCount: number;
      readonly diffStat: string;
      readonly verifyGateStatus?: "green";
    }
  | { readonly status: "unavailable"; readonly reason: string };

export type WireOrchestrationV2ThreadLaunchWorkspaceStrategy =
  | { readonly type: "root"; readonly branch?: string }
  | { readonly type: "existing_worktree"; readonly worktreePath: string; readonly branch?: string }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly baseCommitSha?: string;
      readonly branch?: string;
      readonly startFromOrigin?: boolean;
      readonly repositories?: ReadonlyArray<{ readonly path: string }>;
    };

export interface WireOrchestrationV2RunOutput {
  readonly value: WireJsonValue;
  readonly submittedAt: WireIsoDateTime;
}

export interface WireOrchestrationV2RunOutputSubmitted {
  readonly runId: string;
  readonly output: WireOrchestrationV2RunOutput;
}

interface WireTurnCheckpointSummary {
  readonly state: "pending" | "ready" | "partial" | "unavailable";
  readonly repositoryCount: number;
  readonly changedRepositoryCount: number;
  readonly sharedCheckoutOverlap?: boolean;
  readonly postRestart?: boolean;
  readonly reasonCode?:
    | "no_repository"
    | "capture_failed"
    | "deadline"
    | "baseline_lost"
    | "finalization_failed"
    | "skipped_read_only";
}

export interface WireOrchestrationV2Run {
  readonly delegatedAdmissionLimit?: number;
  readonly workspaceAccess?: "read_only";
  readonly checkpoint?: WireTurnCheckpointSummary;
  readonly rolledBackAt?: string;
  readonly id: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly providerInstanceId: string;
  readonly modelSelection: WireModelSelection;
  readonly providerThreadId: string | null;
  readonly userMessageId: string;
  readonly rootNodeId: string | null;
  readonly activeAttemptId: string | null;
  readonly status: WireOrchestrationV2RunStatus;
  readonly queuePosition?: number | null;
  readonly queueHeld?: boolean;
  readonly drainHeld?: boolean;
  readonly explicitQueue?: true;
  readonly steerWhenReadyRunId?: string;
  readonly requestedAt: WireIsoDateTime;
  readonly startedAt: WireIsoDateTime | null;
  readonly completedAt: WireIsoDateTime | null;
  readonly contextHandoffId: string | null;
  readonly restartContinuationOfRunId?: string;
  readonly manualContinuationOfRunId?: string;
  readonly usageLimitContinuationOfRunId?: string;
  readonly quotaRecovery?: {
    readonly originalFailedRunId: string;
    readonly visitedSelections: ReadonlyArray<WireModelSelection>;
    readonly visitedBuckets: ReadonlyArray<string>;
    readonly nextEligibleSwitchAt: number;
  };
  readonly quotaSwitch?: true;
  readonly requiredQuotaPolicy?: string;
  readonly delegatedTaskId?: string;
  readonly turnLimitContinuationOfRunId?: string;
  readonly requiredNativeSessionId?: string;
  readonly turnLimitContinuationModes?: {
    readonly runtimeMode: WireRuntimeMode;
    readonly interactionMode: WireProviderInteractionMode;
  };
  readonly workStartedAt?: WireIsoDateTime;
  readonly maintenanceExpiresAt?: WireIsoDateTime;
  readonly restartCancelledBackgroundWork?: ReadonlyArray<WireOrchestrationV2RestartCancelledBackgroundWork>;
  readonly sourcePlanRef?: { readonly threadId: string; readonly planId: string };
  readonly delegatedCompletion?: WireOrchestrationV2DelegatedCompletionCohort;
  readonly workspacePreparation?:
    | Exclude<WireOrchestrationV2ThreadLaunchWorkspaceStrategy, { readonly type: "worktree" }>
    | (Extract<WireOrchestrationV2ThreadLaunchWorkspaceStrategy, { readonly type: "worktree" }> & {
        readonly reservationPath?: string;
      });
  readonly workspace?: WireChildWorkspaceArtifact;
  readonly freshContext?: boolean;
  readonly outputSchema?: WireJsonObject;
  readonly output?: WireOrchestrationV2RunOutput;
}

export interface WireOrchestrationV2RunAttempt {
  readonly id: string;
  readonly nativeThreadId?: string;
  readonly runId: string;
  readonly attemptOrdinal: number;
  readonly rootNodeId: string;
  readonly providerInstanceId: string;
  readonly providerThreadId: string;
  readonly providerTurnId: string | null;
  readonly reason: "initial" | "steering_restart" | "retry" | "provider_recovery";
  readonly status:
    | "pending"
    | "running"
    | "completed"
    | "interrupted"
    | "failed"
    | "cancelled"
    | "superseded";
  readonly startedAt: WireIsoDateTime | null;
  readonly completedAt: WireIsoDateTime | null;
  readonly startedModes?: {
    readonly runtimeMode: WireRuntimeMode;
    readonly interactionMode: WireProviderInteractionMode;
  };
  readonly quotaPolicyAtStart?: string;
  readonly quotaSelectionRevision?: string;
}

export type WireOrchestrationV2ExecutionNodeKind =
  | "root_turn"
  | "assistant_message"
  | "reasoning"
  | "plan"
  | "todo_list"
  | "tool_call"
  | "approval_request"
  | "user_input_request"
  | "subagent"
  | "hook"
  | "system";

export type WireOrchestrationV2ExecutionNodeStatus =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export interface WireOrchestrationV2ExecutionNode {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly parentNodeId: string | null;
  readonly rootNodeId: string;
  readonly kind: WireOrchestrationV2ExecutionNodeKind;
  readonly status: WireOrchestrationV2ExecutionNodeStatus;
  readonly countsForRun: boolean;
  readonly providerThreadId: string | null;
  readonly providerTurnId: string | null;
  readonly nativeItemRef: WireOrchestrationV2ProviderRef | null;
  readonly runtimeRequestId: string | null;
  readonly checkpointScopeId: string | null;
  readonly startedAt: WireIsoDateTime | null;
  readonly completedAt: WireIsoDateTime | null;
}

export interface WireOrchestrationV2WorkflowPhase {
  readonly index: number;
  readonly title: string;
}

export interface WireOrchestrationV2WorkflowAgent {
  readonly index: number;
  readonly label: string;
  readonly agentId?: string;
  readonly childThreadId?: string;
  readonly state: "queued" | "running" | "completed" | "failed";
  readonly phaseIndex?: number;
  readonly phaseTitle?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly speed?: string;
  readonly attempt?: number;
  readonly totalTokens?: number;
  readonly toolCalls?: number;
  readonly durationMs?: number;
  readonly queuedAt?: number;
  readonly startedAt?: number;
  readonly completedAt?: number;
  readonly prompt?: string;
  readonly result?: string;
}

export interface WireOrchestrationV2WorkflowRunHandles {
  readonly runId?: string;
  readonly transcriptDir?: string;
  readonly scriptPath?: string;
}

export interface WireOrchestrationV2SubagentWorkflow {
  readonly name?: string;
  readonly runHandles?: WireOrchestrationV2WorkflowRunHandles;
  readonly phases: ReadonlyArray<WireOrchestrationV2WorkflowPhase>;
  readonly agents: ReadonlyArray<WireOrchestrationV2WorkflowAgent>;
  readonly totalTokens?: number;
  readonly toolCalls?: number;
  readonly durationMs?: number;
}

export interface WireOrchestrationV2RemoteTaskChild {
  readonly environmentId: string;
  readonly threadId: string;
  readonly label: string;
  readonly title?: string;
  readonly runId?: string;
  readonly stoppedThere?: boolean;
  readonly stopCount?: number;
}

export type WireOrchestrationV2SubagentOrigin = "provider_native" | "app_owned";

export interface WireDelegatedTaskPause {
  readonly sourceRunId: string;
  readonly occurrenceRunId?: string;
  readonly reason: "turn_limit";
  readonly partialSummary: string | null;
  readonly partialSummaryTruncated?: boolean;
  readonly partialSummarySourceRunId?: string;
  readonly requiredNativeSessionId: string | null;
  readonly canContinueInSession: boolean;
  readonly remainingContinuations: number;
  readonly startedModes?: {
    readonly runtimeMode: WireRuntimeMode;
    readonly interactionMode: WireProviderInteractionMode;
  };
  readonly turnCount?: number;
  readonly turnLimit?: number;
}

export type WireOrchestrationV2SubagentStatus =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "rolled_back";

export interface WireOrchestrationV2Subagent {
  readonly workspace?: WireChildWorkspaceArtifact;
  readonly workspaceAccess?: "read_only";
  readonly structuredResult?: WireDelegatedStructuredResult;
  readonly workState?: "paused";
  readonly pause?: WireDelegatedTaskPause;
  readonly remainingAutoContinuations?: number;
  readonly autoResumePending?: boolean;
  readonly observedPauseRunId?: string;
  readonly cappedOutputDigest?: string;
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly parentNodeId: string;
  readonly origin: WireOrchestrationV2SubagentOrigin;
  readonly createdBy: WireOrchestrationV2Actor;
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly providerThreadId: string | null;
  readonly childThreadId: string | null;
  readonly remoteChild?: WireOrchestrationV2RemoteTaskChild;
  readonly nativeTaskRef: WireOrchestrationV2ProviderRef | null;
  readonly prompt: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly modelSelection?: WireModelSelection;
  readonly executedModel?: string;
  readonly completionWake?: "always" | "settled_only" | "wave_barrier" | "group_barrier";
  readonly wakeGroup?: string;
  readonly executionTimeoutMs?: number;
  readonly cancellationReason?: "execution_timeout";
  readonly waveId?: string;
  readonly rosterName?: string;
  readonly seatIndex?: number;
  readonly completionDelivery?: WireOrchestrationV2DelegatedCompletionTaskDelivery;
  readonly cancelledRunId?: string;
  readonly status: WireOrchestrationV2SubagentStatus;
  readonly progress?: string;
  readonly workflow?: WireOrchestrationV2SubagentWorkflow;
  readonly result: string | null;
  readonly startedAt: WireIsoDateTime | null;
  readonly completedAt: WireIsoDateTime | null;
  readonly updatedAt: WireIsoDateTime;
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
}

/** Retained RunScope record carrying each turn's `cwd` (checkpoint capture/rollback removed). */
export interface WireOrchestrationV2CheckpointScope {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly nodeId: string;
  readonly parentScopeId: string | null;
  readonly providerThreadId: string | null;
  readonly kind: "root_run" | "subagent" | "tool" | "provider_thread" | "manual";
  readonly ordinalWithinParent: number;
  readonly advancesAppRunCount: boolean;
  readonly cwd: string;
  readonly label?: string;
  readonly repositoryPath?: string;
  readonly createdAt: WireIsoDateTime;
}

export interface WireOrchestrationV2ProviderCapabilities {
  readonly sessions: {
    readonly supportsMultipleProviderThreadsPerSession: boolean;
    readonly supportsModelSwitchInSession: boolean;
    readonly supportsProviderSwitchingViaHandoff: boolean;
    readonly supportsRuntimeModeSwitchInSession: boolean;
    readonly pendingRequestsSurviveRestart: boolean;
  };
  readonly threads: {
    readonly canCreateEmptyThread: boolean;
    readonly canReadThreadSnapshot: boolean;
    readonly canRollbackThread: boolean;
    readonly canForkThread: boolean;
    readonly canForkFromTurn: boolean;
    readonly canForkWhileSourceRunning?: boolean;
    readonly canForkFromSubagentThread: boolean;
    readonly exposesNativeThreadId: boolean;
  };
  readonly turns: {
    readonly supportsNativeGoals?: boolean;
    readonly exposesNativeTurnId: boolean;
    readonly emitsTurnStarted: boolean;
    readonly emitsTurnCompleted: boolean;
    readonly supportsInterrupt: boolean;
    readonly supportsNativeResume?: boolean;
    readonly supportsActiveSteering: boolean;
    readonly activeSteeringInterruptsTools?: boolean;
    readonly activeSteeringAcceptsAttachments?: boolean;
    readonly activeSteeringDuringCompaction?: boolean;
    readonly supportsSteeringByInterruptRestart: boolean;
    readonly supportsQueuedMessages: boolean;
    readonly terminalStatusQuality: "strong" | "weak" | "none";
  };
  readonly streaming: {
    readonly streamsAssistantText: boolean;
    readonly streamsReasoning: boolean;
    readonly streamsToolOutput: boolean;
    readonly streamsPlanText: boolean;
    readonly emitsMessageCompleted: boolean;
  };
  readonly tools: {
    readonly exposesToolItemIds: boolean;
    readonly emitsToolStarted: boolean;
    readonly emitsToolCompleted: boolean;
    readonly emitsToolOutput: boolean;
    readonly supportsMcpTools: boolean;
    readonly supportsDynamicToolCallbacks: boolean;
    readonly supportsBackgroundWait?: boolean;
  };
  readonly approvals: {
    readonly supportsCommandApproval: boolean;
    readonly supportsFileReadApproval: boolean;
    readonly supportsFileChangeApproval: boolean;
    readonly supportsApplyPatchApproval: boolean;
    readonly approvalsHaveNativeRequestIds: boolean;
    readonly approvalCallbacksAreLiveOnly: boolean;
    readonly approvalsCanOriginateFromSubagents: boolean;
  };
  readonly planning: {
    readonly emitsPlanUpdated: boolean;
    readonly emitsTodoList: boolean;
    readonly emitsProposedPlan: boolean;
    readonly supportsStructuredQuestions: boolean;
    readonly planDeltasHaveItemIds: boolean;
  };
  readonly subagents: {
    readonly supportsSubagents: boolean;
    readonly exposesSubagentThreadIds: boolean;
    readonly emitsSubagentLifecycle: boolean;
    readonly canWaitForSubagents: boolean;
    readonly canCloseSubagents: boolean;
    readonly canForkSubagentThread: boolean;
  };
  readonly context: {
    readonly acceptsSystemContext: boolean;
    readonly acceptsDeveloperContext: boolean;
    readonly acceptsSyntheticUserContext: boolean;
    readonly canGenerateSummaries: boolean;
    readonly canConsumeHandoffSummaries: boolean;
    readonly supportsDeltaHandoff: boolean;
    readonly supportsFullThreadHandoff: boolean;
    readonly maxRecommendedHandoffChars: number | null;
  };
  readonly checkpointing: {
    readonly appCanCheckpointFilesystem: boolean;
    readonly supportsNestedCheckpointScopes: boolean;
    readonly providerCanRollbackConversation: boolean;
    readonly providerRollbackReturnsSnapshot: boolean;
    readonly providerCanReadConversationSnapshot: boolean;
  };
  readonly identity: {
    readonly nativeThreadIds: WireOrchestrationV2NativeRefStrength;
    readonly nativeTurnIds: WireOrchestrationV2NativeRefStrength;
    readonly nativeItemIds: WireOrchestrationV2NativeRefStrength;
    readonly nativeRequestIds: WireOrchestrationV2NativeRefStrength;
  };
  readonly runtimePolicy: {
    readonly enforcement: "native" | "client-boundary";
  };
}

export interface WireOrchestrationV2ProviderSession {
  readonly id: string;
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly status: "starting" | "ready" | "running" | "waiting" | "stopped" | "error";
  readonly cwd: string;
  readonly model: string | null;
  readonly capabilities: WireOrchestrationV2ProviderCapabilities;
  readonly extensionStatuses?: ReadonlyArray<{ readonly key: string; readonly text: string }>;
  readonly startupPhase?: string;
  readonly startupPhaseThreadId?: string;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
  readonly lastError: string | null;
}

export interface WireOrchestrationV2ProviderSessionDetached {
  readonly providerSessionId: string;
  readonly detachedAt: WireIsoDateTime;
  readonly reason?: string;
}

export interface WireThreadTokenUsageSnapshot {
  readonly usedTokens: number;
  readonly totalProcessedTokens?: number;
  readonly maxTokens?: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly lastUsedTokens?: number;
  readonly lastInputTokens?: number;
  readonly lastCachedInputTokens?: number;
  readonly lastOutputTokens?: number;
  readonly lastReasoningOutputTokens?: number;
  readonly toolUses?: number;
  readonly durationMs?: number;
  readonly compactsAutomatically?: boolean;
  readonly autoCompactThreshold?: number;
  readonly cost?: { readonly amount: number; readonly currency: string };
}

interface WireTurnTokenUsageCommon {
  readonly usageScope: "main_agent";
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly reasoningTokens?: number;
  readonly hasSubagents: boolean;
  readonly models?: ReadonlyArray<string>;
  readonly localCommand?: boolean;
  readonly otherUsage?: { readonly inputTokens: number; readonly outputTokens: number };
}

export type WireTurnTokenUsage =
  | (WireTurnTokenUsageCommon & {
      readonly usageStatus: "complete";
      readonly inputTokens: number;
      readonly outputTokens: number;
    })
  | (WireTurnTokenUsageCommon & {
      readonly usageStatus: "partial" | "unavailable";
      readonly inputTokens?: number;
      readonly outputTokens?: number;
    });

export interface WireOrchestrationV2ProviderTurnTokenUsage {
  readonly usedTokens: number;
  readonly maxTokens?: number | null;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly promptCacheTtlMs?: number;
  readonly autoCompactThreshold?: number;
  readonly promptCacheExpiresAt?: string;
  readonly providerSessionId?: string;
  readonly updatedAt: string;
}

export interface WireOrchestrationV2ProviderThreadNativeMetadata {
  readonly cursorStoreCwd?: string;
  readonly modelSelection?: WireModelSelection;
  readonly title?: string | null;
  readonly updatedAt?: string | null;
  readonly itemIdentityVersion?: 2;
  readonly forkHeadMessageId?: string;
  readonly claudeAttachmentBudget?: { readonly bytesUsed: number; readonly pagesUsed: number };
  readonly claudeDeliveredAppContext?: Readonly<Record<string, string>>;
}

export interface WireOrchestrationV2ProviderThread {
  readonly id: string;
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly providerSessionId: string | null;
  readonly appThreadId: string | null;
  readonly ownerNodeId: string | null;
  readonly nativeThreadRef: WireOrchestrationV2ProviderRef | null;
  readonly nativeConversationHeadRef: WireOrchestrationV2ProviderRef | null;
  readonly status: "not_loaded" | "idle" | "active" | "archived" | "closed" | "error";
  readonly firstRunOrdinal: number | null;
  readonly lastRunOrdinal: number | null;
  readonly handoffIds: ReadonlyArray<string>;
  readonly forkedFrom: {
    readonly providerThreadId: string;
    readonly providerTurnId?: string;
  } | null;
  readonly pendingBackgroundTasks?: ReadonlyArray<WireOrchestrationV2PendingBackgroundTask>;
  readonly contextUsage?: WireThreadTokenUsageSnapshot | null;
  readonly nativeMetadata?: WireOrchestrationV2ProviderThreadNativeMetadata | null;
  readonly goal?: WireOrchestrationV2ProviderGoal | null;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
}

export interface WireOrchestrationV2ProviderTurn {
  readonly id: string;
  readonly providerThreadId: string;
  readonly nodeId: string;
  readonly runAttemptId: string | null;
  readonly nativeTurnRef: WireOrchestrationV2ProviderRef | null;
  readonly nativeThreadRef?: WireOrchestrationV2ProviderRef;
  readonly ordinal: number;
  readonly status: "pending" | "running" | "completed" | "interrupted" | "failed" | "cancelled";
  readonly startedAt: WireIsoDateTime | null;
  readonly completedAt: WireIsoDateTime | null;
  readonly tokenUsage?: WireOrchestrationV2ProviderTurnTokenUsage;
  readonly turnTokenUsage?: WireTurnTokenUsage;
  readonly model?: string;
  readonly promptDropped?: true;
  readonly quotaPolicyConfirmed?: true;
}

export type WireOrchestrationV2RuntimeRequestResponseCapability =
  | {
      readonly type: "live";
      readonly providerSessionId: string;
      readonly supportsFeedback?: boolean;
    }
  | { readonly type: "message" }
  | { readonly type: "not_resumable"; readonly reason: string };

export interface WireOrchestrationV2RuntimeRequest {
  readonly id: string;
  readonly nodeId: string;
  readonly providerTurnId: string | null;
  readonly nativeRequestRef: WireOrchestrationV2ProviderRef | null;
  readonly kind: WireOrchestrationV2RuntimeRequestKind;
  readonly status: "pending" | "resolved" | "expired" | "cancelled";
  readonly responseCapability: WireOrchestrationV2RuntimeRequestResponseCapability;
  readonly createdAt: WireIsoDateTime;
  readonly resolvedAt: WireIsoDateTime | null;
  readonly decision?: WireProviderApprovalDecision;
  readonly feedback?: string;
  readonly answers?: WireProviderUserInputAnswers;
}

export type WireOrchestrationV2NotificationOutcome =
  | "completed"
  | "failed"
  | "cancelled"
  | "updated"
  | "unknown";

export interface WirePullRequestWakeSection {
  readonly text: string;
  readonly outcome: WireOrchestrationV2NotificationOutcome;
  readonly summary: string;
}

export interface WireMonitorPullRequestStamp extends WireThreadPullRequestKey {
  readonly watchStartedAt: WireIsoDateTime;
  readonly headSha: string | null;
  readonly watchEnded?: boolean;
  readonly section?: WirePullRequestWakeSection;
}

/**
 * Encoded wire union for `OrchestrationV2NotificationSource`.
 * The server encodes `subagent` notifications as `{ kind: "background_task", work: "subagent", ... }`
 * and `command` notifications as `{ kind: "background_command" }`, while canonical `"subagent"` and `"command"`
 * forms remain valid on the union as well.
 */
export type WireOrchestrationV2NotificationSource =
  | {
      readonly kind: "delegated_task";
      readonly taskIds: ReadonlyArray<string>;
      readonly childThreadId?: string;
    }
  | { readonly kind: "background_task" }
  | {
      readonly kind: "background_task";
      readonly work: "subagent";
      readonly childThreadId?: string;
    }
  | { readonly kind: "background_command" }
  | { readonly kind: "subagent"; readonly childThreadId?: string }
  | { readonly kind: "command" }
  | {
      readonly kind: "monitor";
      readonly pullRequest?: WireMonitorPullRequestStamp;
      readonly otherPullRequests?: ReadonlyArray<WireMonitorPullRequestStamp>;
    }
  | { readonly kind: "system" };

export interface WireOrchestrationV2Notification {
  readonly source: WireOrchestrationV2NotificationSource;
  readonly outcome: WireOrchestrationV2NotificationOutcome;
  readonly summary: string;
  readonly detail?: string;
}

export type WireOrchestrationV2IdleCompaction = "beforeCacheExpires" | "onReturn";

export interface WireOrchestrationV2ConversationMessage {
  readonly suppressedRosterIds?: ReadonlyArray<string>;
  readonly notification?: WireOrchestrationV2Notification;
  readonly createdBy: WireOrchestrationV2Actor;
  readonly creationSource: WireOrchestrationV2CreationSource;
  readonly scheduledTaskId?: string;
  readonly followsThreadSelection?: true;
  readonly senderThreadId?: string;
  readonly linkedSender?: WireOrchestrationV2LinkedSender;
  readonly idleCompaction?: WireOrchestrationV2IdleCompaction;
  readonly workflowScript?: boolean;
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly nodeId: string | null;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly context?: WireOrchestrationMessageContext;
  readonly attachments: ReadonlyArray<WireChatAttachment>;
  readonly streaming: boolean;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
  readonly delegatedCompletion?: {
    readonly parentRunId: string;
    readonly generation: number;
    readonly taskIds: ReadonlyArray<string>;
    readonly waveNoticeId?: string;
  };
}

export interface WireOrchestrationV2PlanStep {
  readonly id: string;
  readonly text: string;
  readonly status: "pending" | "running" | "completed" | "skipped" | "failed";
  readonly durationAnchorAt?: WireIsoDateTime;
  readonly durationMs?: number;
}

interface WireOrchestrationV2PlanArtifactBase {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly nodeId: string;
  readonly status: "draft" | "active" | "completed" | "superseded";
  readonly detailInTurnItem?: true;
}

export type WireOrchestrationV2PlanArtifact =
  | (WireOrchestrationV2PlanArtifactBase & {
      readonly kind: "proposed_plan";
      readonly markdown: string;
    })
  | (WireOrchestrationV2PlanArtifactBase & {
      readonly kind: "todo_list";
      readonly steps: ReadonlyArray<WireOrchestrationV2PlanStep>;
      readonly explanation?: string;
    });

export interface WireOrchestrationV2HistoricalMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly runStatus?: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly itemId: string;
  readonly providerThreadId: string | null;
  readonly status: string;
  readonly kind: string;
}

export type WireOrchestrationV2ContextHandoffStrategy =
  | "delta_since_target_last_seen"
  | "fork_delta_summary"
  | "full_thread_summary"
  | "checkpoint_summary"
  | "manual_context";

export interface WireOrchestrationV2ContextHandoff {
  readonly id: string;
  readonly transferId?: string | null;
  readonly threadId: string;
  readonly targetRunId: string;
  readonly fromProviderThreadIds: ReadonlyArray<string>;
  readonly toProviderThreadId: string;
  readonly coveredRunOrdinals: { readonly from: number; readonly to: number };
  readonly strategy: WireOrchestrationV2ContextHandoffStrategy;
  readonly status: "pending" | "ready" | "failed" | "superseded";
  readonly summaryMessageId: string | null;
  readonly summaryText: string;
  readonly history?: {
    readonly messages: ReadonlyArray<WireOrchestrationV2HistoricalMessage>;
    readonly coverage: string;
    readonly omittedItems: number;
    readonly omittedItemIds?: ReadonlyArray<string>;
  };
  readonly delivery?: {
    readonly nativeThreadId: string;
    readonly status: "pending" | "injected" | "inline";
    readonly itemIds: ReadonlyArray<string>;
    readonly omittedItemIds?: ReadonlyArray<string>;
  };
  readonly detailInTurnItem?: true;
  readonly createdByProviderInstanceId: string | null;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
}

export type WireOrchestrationV2ContextTransferType =
  | "fork"
  | "provider_handoff"
  | "merge_back"
  | "subagent_spawn"
  | "subagent_result";

export interface WireOrchestrationV2ContextSourcePoint {
  readonly threadId: string;
  readonly runId?: string;
  readonly turnItemId?: string;
  readonly providerThreadRef?: WireOrchestrationV2ProviderRef;
  readonly providerTurnRef?: WireOrchestrationV2ProviderRef;
}

export type WireOrchestrationV2ContextTransferResolution =
  | { readonly strategy: "native_fork"; readonly providerThreadRef: WireOrchestrationV2ProviderRef }
  | { readonly strategy: "portable_context"; readonly contextHandoffId: string }
  | { readonly strategy: "delta_context"; readonly contextHandoffId: string }
  | { readonly strategy: "fork_delta_context"; readonly contextHandoffId: string }
  | { readonly strategy: "checkpoint_context"; readonly contextHandoffId: string };

export interface WireOrchestrationV2ContextTransfer {
  readonly id: string;
  readonly type: WireOrchestrationV2ContextTransferType;
  readonly mode?: "delegated_portable";
  readonly sourceThreadId: string;
  readonly targetThreadId: string;
  readonly sourcePoint: WireOrchestrationV2ContextSourcePoint;
  readonly basePoint: WireOrchestrationV2ContextSourcePoint | null;
  readonly sourceProviderInstanceId: string | null;
  readonly sourceTokenUsage?: WireOrchestrationV2ProviderTurnTokenUsage;
  readonly targetProviderInstanceId: string | null;
  readonly targetRunId: string | null;
  readonly status:
    | "pending"
    | "resolved_native"
    | "resolved_portable"
    | "failed"
    | "consumed"
    | "superseded";
  readonly resolution: WireOrchestrationV2ContextTransferResolution | null;
  readonly createdBy: WireOrchestrationV2Actor;
  readonly error: string | null;
  readonly createdAt: WireIsoDateTime;
  readonly updatedAt: WireIsoDateTime;
  readonly consumedAt: WireIsoDateTime | null;
}

export type WireOrchestrationV2TurnItemStatus =
  | "idle"
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface WireOrchestrationV2TurnItemDeferredWork {
  readonly cursor: string;
  readonly itemCount: number;
  readonly lastOrdinal: number;
}

export type WireToolActivitySurface = "browser" | "computer";

export type WireToolActivityNativeAppReference =
  | { readonly _tag: "app-id"; readonly appId: string }
  | { readonly _tag: "display-name"; readonly displayName: string };

export type WireToolActivityIcon =
  | {
      readonly _tag: "website";
      readonly pageUrl: string;
      readonly faviconUrl?: string;
      readonly faviconUrlDark?: string;
    }
  | { readonly _tag: "native-app"; readonly app: WireToolActivityNativeAppReference }
  | { readonly _tag: "themed-logo"; readonly logoUrl: string; readonly logoUrlDark?: string };

export interface WireToolActivitySource {
  readonly key: string;
  readonly name: string;
  readonly kind: "browser" | "computer" | "integration";
  readonly icon?: WireToolActivityIcon;
}

export interface WireOrchestrationV2TurnItemBase {
  readonly deferredWork?: WireOrchestrationV2TurnItemDeferredWork;
  readonly toolNonExecutionKind?: string;
  readonly toolSurface?: WireToolActivitySurface;
  readonly toolIcon?: WireToolActivityIcon;
  readonly toolSource?: WireToolActivitySource;
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly nodeId: string | null;
  readonly providerThreadId: string | null;
  readonly providerTurnId: string | null;
  readonly nativeItemRef: WireOrchestrationV2ProviderRef | null;
  readonly parentItemId: string | null;
  readonly ordinal: number;
  readonly status: WireOrchestrationV2TurnItemStatus;
  readonly title: string | null;
  readonly startedAt: WireIsoDateTime | null;
  readonly completedAt: WireIsoDateTime | null;
  readonly updatedAt: WireIsoDateTime;
}

export interface WireOrchestrationV2UserInputQuestionOption {
  readonly label: string;
  readonly description: string;
  readonly value?: string;
  readonly preview?: string;
}

export interface WireOrchestrationV2UserInputQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<WireOrchestrationV2UserInputQuestionOption>;
  readonly multiSelect?: boolean;
  readonly allowCustomAnswer?: boolean;
  readonly attachmentsAllowed?: boolean;
  readonly attachmentsAllowedInMessage?: true;
  readonly initialAnswer?: string;
  readonly required?: boolean;
}

export interface WireOrchestrationV2FileChangeDetail {
  readonly operation: string;
  readonly path: string;
  readonly oldPath?: string;
  readonly fileType?: string;
  readonly mimeType?: string;
}

export interface WireOrchestrationV2FileSearchResult {
  readonly fileName: string;
  readonly line?: number;
  readonly column?: number;
  readonly preview?: string;
}

export interface WireOrchestrationV2WebSearchResult {
  readonly title?: string;
  readonly url?: string;
  readonly snippet?: string;
}

export interface WireOrchestrationV2ProviderFailure {
  readonly class: WireOrchestrationV2ProviderFailureClass;
  readonly turnLimit?: {
    readonly canContinueInSession: boolean;
    readonly turnCount?: number;
    readonly turnLimit?: number;
  };
  readonly message: string;
  readonly code: string | null;
  readonly retryable: boolean | null;
  readonly resetAt?: WireIsoDateTime | null;
  readonly verificationUrl?: string;
}

export interface WireOrchestrationV2ProviderRetry {
  readonly attempt: number;
  readonly maxAttempts: number | null;
  readonly retryDelayMs: number | null;
}

export type WireOrchestrationV2UserMessageInputIntent =
  | "turn_start"
  | "queued_turn"
  | "steer"
  | "promoted_queued_to_steer";

export type WireOrchestrationV2SystemNoticeLevel = "info" | "warning" | "error";

export interface WireOrchestrationV2ModelSwitch {
  readonly from: WireModelSelection;
  readonly to: WireModelSelection;
}

export type WireOrchestrationV2SecretRequestStatus = "pending" | "saved" | "declined" | "cancelled";

export interface WireOrchestrationV2SecretRequestField {
  readonly name: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly secret?: boolean;
}

export type WireOrchestrationV2LinkRequestStatus =
  | "pending"
  | "linked"
  | "declined"
  | "cancelled"
  | "failed";

export type WireAgentFeedbackKind =
  | "bug"
  | "confusing"
  | "missing_capability"
  | "wrong_docs"
  | "other";

export type WireAgentFeedbackRequestStatus = "pending" | "sent" | "declined" | "cancelled";

export interface WireAgentFeedbackTrace {
  readonly turns: number;
  readonly textTurns: number;
  readonly truncated: boolean;
  readonly entries: ReadonlyArray<{
    readonly turn: number;
    readonly type: "user" | "assistant" | "tool";
    readonly tool?: string;
    readonly outcome?: "ok" | "error" | "unfinished";
    readonly durationMs?: number;
    readonly length?: number;
    readonly text?: string;
  }>;
}

export interface WireAgentFeedbackPreview {
  readonly kind: WireAgentFeedbackKind;
  readonly subject: string;
  readonly expected: string;
  readonly actual: string;
  readonly workaround: string;
  readonly trace: WireAgentFeedbackTrace | null;
}

export interface WireOrchestrationV2NotificationTurnItem
  extends WireOrchestrationV2TurnItemBase, WireOrchestrationV2Notification {
  readonly type: "notification";
}

export interface WireOrchestrationV2UserMessageTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "user_message";
  readonly createdBy: WireOrchestrationV2Actor;
  readonly creationSource: WireOrchestrationV2CreationSource;
  readonly messageId: string;
  readonly scheduledTaskId?: string;
  readonly senderThreadId?: string;
  readonly linkedSender?: WireOrchestrationV2LinkedSender;
  readonly idleCompaction?: WireOrchestrationV2IdleCompaction;
  readonly workflowScript?: boolean;
  readonly freshContext?: boolean;
  readonly inputIntent: WireOrchestrationV2UserMessageInputIntent;
  readonly text: string;
  readonly textOmitted?: true;
  readonly context?: WireOrchestrationMessageContext;
  readonly attachments: ReadonlyArray<WireChatAttachment>;
  readonly modelSwitch?: WireOrchestrationV2ModelSwitch;
}

export interface WireOrchestrationV2AssistantMessageTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "assistant_message";
  readonly phase?: "commentary" | "partial_answer" | "final_answer";
  readonly delivery?: "async";
  readonly messageId: string;
  readonly text: string;
  readonly textOmitted?: true;
  readonly attachments?: ReadonlyArray<WireChatAttachment>;
  readonly streaming: boolean;
}

export interface WireOrchestrationV2ReasoningTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "reasoning";
  readonly text: string;
  readonly streaming: boolean;
}

export interface WireOrchestrationV2ProposedPlanTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "proposed_plan";
  readonly planId: string;
  readonly markdown: string;
  readonly streaming: boolean;
}

export interface WireOrchestrationV2TodoListTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "todo_list";
  readonly planId: string;
  readonly steps: ReadonlyArray<WireOrchestrationV2PlanStep>;
  readonly explanation?: string;
}

export interface WireOrchestrationV2UserInputRequestTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "user_input_request";
  readonly requestId: string;
  readonly questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion>;
  readonly questionAnswer?: WireUserInputAttachmentAnswerPayload;
  readonly responseMode?: "message";
}

export interface WireOrchestrationV2FileChangeTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "file_change";
  readonly fileName: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly diffStr?: string;
  readonly oldStr?: string;
  readonly newStr?: string;
  readonly changes?: ReadonlyArray<WireOrchestrationV2FileChangeDetail>;
}

export interface WireOrchestrationV2CommandExecutionTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "command_execution";
  readonly input: string;
  readonly output?: string;
  readonly outputOmitted?: boolean;
  readonly outputIndicatesFailure?: boolean;
  readonly exitCode?: number;
  readonly monitor?: boolean;
  readonly completionWake?: "always";
}

export interface WireOrchestrationV2FileSearchTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "file_search";
  readonly pattern?: string;
  readonly results?: ReadonlyArray<WireOrchestrationV2FileSearchResult>;
}

export interface WireOrchestrationV2WebSearchTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "web_search";
  readonly patterns?: ReadonlyArray<string>;
  readonly results?: ReadonlyArray<WireOrchestrationV2WebSearchResult>;
}

export interface WireOrchestrationV2ApprovalRequestTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "approval_request";
  readonly requestId: string;
  readonly requestKind: WireProviderRequestKind;
  readonly prompt?: string;
  readonly reason?: string;
  readonly fullAccessOverride?: WireProviderApprovalFullAccessOverride;
  readonly appName?: string;
  readonly pushHooks?: WireProviderApprovalPushHooks;
  readonly options?: ReadonlyArray<WireProviderApprovalOption>;
}

export interface WireOrchestrationV2RunInterruptRequestTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "run_interrupt_request";
  readonly message: string;
  readonly unresponsiveAt?: WireIsoDateTime;
}

export interface WireOrchestrationV2RunInterruptResultTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "run_interrupt_result";
  readonly message: string;
}

export interface WireOrchestrationV2SystemNoticeTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "system_notice";
  readonly message: string;
  readonly level?: WireOrchestrationV2SystemNoticeLevel;
  readonly mcpSignIn?: { readonly server: string };
}

export interface WireOrchestrationV2ErrorTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "error";
  readonly failure: WireOrchestrationV2ProviderFailure;
  readonly retry?: WireOrchestrationV2ProviderRetry;
}

export interface WireOrchestrationV2CompactionTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "compaction";
  readonly driver: string | null;
  readonly summary?: string;
  readonly beforeTokenCount?: number;
  readonly afterTokenCount?: number;
}

export interface WireOrchestrationV2HandoffTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "handoff";
  readonly contextHandoffId: string;
  readonly fromProviderThreadIds: ReadonlyArray<string>;
  readonly toProviderThreadId: string;
  readonly fromProviderInstanceIds: ReadonlyArray<string>;
  readonly toProviderInstanceId: string;
  readonly fromModelSelections?: ReadonlyArray<WireModelSelection>;
  readonly toModel?: string;
  readonly strategy: WireOrchestrationV2ContextHandoffStrategy;
  readonly summary?: string;
}

export interface WireOrchestrationV2ForkTurnItem extends Omit<
  WireOrchestrationV2TurnItemBase,
  "providerThreadId"
> {
  readonly type: "fork";
  readonly source: WireOrchestrationV2ForkedFrom;
  readonly targetThreadId: string;
  readonly providerThreadId?: string;
}

export interface WireOrchestrationV2ThreadCreatedTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "thread_created";
  readonly targetThreadId: string;
  readonly targetRunId: string | null;
  readonly targetProviderInstanceId: string;
  readonly targetModel: string;
}

export interface WireOrchestrationV2SecretRequestTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "secret_request";
  readonly label: string;
  readonly reason: string;
  readonly url?: string;
  readonly placeholder?: string;
  readonly delivery?: "file";
  readonly referenceDelivery?: true;
  readonly fields?: ReadonlyArray<WireOrchestrationV2SecretRequestField>;
  readonly answerGeneration?: number;
  readonly secretStatus: WireOrchestrationV2SecretRequestStatus;
}

export interface WireOrchestrationV2LinkRequestTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "link_request";
  readonly url?: string;
  readonly reason: string;
  readonly environmentId?: string;
  readonly label?: string;
  readonly hint?: string;
  readonly requestedAccess?: WireAuthMcpClientAccess;
  readonly linkStatus: WireOrchestrationV2LinkRequestStatus;
  readonly linkedEnvironmentId?: string;
  readonly linkedLabel?: string;
  readonly linkedAccess?: WireAuthMcpClientAccess;
  readonly failure?: string;
}

export interface WireOrchestrationV2FeedbackRequestTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "feedback_request";
  readonly preview: WireAgentFeedbackPreview;
  readonly conversationTrace?: WireAgentFeedbackTrace;
  readonly feedbackStatus: WireAgentFeedbackRequestStatus;
}

export type WireDelegatedStructuredResult =
  | { readonly status: "accepted"; readonly sourceRunId: string; readonly value: WireJsonValue }
  | { readonly status: "missing" | "not_requested"; readonly sourceRunId: null };

export interface WireDelegatedVerdict {
  readonly verdict: "approve" | "changes" | "block" | "warning" | "neutral";
  readonly summary?: string;
  readonly blockersCount?: number;
  readonly majorsCount?: number;
  readonly minorsCount?: number;
}

export interface WireOrchestrationV2SubagentTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly structuredVerdict?: WireDelegatedVerdict;
  readonly type: "subagent";
  readonly subagentId: string;
  readonly origin: WireOrchestrationV2SubagentOrigin;
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly childThreadId: string | null;
  readonly remoteChild?: WireOrchestrationV2RemoteTaskChild;
  readonly prompt: string;
  readonly progress?: string;
  readonly result: string | null;
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
}

export interface WireOrchestrationV2DynamicToolTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: "dynamic_tool";
  readonly toolName: string | null;
  readonly viewedImagePath?: string;
  readonly verifyGate?: WireVerifyGateResult;
  readonly verificationApprovalAt?: WireIsoDateTime;
  readonly input: unknown;
  readonly output?: unknown;
  readonly outputOmitted?: boolean;
}

export type WireOrchestrationV2TurnItem =
  | WireOrchestrationV2NotificationTurnItem
  | WireOrchestrationV2UserMessageTurnItem
  | WireOrchestrationV2AssistantMessageTurnItem
  | WireOrchestrationV2ReasoningTurnItem
  | WireOrchestrationV2ProposedPlanTurnItem
  | WireOrchestrationV2TodoListTurnItem
  | WireOrchestrationV2UserInputRequestTurnItem
  | WireOrchestrationV2FileChangeTurnItem
  | WireOrchestrationV2CommandExecutionTurnItem
  | WireOrchestrationV2FileSearchTurnItem
  | WireOrchestrationV2WebSearchTurnItem
  | WireOrchestrationV2ApprovalRequestTurnItem
  | WireOrchestrationV2RunInterruptRequestTurnItem
  | WireOrchestrationV2RunInterruptResultTurnItem
  | WireOrchestrationV2SystemNoticeTurnItem
  | WireOrchestrationV2ErrorTurnItem
  | WireOrchestrationV2CompactionTurnItem
  | WireOrchestrationV2HandoffTurnItem
  | WireOrchestrationV2ForkTurnItem
  | WireOrchestrationV2ThreadCreatedTurnItem
  | WireOrchestrationV2SecretRequestTurnItem
  | WireOrchestrationV2LinkRequestTurnItem
  | WireOrchestrationV2FeedbackRequestTurnItem
  | WireOrchestrationV2SubagentTurnItem
  | WireOrchestrationV2DynamicToolTurnItem;

export interface WireOrchestrationV2ProjectedTurnItem {
  readonly position: number;
  readonly visibility: "local" | "inherited" | "synthetic";
  readonly sourceThreadId: string;
  readonly sourceItemId: string;
  readonly item: WireOrchestrationV2TurnItem;
}

export interface WireRunLedgerRollup {
  readonly runs: number;
  readonly wallMs: number;
  readonly turnCount: number | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly usageStatus: "complete" | "partial" | "unknown";
  readonly pausedCount: number;
  readonly ackRuns: number;
}

export interface WireOrchestrationV2WaveSynthesis {
  readonly parentRunId: string;
  readonly seatIndex: number;
  readonly createdAt: string;
  readonly title?: string;
  readonly status: "waiting" | "scheduled" | "running" | "skipped" | WireWaveMemberOutcome;
  readonly reason?: WireWaveSynthesisSkipReason;
  readonly taskId?: string;
}

export interface WireOrchestrationV2ThreadProjection {
  readonly waveSynthesis?: Readonly<Record<string, WireOrchestrationV2WaveSynthesis>>;
  readonly runLedger?: WireRunLedgerRollup;
  readonly waveRunLedgers?: Readonly<Record<string, WireRunLedgerRollup>>;
  readonly thread: WireOrchestrationV2AppThread;
  readonly runs: ReadonlyArray<WireOrchestrationV2Run>;
  readonly attempts: ReadonlyArray<WireOrchestrationV2RunAttempt>;
  readonly nodes: ReadonlyArray<WireOrchestrationV2ExecutionNode>;
  readonly subagents: ReadonlyArray<WireOrchestrationV2Subagent>;
  readonly providerSessions: ReadonlyArray<WireOrchestrationV2ProviderSession>;
  readonly providerThreads: ReadonlyArray<WireOrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<WireOrchestrationV2ProviderTurn>;
  readonly runtimeRequests: ReadonlyArray<WireOrchestrationV2RuntimeRequest>;
  readonly messages: ReadonlyArray<WireOrchestrationV2ConversationMessage>;
  readonly plans: ReadonlyArray<WireOrchestrationV2PlanArtifact>;
  readonly turnItems: ReadonlyArray<WireOrchestrationV2TurnItem>;
  readonly checkpointScopes: ReadonlyArray<WireOrchestrationV2CheckpointScope>;
  readonly contextHandoffs: ReadonlyArray<WireOrchestrationV2ContextHandoff>;
  readonly contextTransfers: ReadonlyArray<WireOrchestrationV2ContextTransfer>;
  readonly visibleTurnItems: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly updatedAt: WireIsoDateTime;
}

export interface WireOrchestrationV2ThreadTranscript {
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt: WireIsoDateTime;
  readonly items: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
}

export interface WireOrchestrationV2ThreadDetailSnapshot {
  readonly snapshotSequence: number;
  readonly projection: WireOrchestrationV2ThreadProjection;
  readonly historyCursor?: string | null;
  readonly hasMoreHistory?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
}

export interface WireOrchestrationV2ThreadBoundedSnapshot {
  readonly snapshotSequence: number;
  readonly projection: WireOrchestrationV2ThreadProjection;
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly latestLocalTurnOrdinal: number | null;
  readonly turnItemsOmitLocalVisible?: true;
  readonly idTable?: true;
}

export interface WireOrchestrationV2CompactedThreadBoundedSnapshot {
  readonly snapshotSequence: number;
  readonly projection: Readonly<Record<string, unknown>>;
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly latestLocalTurnOrdinal: number | null;
  readonly turnItemsOmitLocalVisible?: true;
  readonly ids: WireRecordIdTable;
}

export interface WireOrchestrationV2DomainEventBase {
  readonly id: string;
  readonly threadId: string;
  readonly runId?: string;
  readonly nodeId?: string;
  readonly driver?: string;
  readonly providerInstanceId?: string;
  readonly rawEventId?: string;
  readonly occurredAt: WireIsoDateTime;
}

export type WireOrchestrationV2ThreadStateEventType =
  | "thread.deleted"
  | "thread.settled"
  | "thread.unsettled"
  | "thread.snoozed"
  | "thread.unsnoozed"
  | "thread.pinned"
  | "thread.auto-settle-set"
  | "thread.unpinned"
  | "thread.pin-reordered"
  | "thread.active-reordered"
  | "thread.tags-updated"
  | "thread.visited"
  | "thread.marked-unread"
  | "thread.metadata-updated"
  | "thread.pull-request-synced"
  | "thread.issue-synced"
  | "thread.runtime-mode-updated"
  | "thread.interaction-mode-updated"
  | "thread.model-selection-updated"
  | "thread.provider-switched"
  | "thread.guest-share-updated";

interface WireDelegatedContextPin {
  readonly threadId: string;
  readonly runId: string;
  readonly runIds: ReadonlyArray<string>;
}

type WireWaveMemberOutcome = "completed" | "failed" | "cancelled" | "interrupted";
type WireWaveSynthesisSkipReason = "primary_unsuccessful" | "parent_stopped";
type WireWaveWakePolicy = "all_settled" | "first_failure_or_all" | "each";

export type WireOrchestrationV2DomainEvent =
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "wave.created";
      readonly runId: string;
      readonly payload: {
        readonly waveId: string;
        readonly clientRequestId: string;
        readonly fingerprint: string;
        readonly rosterId?: string;
        readonly rosterName?: string;
        readonly title?: string;
        readonly maxParallel: number;
        readonly wakePolicy: WireWaveWakePolicy;
        readonly synthesisStartPolicy?: "all_succeeded" | "all_settled";
        readonly contextForkPin?: WireDelegatedContextPin | null;
        readonly parentNodeId: string;
        readonly members: ReadonlyArray<{
          readonly seatId: string;
          readonly contextForkPin?: WireDelegatedContextPin | null;
          readonly label?: string;
          readonly brief: string;
          readonly outputSchema?: WireJsonObject;
          readonly modelSelection: WireModelSelection;
          readonly alternates?: ReadonlyArray<WireModelSelection>;
          readonly quotaPoolDriver?: string;
          readonly quotaPoolSourceSelection?: WireModelSelection;
          readonly quotaPoolAllowCrossPoolFailover?: boolean;
          readonly runtimeMode: WireRuntimeMode;
          readonly interactionMode: WireProviderInteractionMode;
          readonly maxAutoContinuations?: number;
          readonly executionTimeoutMs?: number;
          readonly workspaceStrategy?: WireOrchestrationV2ThreadLaunchWorkspaceStrategy;
        }>;
      };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "wave.synthesis.updated";
      readonly payload: {
        readonly waveId: string;
        readonly seatIndex: number;
      } & (
        | { readonly status: "scheduled" }
        | { readonly status: "skipped"; readonly reason: WireWaveSynthesisSkipReason }
      );
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "wave.member.launched";
      readonly payload: {
        readonly waveId: string;
        readonly seatIndex: number;
        readonly taskId: string;
        readonly childThreadId: string;
      };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "wave.member.settled";
      readonly payload: {
        readonly waveId: string;
        readonly seatIndex: number;
        readonly status: WireWaveMemberOutcome;
        readonly nextSeatIndex?: number;
        readonly earlyFailureNotified?: true;
      };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "wave.settled";
      readonly payload: { readonly waveId: string };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "wave.stopping";
      readonly payload: { readonly waveId: string };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "thread.created";
      readonly forkSourceRunIds?: ReadonlyArray<string>;
      readonly payload: WireOrchestrationV2AppThread;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: WireOrchestrationV2ThreadStateEventType;
      readonly payload: WireOrchestrationV2AppThread;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "thread.pull-request-link-updated";
      readonly payload: WireThreadPullRequestLink;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "thread.visit-recorded";
      readonly payload: WireOrchestrationV2ThreadVisit;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run.created";
      readonly payload: WireOrchestrationV2Run;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run.updated";
      readonly payload: WireOrchestrationV2Run;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run.checkpoint.updated";
      readonly payload: { readonly runId: string; readonly checkpoint: WireTurnCheckpointSummary };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run.workspace-artifact.updated";
      readonly payload: { readonly runId: string; readonly workspace: WireChildWorkspaceArtifact };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "thread.worktree-cleanup.updated";
      readonly payload: { readonly worktreeCleanupState: WireWorktreeCleanupState };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "thread.checkpoint-operation.updated";
      readonly payload: { readonly checkpointOperation: WireCheckpointOperation | null };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run.background-work-cancelled";
      readonly payload: WireOrchestrationV2RunBackgroundWorkCancelled;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run.output-submitted";
      readonly payload: WireOrchestrationV2RunOutputSubmitted;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run-attempt.created";
      readonly payload: WireOrchestrationV2RunAttempt;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "run-attempt.updated";
      readonly payload: WireOrchestrationV2RunAttempt;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "node.updated";
      readonly payload: WireOrchestrationV2ExecutionNode;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "subagent.updated";
      readonly payload: WireOrchestrationV2Subagent;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "wake-group.updated";
      readonly payload: {
        readonly parentRunId: string;
        readonly wakeGroup: string;
        readonly state: "settled_notice_owed" | "settled_delivered" | "disposed";
        readonly settledNoticeId?: string;
      };
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "delegated_task.paused";
      readonly payload: WireOrchestrationV2Subagent;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "provider-session.attached" | "provider-session.updated";
      readonly payload: WireOrchestrationV2ProviderSession;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "provider-session.detached";
      readonly payload: WireOrchestrationV2ProviderSessionDetached;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "provider-thread.updated";
      readonly payload: WireOrchestrationV2ProviderThread;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "provider-turn.updated";
      readonly payload: WireOrchestrationV2ProviderTurn;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "runtime-request.updated";
      readonly payload: WireOrchestrationV2RuntimeRequest;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "message.updated";
      readonly payload: WireOrchestrationV2ConversationMessage;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "turn-item.updated";
      readonly payload: WireOrchestrationV2TurnItem;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "plan.updated";
      readonly payload: WireOrchestrationV2PlanArtifact;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "checkpoint-scope.created";
      readonly payload: WireOrchestrationV2CheckpointScope;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "context-handoff.updated";
      readonly payload: WireOrchestrationV2ContextHandoff;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "context-transfer.created";
      readonly payload: WireOrchestrationV2ContextTransfer;
    })
  | (WireOrchestrationV2DomainEventBase & {
      readonly type: "context-transfer.updated";
      readonly payload: WireOrchestrationV2ContextTransfer;
    });

export interface WireOrchestrationV2ThreadSnapshotStreamItem {
  readonly kind: "snapshot";
  readonly snapshotSequence: number;
  readonly projection: WireOrchestrationV2ThreadProjection;
  readonly historyCursor?: string | null;
  readonly hasMoreHistory?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
  readonly turnItemsOmitLocalVisible?: true;
  readonly idTable?: true;
}

/**
 * Raw wire shape of a thread snapshot when `acceptCompactIds` is enabled (`ids` table present
 * and record `id`/`*Id`/`*Ids` fields hold numeric indices until expanded).
 */
export interface WireOrchestrationV2CompactedThreadSnapshotStreamItem {
  readonly kind: "snapshot";
  readonly snapshotSequence: number;
  readonly projection: Readonly<Record<string, unknown>>;
  readonly historyCursor?: string | null;
  readonly hasMoreHistory?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
  readonly turnItemsOmitLocalVisible?: true;
  readonly ids: WireRecordIdTable;
}

export interface WireOrchestrationV2ThreadEventStreamItem {
  readonly kind: "event";
  readonly sequence: number;
  readonly event: WireOrchestrationV2DomainEvent;
}

export interface WireOrchestrationV2UnknownThreadStreamItem {
  readonly kind: "unknown-event";
  readonly sequence: number;
  readonly eventType: string;
}

/** Forward-compatible raw turn item from a newer server before client filtering. */
export interface WireOrchestrationV2UnknownTurnItem extends WireOrchestrationV2TurnItemBase {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** Forward-compatible raw projected turn item wrapper containing an unknown future item. */
export interface WireOrchestrationV2RawProjectedTurnItem extends Omit<
  WireOrchestrationV2ProjectedTurnItem,
  "item"
> {
  readonly item: WireOrchestrationV2TurnItem | WireOrchestrationV2UnknownTurnItem;
}

/** Forward-compatible raw thread snapshot that may contain unknown future turn items. */
export interface WireOrchestrationV2RawThreadSnapshotStreamItem extends Omit<
  WireOrchestrationV2ThreadSnapshotStreamItem,
  "projection"
> {
  readonly projection: Omit<
    WireOrchestrationV2ThreadProjection,
    "turnItems" | "visibleTurnItems"
  > & {
    readonly turnItems: ReadonlyArray<
      WireOrchestrationV2TurnItem | WireOrchestrationV2UnknownTurnItem
    >;
    readonly visibleTurnItems?: ReadonlyArray<WireOrchestrationV2RawProjectedTurnItem>;
  };
}

/** Forward-compatible raw wire event emitted by a newer server before client filtering. */
export interface WireOrchestrationV2RawUnknownEventStreamItem {
  readonly kind: "event";
  readonly sequence: number;
  readonly event: {
    readonly type: string;
    readonly payload?: unknown;
    readonly [key: string]: unknown;
  };
}

export type WireOrchestrationV2ThreadStreamItem =
  | { readonly kind: "synchronized" }
  | WireOrchestrationV2ThreadSnapshotStreamItem
  | WireOrchestrationV2ThreadEventStreamItem
  | {
      readonly kind: "run-ledger";
      readonly runLedger: WireRunLedgerRollup;
      readonly waveRunLedgers: Readonly<Record<string, WireRunLedgerRollup>>;
    }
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

export interface WireOrchestrationV2ThreadHistoryPage {
  readonly snapshotSequence: number;
  readonly items: ReadonlyArray<WireOrchestrationV2ProjectedTurnItem>;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly subagents?: ReadonlyArray<WireOrchestrationV2Subagent>;
  readonly idTable?: true;
}

/** Raw wire shape of a history page when `compactIds=1` is requested (`ids` table present). */
export interface WireOrchestrationV2CompactedThreadHistoryPage {
  readonly snapshotSequence: number;
  readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
  readonly subagents?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly ids: WireRecordIdTable;
}

export interface WireThreadCreateCommand {
  readonly type: "thread.create";
  readonly createdBy: WireOrchestrationV2Actor;
  readonly creationSource: WireOrchestrationV2CreationSource;
  readonly commandId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly titleRenamed?: boolean;
  readonly modelSelection: WireModelSelection;
  readonly runtimeMode: WireRuntimeMode;
  readonly interactionMode: WireProviderInteractionMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly linkOrigin?: WireOrchestrationV2LinkOrigin;
  readonly delegatedFrom?: WireOrchestrationV2DelegatedFrom;
  readonly workflowRun?: WireOrchestrationV2WorkflowOrigin;
  readonly importedNativeThread?: {
    readonly ref: {
      readonly driver: string;
      readonly nativeId: string;
      readonly strength: "strong";
    };
    readonly metadata?: WireOrchestrationV2ProviderThreadNativeMetadata;
  };
  readonly initialMessage?: {
    readonly messageId: string;
    readonly text: string;
    readonly attachments: ReadonlyArray<WireSendableChatAttachment>;
    readonly context?: WireOrchestrationMessageContext;
    readonly titleSeed?: string;
    readonly scheduledTaskId?: string;
    readonly senderThreadId?: string;
    readonly outputSchema?: WireJsonObject;
    readonly workspaceStrategy?: WireOrchestrationV2ThreadLaunchWorkspaceStrategy;
    readonly suppressedRosterIds?: ReadonlyArray<string>;
  };
}

export type WireMessageDispatchMode =
  | {
      readonly type: "defer_start";
      readonly workspaceStrategy?: WireOrchestrationV2ThreadLaunchWorkspaceStrategy;
    }
  | { readonly type: "steer_active"; readonly targetRunId: string }
  | { readonly type: "restart_active"; readonly targetRunId: string }
  | { readonly type: "queue_after_active" }
  | { readonly type: "start_immediately" };

export interface WirePublicMessageDispatchCommand {
  readonly suppressedRosterIds?: ReadonlyArray<string>;
  readonly type: "message.dispatch";
  readonly notification?: WireOrchestrationV2Notification;
  readonly createdBy: WireOrchestrationV2Actor;
  readonly creationSource: WireOrchestrationV2CreationSource;
  readonly scheduledTaskId?: string;
  readonly senderThreadId?: string;
  readonly linkedSender?: WireOrchestrationV2LinkedSender;
  readonly idleCompaction?: WireOrchestrationV2IdleCompaction;
  readonly freshContext?: boolean;
  readonly outputSchema?: WireJsonObject;
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly context?: WireOrchestrationMessageContext;
  readonly attachments: ReadonlyArray<WireSendableChatAttachment>;
  readonly titleSeed?: string;
  readonly modelSelection?: WireModelSelection;
  readonly sourcePlanRef?: { readonly threadId: string; readonly planId: string };
  readonly restartContinuationOfRunId?: string;
  readonly usageLimitContinuationOfRunId?: string;
  readonly manualContinuationOfRunId?: string;
  readonly steerFollowUpOfRunId?: string;
  readonly steerFollowUpAfterRunOrdinal?: number;
  readonly usageLimitRecoveryRequestId?: string;
  readonly deliveryIntent?: "auto" | "steer" | "restart";
  readonly explicitQueue?: true;
  readonly delegatedCompletion?: {
    readonly parentRunId: string;
    readonly generation: number;
    readonly taskIds: ReadonlyArray<string>;
    readonly waveNoticeId?: string;
  };
  readonly dispatchMode: WireMessageDispatchMode;
}

export interface WireRunInterruptCommand {
  readonly type: "run.interrupt";
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly reason?: string;
  readonly holdQueue?: boolean;
}

export interface WireRuntimeRequestRespondCommand {
  readonly type: "runtime-request.respond";
  readonly commandId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly decision?: WireProviderApprovalDecision;
  readonly feedback?: string;
  readonly answers?: WireProviderUserInputAnswers;
  readonly attachmentsByQuestionId?: WireUserInputAttachments;
}

export interface WireThreadUserInputDismissCommand {
  readonly type: "thread.user-input.dismiss";
  readonly commandId: string;
  readonly threadId: string;
  readonly requestId: string;
}

export interface WireThreadMetadataUpdateCommand {
  readonly type: "thread.metadata.update";
  readonly commandId: string;
  readonly threadId: string;
  readonly title?: string;
  readonly regenerateTitle?: boolean;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly expectedWorktreePath?: string | null;
  readonly expectedBranch?: string | null;
  readonly continuation?: { readonly messageId: string; readonly text: string };
  readonly expectedEmpty?: boolean;
  readonly limitRecovery?: WireOrchestrationV2LimitRecoveryUpdate | null;
  readonly linkedPullRequest?: WireThreadLinkedPullRequest | null;
}

export interface WireThreadPinCommand {
  readonly type: "thread.pin";
  readonly commandId: string;
  readonly threadId: string;
  readonly orderKey?: string;
}

export interface WireThreadUnpinCommand {
  readonly type: "thread.unpin";
  readonly commandId: string;
  readonly threadId: string;
}

export interface WireThreadPinReorderCommand {
  readonly type: "thread.pin.reorder";
  readonly commandId: string;
  readonly threadId: string;
  readonly orderKey: string;
}

export interface WireThreadActiveReorderCommand {
  readonly type: "thread.active.reorder";
  readonly commandId: string;
  readonly threadId: string;
  readonly orderKey: string;
}

export interface WireThreadSettleCommand {
  readonly type: "thread.settle";
  readonly commandId: string;
  readonly threadId: string;
  readonly expectedLatestRunId?: string;
  readonly settledAt?: WireIsoDateTime;
}

export interface WireThreadUnsettleCommand {
  readonly type: "thread.unsettle";
  readonly commandId: string;
  readonly threadId: string;
  readonly reason: "user";
  readonly restoreUnsettledAt?: WireIsoDateTime | null;
}

export interface WireThreadSnoozeCommand {
  readonly type: "thread.snooze";
  readonly commandId: string;
  readonly threadId: string;
  readonly snoozedUntil: WireIsoDateTime;
}

export interface WireThreadUnsnoozeCommand {
  readonly type: "thread.unsnooze";
  readonly commandId: string;
  readonly threadId: string;
  readonly reason: "user";
}

export interface WireThreadAutoSettleSetCommand {
  readonly type: "thread.auto-settle.set";
  readonly commandId: string;
  readonly threadId: string;
  readonly enabled: boolean;
}

export interface WireThreadDeleteCommand {
  readonly type: "thread.delete";
  readonly commandId: string;
  readonly threadId: string;
  readonly onlyIfUnused?: boolean;
}

export interface WireThreadForkCommand {
  readonly type: "thread.fork";
  readonly createdBy: WireOrchestrationV2Actor;
  readonly creationSource: WireOrchestrationV2CreationSource;
  readonly commandId: string;
  readonly sourceThreadId: string;
  readonly targetThreadId: string;
  readonly sourcePoint: WireOrchestrationV2ThreadForkSourcePoint;
  readonly title?: string;
  readonly sideChat?: boolean;
  readonly createdAt?: WireIsoDateTime;
}

export interface WireThreadModelSelectionSetCommand {
  readonly type: "thread.model-selection.set";
  readonly commandId: string;
  readonly threadId: string;
  readonly modelSelection: WireModelSelection;
}

export interface WireProviderSwitchCommand {
  readonly type: "provider.switch";
  readonly commandId: string;
  readonly threadId: string;
  readonly modelSelection: WireModelSelection;
}

export interface WireThreadRuntimeModeSetCommand {
  readonly type: "thread.runtime-mode.set";
  readonly commandId: string;
  readonly threadId: string;
  readonly runtimeMode: WireRuntimeMode;
}

export interface WireThreadInteractionModeSetCommand {
  readonly type: "thread.interaction-mode.set";
  readonly commandId: string;
  readonly threadId: string;
  readonly interactionMode: WireProviderInteractionMode;
}

export interface WireThreadVisitCommand {
  readonly type: "thread.visit";
  readonly commandId: string;
  readonly threadId: string;
  readonly visitedAt: WireIsoDateTime;
  readonly opened?: boolean;
  readonly searchQuery?: string;
}

export interface WireDelegatedTaskResumeCommand {
  readonly type: "thread.delegatedTask.resume";
  readonly commandId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly expectedSourceRunId: string;
  readonly prompt?: string;
}

export interface WireSubagentStopCommand {
  readonly type: "subagent.stop";
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly subagentId: string;
}

export interface WireQueuedRunStartCommand {
  readonly type: "queued-run.start";
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
}

export interface WireQueuedRunReorderCommand {
  readonly type: "queued-run.reorder";
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly beforeRunId: string | null;
}

export interface WireQueuedRunCancelCommand {
  readonly type: "queued-run.cancel";
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
}

export interface WireQueuedRunEditCommand {
  readonly suppressedRosterIds?: ReadonlyArray<string>;
  readonly type: "queued-run.edit";
  readonly modelSelection?: WireModelSelection;
  readonly context?: WireOrchestrationMessageContext;
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<WireSendableChatAttachment>;
}

export interface WireQueuedMessagePromoteToSteerCommand {
  readonly type: "queued-message.promote-to-steer";
  readonly commandId: string;
  readonly threadId: string;
  readonly queuedRunId: string;
  readonly targetRunId: string;
}

export interface WireQueueResumeCommand {
  readonly type: "queue.resume";
  readonly commandId: string;
  readonly threadId: string;
}

export interface WirePreparedRunRetryCommand {
  readonly suppressedRosterIds?: ReadonlyArray<string>;
  readonly type: "prepared-run.retry";
  readonly commandId: string;
  readonly threadId: string;
  readonly runId: string;
}

/** Browser-callable command allowlist for `orchestration.dispatchCommand`. */
export type WirePublicOrchestrationV2Command =
  | WireThreadCreateCommand
  | WirePublicMessageDispatchCommand
  | WireRunInterruptCommand
  | WireRuntimeRequestRespondCommand
  | WireThreadUserInputDismissCommand
  | WireThreadMetadataUpdateCommand
  | WireThreadPinCommand
  | WireThreadUnpinCommand
  | WireThreadPinReorderCommand
  | WireThreadActiveReorderCommand
  | WireThreadSettleCommand
  | WireThreadUnsettleCommand
  | WireThreadSnoozeCommand
  | WireThreadUnsnoozeCommand
  | WireThreadAutoSettleSetCommand
  | WireThreadDeleteCommand
  | WireThreadForkCommand
  | WireThreadModelSelectionSetCommand
  | WireProviderSwitchCommand
  | WireThreadRuntimeModeSetCommand
  | WireThreadInteractionModeSetCommand
  | WireThreadVisitCommand
  | WireDelegatedTaskResumeCommand
  | WireSubagentStopCommand
  | {
      readonly type: "wave.stop";
      readonly commandId: string;
      readonly threadId: string;
      readonly waveId: string;
      readonly reason?: string;
    }
  | WireQueuedRunStartCommand
  | WireQueuedRunReorderCommand
  | WireQueuedRunCancelCommand
  | WireQueuedRunEditCommand
  | WireQueuedMessagePromoteToSteerCommand
  | WireQueueResumeCommand
  | WirePreparedRunRetryCommand;

export type WirePublicOrchestrationV2CommandType = WirePublicOrchestrationV2Command["type"];

export type WireServerProviderState = "ready" | "warning" | "error" | "disabled";
export type WireServerProviderAuthStatus = "authenticated" | "unauthenticated" | "unknown";
export type WireServerProviderAvailability = "available" | "unavailable";

export interface WireAcpRegistryUrlAuthAction {
  readonly elicitationId: string;
  readonly url: string;
  readonly message: string;
  readonly createdAt?: string;
  readonly expiresAt?: string;
}

export interface WireServerProviderAuth {
  readonly status: WireServerProviderAuthStatus;
  readonly type?: string;
  readonly label?: string;
  readonly email?: string;
  readonly action?: WireAcpRegistryUrlAuthAction;
  readonly canLogout?: boolean;
  readonly subscriptionSharing?: boolean;
  readonly profileId?: string;
  readonly workspaceId?: string;
  readonly endpoint?: string;
}

export interface WireServerProviderModel {
  readonly slug: string;
  readonly name: string;
  readonly shortName?: string;
  readonly subProvider?: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly badge?: "new";
  readonly isCustom: boolean;
  readonly isDefault?: boolean;
  readonly isLegacy?: boolean;
  readonly supportsTextGeneration?: boolean;
  readonly capabilities: WireModelCapabilities | null;
}

export interface WireServerProviderSubProvider {
  readonly name: string;
  readonly unavailableReason?: string;
}

export interface WireServerProviderUpdateRequiredModel {
  readonly slug: string;
  readonly name: string;
  readonly badge?: "new";
  readonly minVersion: string;
}

export interface WireServerProviderSlashCommand {
  readonly name: string;
  readonly description?: string;
  readonly input?: { readonly hint: string };
}

export interface WireServerProviderSkill {
  readonly name: string;
  readonly description?: string;
  readonly path: string;
  readonly scope?: string;
  readonly enabled: boolean;
  readonly displayName?: string;
  readonly shortDescription?: string;
  readonly userInvocationOnly?: boolean;
  readonly userInvocable?: boolean;
}

export interface WireServerProviderWorkspaceSnapshot {
  readonly cwd: string;
  readonly checkedAt: WireIsoDateTime;
  readonly slashCommands: ReadonlyArray<WireServerProviderSlashCommand>;
  readonly slashCommandsPending?: boolean;
  readonly skills: ReadonlyArray<WireServerProviderSkill>;
  readonly optionDescriptors?: ReadonlyArray<WireProviderOptionDescriptor>;
  readonly models?: ReadonlyArray<WireServerProviderModel>;
  readonly modelsPending?: boolean;
}

export interface WireServerProviderUsageWindow {
  readonly id: string;
  readonly kind: "session" | "weekly" | "monthly" | "other";
  readonly label: string;
  readonly modelIds?: ReadonlyArray<string>;
  readonly providerIds?: ReadonlyArray<string>;
  readonly usedPercent: number;
  readonly resetsAt?: WireIsoDateTime;
  readonly windowDurationMins?: number;
}

export interface WireServerProviderResetCreditOption {
  readonly creditId: string;
  readonly label: string;
  readonly description: string;
  readonly availableCount: number;
  readonly expiresAt?: WireIsoDateTime;
}

export interface WireServerProviderResetCredits {
  readonly availableCount: number;
  readonly nextExpiresAt?: WireIsoDateTime;
  readonly nextCreditId?: string;
  readonly options?: ReadonlyArray<WireServerProviderResetCreditOption>;
}

export interface WireServerProviderUsageLimits {
  readonly checkedAt: WireIsoDateTime;
  readonly windows: ReadonlyArray<WireServerProviderUsageWindow>;
  readonly zeroSpendCap?: boolean;
  readonly credentialFingerprint?: string;
  readonly lastProbeFailed?: true;
  readonly resetCredits?: WireServerProviderResetCredits;
  readonly externalUsage?: { readonly label: string; readonly url: string };
  readonly unavailable?: {
    readonly reason: "unsupported" | "probeFailed";
    readonly message?: string;
  };
}

export interface WireUsageLimitSourceAccount {
  readonly id: string;
  readonly driver: string;
  readonly email?: string;
  readonly plan?: string;
  readonly workspaceId?: string;
  readonly models?: ReadonlyArray<string>;
  readonly usageLimits: WireServerProviderUsageLimits;
}

export interface WireHttpQuotaAccount {
  readonly id: string;
  readonly label: string;
  readonly providerInstanceId?: string;
  readonly windows: ReadonlyArray<{
    readonly id: string;
    readonly kind: "session" | "weekly" | "monthly" | "other";
    readonly label: string;
    readonly usedPercent: number;
    readonly resetsAt?: WireIsoDateTime;
  }>;
}

export interface WireUsageLimitSourceSnapshot {
  readonly id: string;
  readonly kind: "cliproxy" | "http";
  readonly label: string;
  readonly origin?: string;
  readonly endpoint?: string;
  readonly checkedAt: WireIsoDateTime;
  readonly accounts: ReadonlyArray<WireUsageLimitSourceAccount>;
  readonly quotaAccounts?: ReadonlyArray<WireHttpQuotaAccount>;
  readonly error?: string;
}

export type WireServerProviderCompatibilityStatus =
  | "unknown"
  | "supported"
  | "graceful"
  | "unsupported"
  | "broken";

export interface WireServerProviderCompatibilityAdvisory {
  readonly status: WireServerProviderCompatibilityStatus;
  readonly latestVersionStatus?: WireServerProviderCompatibilityStatus;
  readonly message: string | null;
  readonly recommendedVersion: string | null;
  readonly recommendedRange: string | null;
}

export interface WireServerProviderVersionAdvisory {
  readonly status: "unknown" | "current" | "behind_latest";
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
  readonly updateCommand: string | null;
  readonly canUpdate: boolean;
  readonly canInstallVersion?: boolean;
  readonly checkedAt: WireIsoDateTime | null;
  readonly message: string | null;
}

export interface WireServerProviderUpdateState {
  readonly status: "idle" | "queued" | "running" | "succeeded" | "failed" | "unchanged";
  readonly startedAt: WireIsoDateTime | null;
  readonly finishedAt: WireIsoDateTime | null;
  readonly message: string | null;
  readonly output: string | null;
}

/** Exact JSON wire shape of `ServerProvider`. */
export interface WireProviderStatus {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string;
  readonly accentColor?: string;
  readonly iconUrl?: string;
  readonly badgeLabel?: string;
  readonly continuation?: { readonly groupKey: string };
  readonly showInteractionModeToggle?: boolean;
  readonly reportsContextWindow?: boolean;
  readonly supportedRuntimeModes?: ReadonlyArray<WireRuntimeMode>;
  readonly supportsConversationRollback?: boolean;
  readonly supportsTextGeneration?: boolean;
  readonly setup?: {
    readonly canAuthenticate: boolean;
    readonly canInstall: boolean;
    readonly documentationUrl?: string;
  };
  readonly nativeSessions?: {
    readonly canList: boolean;
    readonly canLoad: boolean;
    readonly canResume: boolean;
    readonly canDelete?: boolean;
  };
  readonly configurableProviders?: boolean;
  readonly runtimePaths?: {
    readonly homePath: string;
    readonly shadowHomePath: string | null;
  };
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly version: string | null;
  readonly installedVersion?: string | null;
  readonly status: WireServerProviderState;
  readonly auth: WireServerProviderAuth;
  readonly checkedAt: WireIsoDateTime;
  readonly message?: string;
  readonly modelRefreshError?: string;
  readonly availability?: WireServerProviderAvailability;
  readonly unavailableReason?: string;
  readonly models: ReadonlyArray<WireServerProviderModel>;
  readonly subProviders?: ReadonlyArray<WireServerProviderSubProvider>;
  readonly modelsRetained?: boolean;
  readonly modelsIncomplete?: boolean;
  readonly updateRequiredModels?: ReadonlyArray<WireServerProviderUpdateRequiredModel>;
  readonly slashCommands: ReadonlyArray<WireServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<WireServerProviderSkill>;
  readonly workspaceSnapshots?: ReadonlyArray<WireServerProviderWorkspaceSnapshot>;
  readonly workspaceRescannedAt?: WireIsoDateTime;
  readonly usageLimits?: WireServerProviderUsageLimits;
  readonly versionAdvisory?: WireServerProviderVersionAdvisory;
  readonly compatibilityAdvisory?: WireServerProviderCompatibilityAdvisory;
  readonly updateState?: WireServerProviderUpdateState;
  readonly catalogDigest?: string;
  readonly loadedCatalogDigest?: string;
}

/** Exact JSON wire shape of `ServerProviderDelta` (unchanged lists omitted). */
export interface WireProviderStatusDelta extends Omit<
  WireProviderStatus,
  "models" | "slashCommands" | "skills"
> {
  readonly models?: ReadonlyArray<WireServerProviderModel>;
  readonly slashCommands?: ReadonlyArray<WireServerProviderSlashCommand>;
  readonly skills?: ReadonlyArray<WireServerProviderSkill>;
}

export interface WireServerRefreshProvidersInput {
  readonly instanceId?: string;
  readonly cwd?: string;
  readonly fresh?: boolean;
  readonly refreshModels?: boolean;
  readonly modelCatalogOnly?: boolean;
  readonly reloadSecrets?: boolean;
  readonly workspaceSnapshotsOnDemand?: boolean;
  readonly usageLimitsCommand?: boolean;
  readonly providerCatalogsOnDemand?: boolean;
  readonly omitProviders?: boolean;
  readonly machineCatalog?: boolean;
}

export interface WireServerProviderUpdatedPayload {
  readonly modelRefreshErrors?: Readonly<Record<string, string>>;
  readonly providers: ReadonlyArray<WireProviderStatus>;
}

export interface WireSubscribeServerConfigInput {
  readonly usageLimitsCommand?: boolean;
  readonly workspaceSnapshotsOnDemand?: boolean;
  readonly providerCatalogsOnDemand?: boolean;
  readonly providerCatalogDigests?: boolean;
  readonly providerStatusDeltas?: boolean;
}

export type WireServerConfigIssue =
  | { readonly kind: "keybindings.malformed-config"; readonly message: string }
  | {
      readonly kind: "keybindings.invalid-entry";
      readonly message: string;
      readonly index: number;
    };

export interface WireKeybindingShortcut {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly modKey: boolean;
}

export type WireKeybindingWhenNode =
  | { readonly type: "identifier"; readonly name: string }
  | { readonly type: "not"; readonly node: WireKeybindingWhenNode }
  | {
      readonly type: "and";
      readonly left: WireKeybindingWhenNode;
      readonly right: WireKeybindingWhenNode;
    }
  | {
      readonly type: "or";
      readonly left: WireKeybindingWhenNode;
      readonly right: WireKeybindingWhenNode;
    };

export interface WireResolvedKeybindingRule {
  readonly command: string;
  readonly shortcut: WireKeybindingShortcut;
  readonly whenAst?: WireKeybindingWhenNode;
}

export type WireEnvironmentMachineKind =
  | "server"
  | "cloud"
  | "linux"
  | "desktop"
  | "laptop"
  | "mac-mini"
  | "mac-studio";

export interface WireExecutionEnvironmentPlatform {
  readonly os: "darwin" | "linux" | "windows" | "unknown";
  readonly arch: "arm64" | "x64" | "other";
  readonly machine?: WireEnvironmentMachineKind;
}

export type WireServerInstallation =
  | { readonly kind: "npx" | "pnpm-dlx" | "bunx" }
  | { readonly kind: "npm-global"; readonly prefix: string }
  | { readonly kind: "t3-launcher"; readonly launcher: string; readonly baseDir: string };

export interface WireExecutionEnvironmentCapabilities {
  readonly repositoryIdentity: boolean;
  readonly connectionProbe?: boolean;
  readonly accessTokenRenewal?: boolean;
  readonly attachmentUploads?: boolean;
  readonly questionAttachments?: boolean;
  readonly fileAttachments?: { readonly maxUploadBytes: number };
  readonly pullRequests?: boolean;
  readonly pullRequestChecks?: boolean;
  readonly issues?: boolean;
  readonly sideChats?: boolean;
  readonly vcsBranchStatus?: boolean;
  readonly inlineMessageContext?: boolean;
  readonly requiredWorktreeBootstrap?: boolean;
  readonly threadSettlement?: boolean;
  readonly threadAutoSettlement?: boolean;
  readonly storageCleanup?: boolean;
  readonly storageCleanupRun?: boolean;
  readonly databaseStorage?: boolean;
  readonly otlpEndpointCheck?: boolean;
  readonly secretSourceCheck?: boolean;
  readonly projectWorktreeCleanup?: boolean;
  readonly settledWorktreeCleanup?: boolean;
  readonly worktreesDirectory?: boolean;
  readonly fastWorktreeCheckout?: boolean;
  readonly threadAutoSettlementScope?: boolean;
  readonly threadRestartContinuation?: boolean;
  readonly projectSettingsOverrides?: boolean;
  readonly projectProviderInstanceOverrides?: boolean;
  readonly threadSnooze?: boolean;
  readonly threadForceStop?: boolean;
  readonly environmentThemes?: boolean;
  readonly usageLimitSources?: boolean;
  readonly providerWorkspaceSnapshotsOnDemand?: boolean;
  readonly modelCatalogRefresh?: boolean;
  readonly usagePriceOverrides?: boolean;
  readonly usageModelAliases?: boolean;
  readonly threadPinning?: boolean;
  readonly threadPinReorder?: boolean;
  readonly threadActiveReorder?: boolean;
  readonly threadAutoSettleOptOut?: boolean;
  readonly threadProjectFromScratch?: boolean;
  readonly threadTitleRegeneration?: boolean;
  readonly threadVisitedTracking?: boolean;
  readonly threadPullRequestLinking?: boolean;
  readonly serverResolvedCommandContext?: boolean;
  readonly threadStop?: boolean;
  readonly localServerStop?: boolean;
  readonly previewTunnelSetting?: boolean;
  readonly threadPullRequests?: boolean;
  readonly threadPullRequestWatch?: boolean;
  readonly pullRequestStackActions?: boolean;
  readonly serverSelfUpdate?: "boot-service" | "respawn" | "desktop-managed";
  readonly npmReleaseLookup?: boolean;
  readonly serverInstallation?: WireServerInstallation;
  readonly serverSelfUpdateProgress?: boolean;
  readonly serverUpdateStaging?: boolean;
  readonly serverUpdateThreadContinuation?: boolean;
  readonly agentActivityPublishing?: boolean;
  readonly projectCloneTracking?: boolean;
  readonly projectOrganization?: boolean;
  readonly ignoredFileListing?: boolean;
  readonly ignoredFileSearch?: boolean;
  readonly environmentIcon?: boolean;
  readonly desktopAppUpdate?: boolean;
  readonly desktopAppChannelSwitch?: boolean;
  readonly commandOutputStreaming?: boolean;
  readonly serverBrowser?: boolean;
  readonly peerLinks?: boolean;
  readonly mcpModeLimitHeader?: boolean;
  readonly linkFence?: boolean;
  readonly linkThreadStream?: boolean;
  readonly linkClientPairing?: boolean;
  readonly linkPairingForLink?: boolean;
  readonly mcpApprovalCodes?: boolean;
  readonly peerLinkPairingCodes?: boolean;
  readonly mcpHostedApproval?: boolean;
  readonly triage?: boolean;
  readonly oneTimeSchedules?: boolean;
  readonly freshContext?: boolean;
  readonly scheduledTaskThreadModes?: boolean;
  readonly voiceTranscription?: boolean;
  readonly cloudVoiceTranscription?: boolean;
  readonly shellThreadFamilies?: boolean;
  readonly shellOlderSettled?: boolean;
  readonly linkedThreadRefreshes?: boolean;
  readonly agentFeedback?: boolean;
  readonly issueLinkedThreads?: boolean;
  readonly issueTrackerAccounts?: boolean;
}

export interface WireExecutionEnvironmentDescriptor {
  readonly environmentId: string;
  readonly label: string;
  readonly platform: WireExecutionEnvironmentPlatform;
  readonly serverVersion: string;
  readonly orchestrationProtocolVersion?: number;
  readonly databaseMigration?: number;
  readonly capabilities: WireExecutionEnvironmentCapabilities;
}

export interface WireServerAuthDescriptor {
  readonly policy:
    | "desktop-managed-local"
    | "loopback-browser"
    | "remote-reachable"
    | "unsafe-no-auth";
  readonly bootstrapMethods: ReadonlyArray<"desktop-bootstrap" | "one-time-token">;
  readonly sessionMethods: ReadonlyArray<
    "browser-session-cookie" | "bearer-access-token" | "dpop-access-token"
  >;
  readonly sessionCookieName: string;
  readonly serverUpdateScope?: "environment:maintain";
}

export interface WireServerObservability {
  readonly logsDirectoryPath: string;
  readonly localTracingEnabled: boolean;
  readonly otlpTracesUrl?: string;
  readonly otlpTracesSource?: "environment" | "bootstrap" | "settings";
  readonly otlpTracesVariable?: string;
  readonly otlpTracesEnabled: boolean;
  readonly otlpMetricsUrl?: string;
  readonly otlpMetricsSource?: "environment" | "bootstrap" | "settings";
  readonly otlpMetricsVariable?: string;
  readonly otlpMetricsEnabled: boolean;
  readonly otlpLogsUrl?: string;
  readonly otlpLogsSource?: "environment" | "bootstrap" | "settings";
  readonly otlpLogsVariable?: string;
  readonly otlpLogsEnabled: boolean;
  readonly relayTracingAllowed?: boolean;
}

export interface WireServerEventLoopStall {
  readonly detectedAt: WireIsoDateTime;
  readonly durationMs: number;
  readonly loadAverage?: number;
  readonly cpuCount: number;
}

export interface WireEnvironmentTheme {
  readonly id: string;
  readonly version?: 1;
  readonly name: string;
  readonly appearance: "light" | "dark";
  readonly canvas?: string;
  readonly accent?: string;
  readonly colors?: Readonly<Record<string, string>>;
  readonly variants?: {
    readonly light?: Readonly<Record<string, string>>;
    readonly dark?: Readonly<Record<string, string>>;
  };
  readonly css?: string;
  readonly background?: string;
}

export interface WireManagedPolicySummary {
  readonly organization: string;
  readonly supportUrl?: string;
  readonly lockedSettings: ReadonlyArray<string>;
  readonly limits?: {
    readonly maxRuntimeMode?: WireRuntimeMode;
    readonly clients?: ReadonlyArray<"desktop" | "local-browser" | "remote">;
    readonly connect?: boolean;
    readonly webhookTasks?: boolean;
    readonly telemetry?: boolean;
    readonly browserCookieImport?: boolean;
    readonly previewTunnel?: boolean;
    readonly worktreeLayoutCommands?: boolean;
    readonly providers?: {
      readonly allowedDrivers?: ReadonlyArray<string>;
      readonly lockedInstanceFields?: Readonly<Record<string, ReadonlyArray<string>>>;
    };
    readonly updates?: { readonly mode: "auto" | "off"; readonly allowNightly?: boolean };
  };
}

export interface WireSecretReference {
  readonly provider: string;
  readonly reference: string;
}

export type WireSettingsSecretValue = string | WireSecretReference;

export interface WireProviderInstanceEnvironmentVariable {
  readonly name: string;
  readonly value?: string;
  readonly sensitive?: boolean;
  readonly valueRedacted?: boolean;
  readonly secret?: WireSecretReference;
}

export interface WireProviderInstanceConfig {
  readonly driver: string;
  readonly displayName?: string;
  readonly accentColor?: string;
  readonly environment?: ReadonlyArray<WireProviderInstanceEnvironmentVariable>;
  readonly enabled?: boolean;
  readonly config?: unknown;
}

export type WireProviderInstanceMutation =
  | {
      readonly operation: "create";
      readonly instanceId: string;
      readonly instance: WireProviderInstanceConfig;
    }
  | {
      readonly operation: "upsert";
      readonly instanceId: string;
      readonly instance: WireProviderInstanceConfig;
    }
  | {
      readonly operation: "remove";
      readonly instanceId: string;
    };

export interface WireModelFavorite {
  readonly provider: string;
  readonly model: string;
}

export type WireProviderModelPreferences = Readonly<
  Record<
    string,
    {
      readonly hiddenModels: ReadonlyArray<string>;
      readonly modelOrder: ReadonlyArray<string>;
    }
  >
>;

export type WireSnoozePresetDay =
  | "today"
  | "tomorrow"
  | "monday"
  | "tuesday"
  | "wednesday"
  | "thursday"
  | "friday"
  | "saturday"
  | "sunday";

export type WireSnoozePresetSetting =
  | { readonly kind: "after"; readonly minutes: number }
  | { readonly kind: "at"; readonly day: WireSnoozePresetDay; readonly time: string };

export type WireWorktreeKeepWhen = "any-local-files" | "uncommitted-changes" | "tracked-changes";

export interface WireWorktreeCleanupRules {
  readonly worktreeKeepWhen: WireWorktreeKeepWhen;
  readonly worktreeAfterDays: number | null;
  readonly worktreeSettledAfterDays: number | null;
  readonly worktreeOnMerge: boolean;
  readonly worktreeOnDelete: boolean;
  readonly worktreeUnchanged: boolean;
}

export type WireWorktreeCleanup =
  | null
  | { readonly mode: "off" }
  | { readonly mode: "custom"; readonly rules: WireWorktreeCleanupRules };

export interface WireStorageCleanupSettings extends WireWorktreeCleanupRules {
  readonly browserArtifactsAfterDays: number | null;
  readonly logsAfterDays: number | null;
}

export interface WireSourceControlWritingStyleSettings {
  readonly mode: "repo_conventions" | "conventional_commits" | "custom";
  readonly customInstructions: string;
  readonly followChangeRequestTemplates: boolean;
}

export interface WireBackgroundActivityOverrides {
  readonly automaticGitFetchInterval?: number;
  readonly providerHealthRefreshInterval?: number;
  readonly hostPowerMonitorActiveInterval?: number;
  readonly hostPowerMonitorIdleInterval?: number;
  readonly pauseWhenHostLocked?: boolean;
  readonly pauseWhenHostLowPower?: boolean;
  readonly pauseWhenClientLowPower?: boolean;
  readonly pauseWhenOnBattery?: boolean;
}

export interface WireBackgroundActivitySettings {
  readonly schemaVersion: 1;
  readonly profile: "balanced" | "performance" | "battery-saver" | "custom";
  readonly baseProfile?: "balanced" | "performance" | "battery-saver";
  readonly overrides: WireBackgroundActivityOverrides;
}

export interface WireProjectSettingsOverrides {
  readonly verifyGates?: ReadonlyArray<WireApprovedVerifyGate>;
  readonly worktreeCleanup?: WireWorktreeCleanup;
  readonly defaultModelSelection?: WireModelSelection | null;
  readonly defaultRuntimeMode?: WireRuntimeMode;
  readonly defaultInteractionMode?: WireProviderInteractionMode;
  readonly defaultThreadEnvMode?: WireThreadEnvMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly worktreeSubmodules?: WireWorktreeSubmodules;
  readonly defaultAutoPull?: boolean;
  readonly defaultProjectScripts?: ReadonlyArray<WireProjectScript>;
  readonly enableAgentBrowserAccess?: boolean;
  readonly enableAgentDeviceAccess?: boolean;
  readonly textGenerationModelSelection?: WireModelSelection;
  readonly threadTitleInstructions?: string;
  readonly sourceControlWriterModelSelection?: WireModelSelection | null;
  readonly reviewGuideModelSelection?: WireModelSelection | null;
  readonly reviewGuideInstructions?: string;
  readonly sourceControlWritingStyle?: WireSourceControlWritingStyleSettings | string;
  readonly removeAgentCreditsOnMerge?: boolean;
  readonly branchNamingMode?: "static" | "semantic" | "custom";
  readonly branchNamePrefix?: string;
  readonly branchNameInstructions?: string;
  readonly pullRequestMergeMethod?: WirePullRequestMergeMethod | null;
  readonly sidebarAutoSettleOnMerge?: boolean;
  readonly sidebarAutoSettleAfterDays?: number | null;
  readonly sidebarAutoSettleKeepPullRequests?: boolean;
  readonly continueThreadsAfterServerUpdate?: boolean;
  readonly responseStreamingMode?: "turn" | "paragraph";
  readonly providerInstances?: Readonly<Record<string, { readonly enabled?: boolean }>>;
  readonly [key: string]: unknown;
}

export interface WireUsageModelPriceOverride {
  readonly inputCostPerMillionTokens: number;
  readonly outputCostPerMillionTokens: number;
  readonly cacheReadCostPerMillionTokens?: number;
  readonly cacheWriteCostPerMillionTokens?: number;
}

export interface WireUsageModelFilter {
  readonly include?: ReadonlyArray<{ readonly provider?: string; readonly model: string }>;
  readonly exclude?: ReadonlyArray<{ readonly provider?: string; readonly model: string }>;
}

export interface WireTextGeneratorConfig {
  readonly kind: "openaiCompatible" | "anthropic";
  readonly label?: string;
  readonly baseUrl: string;
  readonly apiKey: WireSettingsSecretValue;
  readonly enabled: boolean;
}

export interface WireSecretProviderConfig {
  readonly kind: string;
  readonly label: string;
  readonly config?: unknown;
}

/** Exact JSON wire shape of `ServerSettings` (durations as ms numbers; null `defaultThreadEnvMode` omitted). */
export interface WireTeamRosterSeat {
  readonly outputSchema?: WireJsonObject;
  readonly id: string;
  readonly label?: string;
  readonly count?: number;
  readonly target?: {
    readonly providerInstanceId?: string;
    readonly driverKind?: string;
    readonly model?: string;
    readonly options?: ReadonlyArray<WireProviderOptionSelection>;
  };
  readonly runtimeMode?: "inherit" | WireServerSettings["defaultRuntimeMode"];
  readonly interactionMode?: "inherit" | "default" | "plan";
  readonly isolation?: "shared" | "worktree";
  readonly briefTemplate?: string;
}

export interface WireTeamRoster {
  readonly id: string;
  readonly name: string;
  readonly keywords: ReadonlyArray<string>;
  readonly seats: ReadonlyArray<WireTeamRosterSeat>;
  readonly maxParallel?: number;
  readonly wakePolicy?: WireWaveWakePolicy;
}

type WireQuotaFailoverMode = "manual" | "same-driver" | "cross-provider";
type WireQuotaFailoverChain = ReadonlyArray<WireModelSelection>;
type WireQuotaFailoverChains = Readonly<
  Record<
    string,
    ReadonlyArray<
      | WireModelSelection
      | (Omit<WireModelSelection, "instanceId"> & {
          readonly poolId: string;
        })
    >
  >
>;
type WireQuotaAccountPools = Readonly<Record<string, readonly string[]>>;

export interface WireServerSettings {
  readonly teamRosters?: ReadonlyArray<WireTeamRoster>;
  readonly favorites: ReadonlyArray<WireModelFavorite> | null;
  readonly providerModelPreferences: WireProviderModelPreferences | null;
  readonly worktreeCleanup: WireWorktreeCleanup;
  readonly storageCleanup: WireStorageCleanupSettings;
  readonly worktreesDirectory: string;
  readonly fastWorktreeCheckout: boolean;
  readonly previousWorktreesDirectories: ReadonlyArray<string>;
  readonly responseStreamingMode: "turn" | "paragraph";
  readonly agentFeedback: { readonly mode: "off" | "on-request" | "auto" };
  readonly enableProviderUpdateChecks: boolean;
  readonly continueThreadsAfterServerUpdate: boolean;
  readonly keepAwakeWhileAgentsWork: boolean;
  readonly requireConnectDeviceApproval: boolean;
  readonly enableAgentBrowserAccess: boolean;
  readonly enablePreviewTunnel: boolean;
  readonly projectAgentBrowserAccessOverrides: Readonly<Record<string, boolean>>;
  readonly defaultAutoPull: boolean;
  readonly defaultProjectScripts: ReadonlyArray<WireProjectScript>;
  readonly projectScriptOverrides: Readonly<
    Record<string, ReadonlyArray<WireProjectScript> | null>
  >;
  readonly projectAutoPullOverrides: Readonly<Record<string, boolean>>;
  readonly defaultModelSelection: WireModelSelection | null;
  readonly fallbackModelSelection: WireModelSelection | null;
  readonly quotaFailoverMode: WireQuotaFailoverMode;
  readonly quotaFailoverChain?: WireQuotaFailoverChain;
  readonly quotaFailoverChains: WireQuotaFailoverChains;
  readonly quotaAccountPools: WireQuotaAccountPools;
  readonly defaultRuntimeMode: WireRuntimeMode;
  readonly defaultInteractionMode?: WireProviderInteractionMode;
  readonly projectSettingsOverrides: Readonly<Record<string, WireProjectSettingsOverrides>>;
  readonly projectSettingsFolded: boolean;
  readonly enableAgentDeviceAccess: boolean;
  readonly enableDeviceSupport: boolean;
  readonly deviceOnboardingCompleted: boolean;
  readonly sidebarAutoSettleAfterDays: number | null;
  readonly compactIdleThreads: boolean | "onReturn" | "beforeCacheExpires" | "off";
  readonly idleCompaction?: "onReturn" | "beforeCacheExpires" | "off";
  readonly snoozeLimitedThreads: boolean;
  readonly waylandPresence?: boolean;
  readonly themePreference?: "obsidian" | "caelestia";
  readonly autoResumeLimitedThreads: boolean;
  readonly snoozePresets: ReadonlyArray<WireSnoozePresetSetting>;
  readonly hiddenThreadTags: ReadonlyArray<string>;
  readonly hideTaggedThreads: boolean;
  readonly guestSharingEnabled: boolean;
  readonly linkedEnvironmentsEnabled: boolean;
  readonly workflowsEnabled: boolean;
  readonly workflowSkippedRunsKept: number;
  readonly promptSuggestionsEnabled: boolean;
  readonly sidebarAutoSettleKeepPullRequests: boolean;
  readonly sidebarAutoSettleOnMerge: boolean;
  readonly backgroundActivity: WireBackgroundActivitySettings;
  readonly automaticGitFetchInterval: number;
  readonly providerHealthRefreshInterval: number;
  readonly backgroundActivityProfile: "balanced" | "performance" | "battery-saver";
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
  readonly defaultAppearance: "" | "light" | "dark" | "system";
  readonly defaultAppearanceSetAt: string;
  readonly environmentIcon: WireEnvironmentMachineKind | null;
  /** Encoded via `OmittedWhenNull`: absent when null, `"local" | "worktree"` when set. */
  readonly defaultThreadEnvMode?: WireThreadEnvMode | null;
  readonly newWorktreesStartFromOrigin: boolean;
  readonly worktreeSubmodules: WireWorktreeSubmodules | null;
  readonly addProjectBaseDirectory: string;
  readonly ghqCloneLayout: boolean;
  readonly textGenerationModelSelection: WireModelSelection;
  readonly threadTitleInstructions: string;
  readonly branchNamingMode: "static" | "semantic" | "custom";
  readonly branchNamePrefix: string;
  readonly branchNameInstructions: string;
  readonly removeAgentCreditsOnMerge: boolean;
  readonly sourceControlWritingStyle: WireSourceControlWritingStyleSettings | string;
  readonly sourceControlWriterModelSelection: WireModelSelection | null;
  readonly reviewGuidesEnabled: boolean;
  readonly reviewGuideModelSelection: WireModelSelection | null;
  readonly reviewGuideInstructions: string;
  readonly pullRequestMergeMethod: WirePullRequestMergeMethod | null;
  readonly providerInstances: Readonly<Record<string, WireProviderInstanceConfig>>;
  readonly observability: {
    readonly otlpTracesUrl: string;
    readonly otlpMetricsUrl: string;
    readonly otlpLogsUrl: string;
  };
  readonly sourceControlHosts: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly offeredSourceControlProviders: Readonly<Record<string, boolean>>;
  readonly textGenerators: Readonly<Record<string, WireTextGeneratorConfig>>;
  readonly secretProviders: Readonly<Record<string, WireSecretProviderConfig>>;
  readonly usageHistoryRetentionDays: number | "unlimited";
  readonly usagePriceOverrides: Readonly<Record<string, WireUsageModelPriceOverride>>;
  readonly usageModelAliases: Readonly<Record<string, string>>;
  readonly usageModelFilter?: WireUsageModelFilter;
}

export interface WireClientServerSettingsPatch {
  readonly teamRosters?: ReadonlyArray<WireTeamRoster>;
  readonly setModelFavorites?: ReadonlyArray<WireModelFavorite & { readonly favorite: boolean }>;
  readonly setModelsHidden?: ReadonlyArray<WireModelFavorite & { readonly hidden: boolean }>;
  readonly setProviderModelOrder?: {
    readonly provider: string;
    readonly modelOrder: ReadonlyArray<string>;
  };
  readonly favorites?: ReadonlyArray<WireModelFavorite>;
  readonly providerModelPreferences?: WireProviderModelPreferences;
  readonly migrateModelPreferences?: {
    readonly favorites?: ReadonlyArray<WireModelFavorite>;
    readonly providerModelPreferences?: WireProviderModelPreferences;
  };
  readonly worktreeCleanup?:
    | null
    | { readonly mode: "off" }
    | {
        readonly mode: "custom";
        readonly rules: {
          readonly worktreeKeepWhen?: WireWorktreeKeepWhen;
          readonly worktreeAfterDays?: number | null;
          readonly worktreeSettledAfterDays?: number | null;
          readonly worktreeOnMerge?: boolean;
          readonly worktreeOnDelete?: boolean;
          readonly worktreeUnchanged?: boolean;
        };
      };
  readonly storageCleanup?: {
    readonly worktreeKeepWhen?: WireWorktreeKeepWhen;
    readonly worktreeAfterDays?: number | null;
    readonly worktreeSettledAfterDays?: number | null;
    readonly worktreeOnMerge?: boolean;
    readonly worktreeOnDelete?: boolean;
    readonly worktreeUnchanged?: boolean;
    readonly browserArtifactsAfterDays?: number | null;
    readonly logsAfterDays?: number | null;
  };
  readonly worktreesDirectory?: string;
  readonly fastWorktreeCheckout?: boolean;
  readonly responseStreamingMode?: "turn" | "paragraph";
  readonly agentFeedback?: { readonly mode: "off" | "on-request" | "auto" };
  readonly enableProviderUpdateChecks?: boolean;
  readonly continueThreadsAfterServerUpdate?: boolean;
  readonly keepAwakeWhileAgentsWork?: boolean;
  readonly requireConnectDeviceApproval?: boolean;
  readonly enableAgentBrowserAccess?: boolean;
  readonly enablePreviewTunnel?: boolean;
  readonly projectAgentBrowserAccessOverrides?: Readonly<Record<string, boolean | null>>;
  readonly defaultAutoPull?: boolean;
  readonly defaultProjectScripts?: ReadonlyArray<WireProjectScript>;
  readonly projectScriptOverrides?: Readonly<
    Record<string, ReadonlyArray<WireProjectScript> | null>
  >;
  readonly projectAutoPullOverrides?: Readonly<Record<string, boolean | null>>;
  readonly defaultModelSelection?: WireModelSelection | null;
  readonly defaultRuntimeMode?: WireRuntimeMode;
  readonly defaultInteractionMode?: WireProviderInteractionMode;
  readonly fallbackModelSelection?: WireModelSelection | null;
  readonly quotaFailoverMode?: WireQuotaFailoverMode;
  readonly quotaFailoverChain?: WireQuotaFailoverChain;
  readonly quotaFailoverChains?: WireQuotaFailoverChains;
  readonly quotaAccountPools?: WireQuotaAccountPools;
  readonly projectSettingsOverrides?: Readonly<
    Record<
      string,
      | (WireProjectSettingsOverrides & {
          readonly sourceControlWritingStyle?: WireSourceControlWritingStyleSettings;
        })
      | null
    >
  >;
  readonly enableAgentDeviceAccess?: boolean;
  readonly enableDeviceSupport?: boolean;
  readonly deviceOnboardingCompleted?: boolean;
  readonly sidebarAutoSettleAfterDays?: number | null;
  readonly compactIdleThreads?: boolean | "onReturn" | "beforeCacheExpires" | "off";
  readonly idleCompaction?: "onReturn" | "beforeCacheExpires" | "off";
  readonly sidebarAutoSettleKeepPullRequests?: boolean;
  readonly sidebarAutoSettleOnMerge?: boolean;
  readonly waylandPresence?: boolean;
  readonly themePreference?: "obsidian" | "caelestia";
  readonly autoResumeLimitedThreads?: boolean;
  readonly snoozeLimitedThreads?: boolean;
  readonly snoozePresets?: ReadonlyArray<WireSnoozePresetSetting>;
  readonly hiddenThreadTags?: ReadonlyArray<string>;
  readonly hideTaggedThreads?: boolean;
  readonly guestSharingEnabled?: boolean;
  readonly linkedEnvironmentsEnabled?: boolean;
  readonly workflowsEnabled?: boolean;
  readonly workflowSkippedRunsKept?: number;
  readonly promptSuggestionsEnabled?: boolean;
  readonly backgroundActivity?: {
    readonly schemaVersion?: 1;
    readonly profile?: "balanced" | "performance" | "battery-saver" | "custom";
    readonly baseProfile?: "balanced" | "performance" | "battery-saver";
    readonly overrides?: WireBackgroundActivityOverrides;
  };
  readonly automaticGitFetchInterval?: number;
  readonly providerHealthRefreshInterval?: number;
  readonly backgroundActivityProfile?: "balanced" | "performance" | "battery-saver";
  readonly environmentIcon?: WireEnvironmentMachineKind | null;
  readonly defaultThreadEnvMode?: WireThreadEnvMode | null;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly worktreeSubmodules?: WireWorktreeSubmodules | null;
  readonly addProjectBaseDirectory?: string;
  readonly ghqCloneLayout?: boolean;
  readonly textGenerationModelSelection?: WireModelSelectionPatch;
  readonly threadTitleInstructions?: string;
  readonly branchNamingMode?: "static" | "semantic" | "custom";
  readonly branchNamePrefix?: string;
  readonly branchNameInstructions?: string;
  readonly removeAgentCreditsOnMerge?: boolean;
  readonly sourceControlWritingStyle?: {
    readonly mode?: "repo_conventions" | "conventional_commits" | "custom";
    readonly customInstructions?: string;
    readonly followChangeRequestTemplates?: boolean;
  };
  readonly sourceControlWriterModelSelection?: WireModelSelection | null;
  readonly reviewGuidesEnabled?: boolean;
  readonly reviewGuideModelSelection?: WireModelSelection | null;
  readonly reviewGuideInstructions?: string;
  readonly pullRequestMergeMethod?: WirePullRequestMergeMethod | null;
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
  readonly sourceControlHosts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly offeredSourceControlProviders?: Readonly<Record<string, boolean>>;
  readonly providerInstances?: Readonly<Record<string, WireProviderInstanceConfig>>;
  readonly textGenerators?: Readonly<Record<string, WireTextGeneratorConfig | null>>;
  readonly secretProviders?: Readonly<Record<string, WireSecretProviderConfig | null>>;
  readonly usageHistoryRetentionDays?: number | "unlimited";
  readonly usagePriceOverrides?: Readonly<Record<string, WireUsageModelPriceOverride | null>>;
  readonly usageModelAliases?: Readonly<Record<string, string | null>>;
}

export interface WireServerUpdateSettingsInput {
  readonly patch: WireClientServerSettingsPatch;
  readonly providerInstanceMutation?: WireProviderInstanceMutation;
}

export interface WireServerBuildInfo {
  readonly commitSha: string;
  readonly artifactId: string;
  readonly stagedCommitSha?: string;
  readonly stagedArtifactId?: string;
  readonly serviceManaged: boolean;
}

export interface WireServerDrainState {
  readonly draining: boolean;
  readonly requestedAt: string | null;
  readonly deadlineAt: string | null;
  readonly stagedRelease: string | null;
  readonly activeCount: number;
  readonly blockers: ReadonlyArray<{
    readonly threadId: string;
    readonly kind: "active_run" | "background_command" | "pending_request" | "leased_start";
  }>;
  readonly reason: string | null;
}

export type WireServerTheme =
  | { readonly active: "obsidian"; readonly fallbackReason?: string }
  | {
      readonly active: "caelestia";
      readonly schemeName?: string;
      readonly mode: "dark";
      readonly updatedAt: WireIsoDateTime;
      readonly tokens: Readonly<Record<string, string>>;
      readonly htmlRenderTheme: Readonly<Record<string, string>>;
    };

export interface WireServerConfig {
  readonly theme?: WireServerTheme;
  readonly buildInfo?: WireServerBuildInfo;
  readonly drainState?: WireServerDrainState;
  readonly environment: WireExecutionEnvironmentDescriptor;
  readonly auth: WireServerAuthDescriptor;
  readonly cwd: string;
  readonly hostname?: string;
  readonly keybindingsConfigPath: string;
  readonly keybindings: ReadonlyArray<WireResolvedKeybindingRule>;
  readonly issues: ReadonlyArray<WireServerConfigIssue>;
  readonly providers: ReadonlyArray<WireProviderStatus>;
  readonly availableEditors: ReadonlyArray<WireEditorId>;
  readonly remoteOpenTargets?: ReadonlyArray<{
    readonly kind: "tailscale" | "mdns";
    readonly host: string;
    readonly username?: string;
  }>;
  readonly directEndpoints?: ReadonlyArray<{
    readonly kind: "lan" | "tailnet";
    readonly httpBaseUrl: string;
  }>;
  readonly observability: WireServerObservability;
  readonly settings: WireServerSettings;
  readonly managedPolicy?: WireManagedPolicySummary;
  readonly shellResumeCompletionMarker?: boolean;
  readonly shellThreadFamilies?: boolean;
  readonly threadLinkMetadata?: boolean;
  readonly shellOlderSettled?: boolean;
  readonly shellRevealInFileManager?: boolean;
  readonly shellRevealInFileManagerKind?: "finder" | "file-explorer" | "files";
  readonly threadResumeCompletionMarker?: boolean;
  readonly threadSnapshotPagination?: boolean;
  readonly threadFind?: boolean;
  readonly threadFindProgressive?: boolean;
  readonly featureFlags?: {
    readonly secretProviders?: boolean;
  };
  readonly secretProviderSettings?: boolean;
  readonly secretReferences?: boolean;
  readonly secretRequestReferences?: boolean;
  readonly secretRequestFieldReferences?: boolean;
  readonly secretProviderKinds?: ReadonlyArray<string>;
  readonly scratchWorkspaceRoot?: string;
  readonly newProjectsRoot?: string;
  readonly lastEventLoopStall?: WireServerEventLoopStall;
  readonly serverTime?: WireIsoDateTime;
  readonly environmentThemes?: ReadonlyArray<WireEnvironmentTheme>;
  readonly usageLimitSources?: ReadonlyArray<WireUsageLimitSourceSnapshot>;
}

export type WireServerConfigStreamEvent =
  | {
      readonly version: 1;
      readonly type: "snapshot";
      readonly config: WireServerConfig;
    }
  | {
      readonly version: 1;
      readonly type: "keybindingsUpdated";
      readonly payload: {
        readonly keybindings: ReadonlyArray<WireResolvedKeybindingRule>;
        readonly issues: ReadonlyArray<WireServerConfigIssue>;
      };
    }
  | {
      readonly version: 1;
      readonly type: "providerStatuses";
      readonly payload: { readonly providers: ReadonlyArray<WireProviderStatus> };
    }
  | {
      readonly version: 1;
      readonly type: "providerStatusDeltas";
      readonly payload: { readonly providers: ReadonlyArray<WireProviderStatusDelta> };
    }
  | {
      readonly version: 1;
      readonly type: "settingsUpdated";
      readonly payload: { readonly settings: WireServerSettings };
    }
  | {
      readonly version: 1;
      readonly type: "environmentThemesUpdated";
      readonly payload: { readonly themes: ReadonlyArray<WireEnvironmentTheme> };
    }
  | {
      readonly version: 1;
      readonly type: "usageLimitSourcesUpdated";
      readonly payload: { readonly sources: ReadonlyArray<WireUsageLimitSourceSnapshot> };
    };

export type WireSecretRequestAnswer =
  | { readonly type: "save"; readonly secret: string }
  | { readonly type: "save"; readonly values: Readonly<Record<string, string>> }
  | { readonly type: "decline" }
  | {
      readonly type: "reference";
      readonly reference: WireSecretReference;
      readonly references?: never;
    }
  | {
      readonly type: "reference";
      readonly reference?: never;
      readonly references: Readonly<Record<string, WireSecretReference>>;
    };

export interface WireSecretRequestAnswerInput {
  readonly threadId: string;
  readonly turnItemId: string;
  readonly answer: WireSecretRequestAnswer;
}

export type WireNativeAppIconReference =
  | WireToolActivityNativeAppReference
  | { readonly _tag: "app-path"; readonly path: string };

export interface WireAssetCreateMarkdownMediaUrlsInput {
  readonly threadId: string;
  readonly messageId: string;
  readonly paths: ReadonlyArray<string>;
}

export type WireAssetCreateMarkdownMediaUrlsResult = ReadonlyArray<{
  readonly path: string;
  readonly relativeUrl: string;
  readonly expiresAt: number;
}>;

export type WireAssetResource =
  | {
      readonly _tag: "markdown-media";
      readonly threadId: string;
      readonly messageId: string;
      readonly path: string;
    }
  | {
      readonly _tag: "workspace-file";
      readonly threadId: string;
      readonly path: string;
    }
  | {
      readonly _tag: "media-file";
      readonly threadId: string;
      readonly path: string;
      readonly disposition?: "attachment";
      readonly hostOnly?: true;
    }
  | {
      readonly _tag: "draft-workspace-file";
      readonly cwd: string;
      readonly path: string;
      readonly disposition?: "attachment";
    }
  | {
      readonly _tag: "attachment";
      readonly attachmentId: string;
      readonly fileName?: string;
      readonly mimeType?: string;
      readonly disposition?: "inline" | "attachment";
      readonly renderIntent?: "mcp-app";
    }
  | {
      readonly _tag: "tool-output-image";
      readonly threadId: string;
      readonly itemId: string;
      readonly index: number;
    }
  | {
      readonly _tag: "project-favicon";
      readonly cwd: string;
      readonly path?: string;
    }
  | {
      readonly _tag: "native-app-icon";
      readonly app: WireNativeAppIconReference;
    }
  | {
      readonly _tag: "environment-theme-background";
      readonly themeId: string;
    }
  | {
      readonly _tag: "github-media";
      readonly cwd: string;
      readonly url: string;
      readonly repository?: string;
    };

export interface WireAssetCreateUrlInput {
  readonly resource: WireAssetResource;
}

export interface WireAssetImageDimensions {
  readonly width: number;
  readonly height: number;
}

export interface WireAssetCreateUrlResult {
  readonly relativeUrl: string;
  readonly expiresAt: number;
  readonly sourcePath?: string;
  readonly imageDimensions?: WireAssetImageDimensions;
  readonly fileRevision?: string;
}

export type WireSupportedImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export type WireAttachmentCreateUploadUrlInput =
  | {
      readonly type?: "image";
      readonly name: string;
      readonly mimeType: WireSupportedImageMimeType;
      readonly sizeBytes: number;
    }
  | {
      readonly type: "file";
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    };

export interface WireAttachmentCreateUploadUrlResult {
  readonly attachmentId: string;
  readonly relativeUrl: string;
  readonly expiresAt: number;
}

export interface WireAttachmentDeleteInput {
  readonly attachmentId: string;
}

export interface WireCommandOutputFrame {
  readonly kind: "replace" | "append";
  readonly text: string;
  readonly truncated: boolean;
  readonly droppedLines?: number;
  readonly running: boolean;
}

export interface WireOrchestrationV2SubscribeCommandOutputInput {
  readonly threadId: string;
  readonly itemId: string;
}

export type WireWorktreeSetupStageId =
  | "fetch"
  | "checkout"
  | "submodules"
  | "setup-script"
  | "agent";

export type WireWorktreeSetupStageStatus =
  | "pending"
  | "running"
  | "done"
  | "skipped"
  | "warning"
  | "failed";

export interface WireWorktreeSetupStage {
  readonly id: WireWorktreeSetupStageId;
  readonly status: WireWorktreeSetupStageStatus;
  readonly startedAt: WireIsoDateTime | null;
  readonly endedAt: WireIsoDateTime | null;
  readonly percent: number | null;
  readonly detail: string | null;
  readonly tail: ReadonlyArray<string>;
}

export type WireWorktreeSetupPhase = "running" | "done" | "failed" | "cancelled";

export interface WireWorktreeSetupScript {
  readonly name: string;
  readonly command: string;
  readonly terminalId: string;
}

export interface WireWorktreeSetupSnapshot {
  readonly threadId: string;
  readonly phase: WireWorktreeSetupPhase;
  readonly startedAt: WireIsoDateTime;
  readonly endedAt: WireIsoDateTime | null;
  readonly branch: string | null;
  readonly baseRef: string | null;
  readonly worktreePath: string | null;
  readonly setupScript: WireWorktreeSetupScript | null;
  readonly stages: ReadonlyArray<WireWorktreeSetupStage>;
  readonly error: string | null;
  readonly sequence: number;
}

export type WireWorktreeSetupEvent = WireWorktreeSetupSnapshot | null;

export interface WireWorktreeSetupSubscribeInput {
  readonly threadId: string;
}

export interface WireWorktreeSetupCancelInput {
  readonly threadId: string;
}

export interface WireWorktreeSetupCancelResult {
  readonly cancelled: boolean;
}

export interface WireOrchestrationV2GetThreadFamilyInput {
  readonly threadId: string;
}

export interface WireOrchestrationV2ThreadFamily {
  readonly snapshotSequence: number;
  readonly threads: ReadonlyArray<WireOrchestrationV2ThreadShell>;
}

export interface WireOrchestrationV2OlderSettledCursor {
  readonly settledAt: WireIsoDateTime;
  readonly threadId?: string;
}

export interface WireOrchestrationV2GetOlderSettledThreadsInput {
  readonly before: WireOrchestrationV2OlderSettledCursor;
  readonly projectIds?: ReadonlyArray<string>;
  readonly limit: number;
}

export interface WireOrchestrationV2OlderSettledThreadsPage {
  readonly snapshotSequence: number;
  readonly threads: ReadonlyArray<WireOrchestrationV2ThreadShell>;
  readonly counts: ReadonlyArray<WireOrchestrationV2OlderSettledCount>;
  readonly nextCursor?: WireOrchestrationV2OlderSettledCursor | null;
}

export interface WireOrchestrationV2ForceStopThreadInput {
  readonly threadId: string;
  readonly runId?: string;
}

export interface WireOrchestrationV2ForceStopThreadResult {
  readonly outcome: "killed" | "released" | "releasing" | "shared";
  readonly sharedWithThreadIds: ReadonlyArray<string>;
}

export interface WireOrchestrationV2GetNativeChildWorkInput {
  readonly threadId: string;
}

export interface WireOrchestrationV2NativeChildStep {
  readonly index: number;
  readonly type: string;
  readonly status: string | null;
  readonly text: string | null;
  readonly toolCalls: ReadonlyArray<{ readonly name: string; readonly input: string }>;
}

export interface WireOrchestrationV2NativeChildWork {
  readonly conversationId: string;
  readonly role: string;
  readonly prompt: string;
  readonly steps: ReadonlyArray<WireOrchestrationV2NativeChildStep> | null;
  readonly truncated: boolean;
}

export interface WireOrchestrationV2GetNativeChildWorkResult {
  readonly children: ReadonlyArray<WireOrchestrationV2NativeChildWork>;
}

export interface WireOrchestrationV2GetTurnItemInput {
  readonly threadId: string;
  readonly itemId: string;
  readonly revision?: string;
}

export interface WireOrchestrationV2GetTurnItemResult {
  readonly structuredResult?: WireDelegatedStructuredResult;
  readonly item: WireOrchestrationV2TurnItem | null;
}

export interface WireOrchestrationV2ThreadLaunchInput {
  readonly commandId: string;
  readonly creationSource?: WireOrchestrationV2CreationSource;
  readonly threadId?: string;
  readonly reuseExistingThread?: boolean;
  readonly projectId: string;
  readonly title: string;
  readonly generateTitle?: boolean;
  readonly modelSelection: WireModelSelection;
  readonly selectionSource?: "default" | "explicit";
  readonly runtimeMode: WireRuntimeMode;
  readonly interactionMode?: WireProviderInteractionMode;
  readonly workspaceStrategy: WireOrchestrationV2ThreadLaunchWorkspaceStrategy;
  readonly initialMessage?: {
    readonly messageId?: string;
    readonly text: string;
    readonly context?: WireOrchestrationMessageContext;
    readonly attachments: ReadonlyArray<WireSendableChatAttachment>;
    readonly suppressedRosterIds?: ReadonlyArray<string>;
  };
}

export interface WireOrchestrationV2ThreadLaunchResult {
  readonly threadId: string;
  readonly projection: WireOrchestrationV2ThreadProjection;
  readonly resumed: boolean;
  readonly sequence?: number;
}

export interface WireOrchestrationV2SearchThreadsInput {
  readonly query: string;
  readonly limit?: number;
  readonly olderSettledBefore?: WireIsoDateTime;
  readonly projectIds?: ReadonlyArray<string>;
  readonly environmentLabel?: string;
  readonly titlesOnly?: boolean;
}

export interface WireOrchestrationThreadSearchMatch {
  readonly threadId: string;
  readonly projectId: string;
  readonly source: "user" | "assistant";
  readonly snippet: string;
  readonly messageCreatedAt: WireIsoDateTime | null;
  readonly quality?: number;
  readonly hits?: number;
  readonly messageId?: string;
}

export interface WireOrchestrationV2SearchThreadsResult {
  readonly matches: ReadonlyArray<WireOrchestrationThreadSearchMatch>;
  readonly snapshotSequence?: number;
  readonly threads?: ReadonlyArray<WireOrchestrationV2ThreadShell>;
}

export interface WireOrchestrationV2DispatchCommandResult {
  readonly sequence: number;
}

export interface WireOrchestrationV2SubscribeShellInput {
  readonly afterSequence?: number;
  readonly httpSnapshotFallback?: true;
  readonly knownProjectIdentities?: string;
  readonly requestCompletionMarker?: boolean;
  readonly omitIdleSubagents?: boolean;
  readonly omitOlderSettled?: boolean;
}

export interface WireOrchestrationV2SubscribeThreadInput {
  readonly threadId: string;
  readonly afterSequence?: number;
  readonly requestCompletionMarker?: boolean;
  readonly acceptBoundedSnapshot?: boolean;
  readonly acceptDeferredWork?: boolean;
  readonly acceptCompactTurnItems?: boolean;
  readonly acceptDedupedBodies?: boolean;
  readonly acceptCompactIds?: boolean;
  readonly acceptRunLedgerUpdates?: boolean;
}

export type WireSubagentActivityOrigin = "app_owned" | "provider_native" | "root";

export type WireSubagentActivityPhase =
  | "starting"
  | "thinking"
  | "tool_running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "interrupted";

export type WireSubagentWorkingSetOp = "read" | "edit" | "write" | "search" | "exec";

/** Bounded (<=16) file activity trail compatible with ClaudeVille collision folding. */
export interface WireSubagentWorkingSetEntry {
  readonly path: string;
  readonly op: WireSubagentWorkingSetOp;
  readonly at: number;
  readonly source: "push";
}

export interface WireSubagentPlanProgress {
  readonly completed: number;
  readonly total: number;
  readonly currentStep: string | null;
  readonly steps?: ReadonlyArray<{
    readonly text: string;
    readonly status: WireOrchestrationV2PlanStep["status"];
  }>;
}

export interface WireSubagentTokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly totalTokens?: number;
}

export type WireSubagentPendingActionKind = "approval" | "question" | "secret";
export type WireSubagentPendingActionAudience = "operator" | "parent";

/** Redacted summary of an open operator or parent action; never carries secret values or refs. */
export interface WireSubagentPendingAction {
  readonly kind: WireSubagentPendingActionKind;
  readonly targetThreadId: string;
  readonly requestId?: string;
  readonly turnItemId?: string;
  readonly audience: WireSubagentPendingActionAudience;
  readonly summary: string;
  readonly awaitingSinceMs: number;
}

/** Single live entry tracked by `SubagentActivityHub`. */
export interface WireSubagentTelemetryEntry {
  readonly key: string;
  readonly subagentId: string;
  readonly owningThreadId: string;
  readonly parentThreadId: string | null;
  readonly childThreadId: string | null;
  readonly origin: WireSubagentActivityOrigin;
  readonly waveId: string | null;
  readonly rosterName?: string;
  readonly seatIndex?: number;
  readonly role: string | null;
  readonly title: string | null;
  readonly providerDriver: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly effort?: string | null;
  readonly nativeSessionId: string | null;
  readonly cwd: string | null;
  readonly projectName: string | null;
  readonly phase: WireSubagentActivityPhase;
  readonly workState?: "paused";
  readonly pause?: WireDelegatedTaskPause;
  readonly activeToolName: string | null;
  readonly currentActivityLabel: string | null;
  readonly latestSnippet: string | null;
  readonly workingSet: ReadonlyArray<WireSubagentWorkingSetEntry>;
  readonly toolCallCount?: number;
  readonly planProgress: WireSubagentPlanProgress | null;
  readonly tokenUsage: WireSubagentTokenUsage | null;
  readonly pendingActions: ReadonlyArray<WireSubagentPendingAction>;
  readonly failureSummary?: string | null;
  readonly failureClass?: string | null;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
  readonly lastTurnActivityAtMs?: number;
  readonly completedAtMs: number | null;
  readonly supersedes?: string | null;
}

export interface WireOrchestrationV2SubscribeSubagentTelemetryInput {
  readonly parentThreadId?: string;
}

export type WireOrchestrationV2SubagentTelemetryFrame =
  | {
      readonly type: "snapshot";
      readonly entries: ReadonlyArray<WireSubagentTelemetryEntry>;
      readonly serverTimeMs: number;
    }
  | {
      readonly type: "upsert";
      readonly entries: ReadonlyArray<WireSubagentTelemetryEntry>;
      readonly serverTimeMs: number;
    }
  | {
      readonly type: "remove";
      readonly keys: ReadonlyArray<string>;
      readonly serverTimeMs: number;
    };

export interface WireOrchestrationV2SubagentSummary {
  readonly key: string;
  readonly subagentId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly origin: WireOrchestrationV2SubagentOrigin;
  readonly driver: string;
  readonly providerInstanceId: string;
  readonly childThreadId: string | null;
  readonly waveId: string | null;
  readonly rosterName?: string;
  readonly seatIndex?: number;
  readonly role: string | null;
  readonly title: string | null;
  readonly model: string | null;
  readonly effort?: string | null;
  readonly status: WireOrchestrationV2SubagentStatus;
  readonly phase: WireSubagentActivityPhase;
  readonly workState?: "paused";
  readonly pause?: WireDelegatedTaskPause;
  readonly promptPreview: string;
  readonly resultPreview: string | null;
  readonly activeToolName: string | null;
  readonly currentActivityLabel: string | null;
  readonly latestSnippet: string | null;
  readonly toolCallCount?: number;
  readonly failureSummary?: string | null;
  readonly failureClass?: string | null;
  readonly planProgress?: WireSubagentPlanProgress | null;
  readonly tokenUsage?: WireSubagentTokenUsage | null;
  readonly pendingActionCount: number;
  readonly startedAtMs: number | null;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
}

export interface WireOrchestrationV2GetThreadSubagentsInput {
  readonly threadId: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface WireOrchestrationV2GetThreadSubagentsResult {
  readonly entries: ReadonlyArray<WireOrchestrationV2SubagentSummary>;
  readonly nextCursor: string | null;
}

export interface WireClaudeVilleFocusInput {
  readonly mode?: "follow";
  readonly threadId?: string;
  readonly subagentId?: string;
  readonly nativeSessionId?: string;
  readonly provider?: string;
}

export type WireClaudeVilleFocusStatus = "focused" | "unreachable" | "rejected";

export interface WireClaudeVilleFocusResult {
  readonly ok: boolean;
  readonly status: WireClaudeVilleFocusStatus;
  readonly detail?: string;
}

export interface WireCockpitFocusRequest {
  readonly mode?: "follow";
  readonly threadId: string;
  readonly subagentId?: string | null;
  readonly childThreadId?: string | null;
}

export interface WireCockpitUiCommand {
  readonly mode?: "follow";
  readonly type: "focus";
  readonly threadId: string;
  readonly subagentId?: string | null;
  readonly childThreadId?: string | null;
  readonly issuedAtMs: number;
}

export interface WireCockpitUiInsertDraftCommand {
  readonly type: "insertDraft";
  readonly source: "githobotnica";
  readonly targetThreadId: string | null;
  readonly candidateThreadIds: ReadonlyArray<string>;
  readonly title: string;
  readonly content: string;
  readonly kind: "diff_hunk" | "commit" | "pr_comment";
  readonly filePath?: string;
  readonly lineRange?: string;
  readonly commitSha?: string;
  readonly prNumber?: number;
  readonly author?: string;
  readonly branch?: string;
  readonly untrustedExternal: boolean;
  readonly receivedAt: WireIsoDateTime;
}

// The pre-Phase 5 Cockpit focus decoder consumes WireCockpitUiCommand directly.
export type WireCockpitUiCommandEvent = WireCockpitUiCommand | WireCockpitUiInsertDraftCommand;

export interface WireCockpitSubscribeUiCommandsInput {
  readonly windowId?: string;
  readonly visible?: boolean;
}

/** `GET /api/auth/session` response. */
export interface WireLocalAuthSessionState {
  readonly authenticated: boolean;
  readonly mode: "local";
  readonly environmentId?: string;
}

/** `POST /api/auth/session` request body. */
export interface WireLocalAuthCreateSessionRequest {
  readonly nonce?: string;
  readonly token?: string;
}

/** `POST /api/auth/session` response. */
export interface WireLocalAuthCreateSessionResult {
  readonly authenticated: true;
  readonly mode: "local";
  readonly environmentId?: string;
}

/** `POST /api/auth/launch-nonce` response. */
export interface WireLocalAuthLaunchNonceResult {
  readonly nonce: string;
  readonly launchUrl: string;
}

/** `DELETE /api/auth/session` response. */
export interface WireLocalAuthDeleteSessionResult {
  readonly authenticated: false;
  readonly mode: "local";
  readonly environmentId?: string;
}

/** `GET /api/orchestration/shell` query parameters. */
export interface WireEnvironmentOrchestrationShellQuery {
  readonly omitIdleSubagents?: string;
  readonly omitOlderSettled?: string;
  readonly resumeFrom?: string;
}

/** `GET /api/orchestration/threads/:threadId/bounded` query parameters. */
export interface WireEnvironmentOrchestrationThreadBoundedQuery {
  readonly deferWork?: string;
  readonly compactTurnItems?: string;
  readonly dedupeBodies?: string;
  readonly compactIds?: string;
}

export type WireOrchestrationHistoryView = "conversation" | "activity" | "work";

/** `GET /api/orchestration/threads/:threadId/history` query parameters (default and `view=work`). */
export interface WireEnvironmentOrchestrationThreadHistoryQuery {
  readonly cursor: string;
  readonly throughEntryId?: string;
  readonly view?: WireOrchestrationHistoryView;
  readonly deferWork?: string;
  readonly compactIds?: string;
}

export type WireEnvironmentRequestInvalidReason =
  | "invalid_scope"
  | "scope_not_granted"
  | "invalid_command"
  | "invalid_history_cursor"
  | "thread_transcript_too_large"
  | "invalid_audio"
  | "speech_unavailable"
  | "speech_busy";

export type WireEnvironmentAuthInvalidReason = "missing_credential" | "invalid_credential";

export type WireEnvironmentInternalErrorReason =
  | "browser_session_issuance_failed"
  | "browser_session_cookie_failed"
  | "project_snapshot_failed"
  | "project_mutation_failed"
  | "orchestration_snapshot_failed"
  | "orchestration_thread_snapshot_failed"
  | "orchestration_thread_bounded_snapshot_failed"
  | "orchestration_thread_history_failed"
  | "internal_error";

export type WireEnvironmentHttpError =
  | {
      readonly _tag: "EnvironmentRequestInvalidError";
      readonly code: "invalid_request";
      readonly reason: WireEnvironmentRequestInvalidReason;
      readonly traceId: string;
    }
  | {
      readonly _tag: "EnvironmentAuthInvalidError";
      readonly code: "auth_invalid";
      readonly reason: WireEnvironmentAuthInvalidReason;
      readonly traceId: string;
    }
  | {
      readonly _tag: "EnvironmentScopeRequiredError";
      readonly code: "insufficient_scope";
      readonly requiredScope: string;
      readonly requiredPermission?: string;
      readonly traceId: string;
    }
  | {
      readonly _tag: "EnvironmentResourceNotFoundError";
      readonly code: "not_found";
      readonly reason: "thread_not_found";
      readonly traceId: string;
    }
  | {
      readonly _tag: "EnvironmentInternalError";
      readonly code: "internal_error";
      readonly reason: WireEnvironmentInternalErrorReason;
      readonly detail?: string;
      readonly traceId: string;
    };

export interface WireEmptyObject {}

/** All mounted unary WS RPC endpoints. */
export interface WireWsUnaryRpcMap {
  readonly "cockpit.markWindowPresence": {
    readonly payload: {
      readonly windowId: string;
      readonly visible: boolean;
      readonly focused: boolean;
    };
    readonly response: boolean;
    readonly stream: false;
  };
  readonly "threads.verifyGateHistory": {
    readonly payload: { readonly threadIds: ReadonlyArray<string> };
    readonly response: ReadonlyArray<{ readonly threadId: string; readonly green: boolean }>;
    readonly stream: false;
  };
  readonly "threads.runVerifyGate": {
    readonly payload: { readonly threadId: string; readonly gate: string };
    readonly response: WireVerifyGateResult & {
      readonly receipt: { readonly threadId: string; readonly itemId: string };
    };
    readonly stream: false;
  };
  readonly "threads.verifyGateStatus": {
    readonly payload: { readonly threadId: string };
    readonly response: WireVerifyGateStatusResult;
    readonly stream: false;
  };
  readonly "threads.applyCheckpoint": {
    readonly payload: {
      readonly commandId: string;
      readonly threadId: string;
      readonly operation:
        | { readonly type: "rewind"; readonly runId: string; readonly expectedLatestRunId: string }
        | { readonly type: "fork"; readonly runId: string; readonly targetThreadId: string }
        | { readonly type: "resume"; readonly requestId: string }
        | { readonly type: "restore_green"; readonly expectedResultId: string };
    };
    readonly response: { readonly requestId: string; readonly sequence: number };
    readonly stream: false;
  };
  readonly "threads.turnDiff": {
    readonly payload: WireTurnDiffInput;
    readonly response: WireTurnDiffResult;
    readonly stream: false;
  };
  readonly "threads.verifyGateDiff": {
    readonly payload: WireVerifyGateDiffInput;
    readonly response: WireVerifyGateDiffResult;
    readonly stream: false;
  };
  readonly "server.refreshProviders": {
    readonly payload: WireServerRefreshProvidersInput;
    readonly response: WireServerProviderUpdatedPayload;
    readonly stream: false;
  };
  readonly "server.updateSettings": {
    readonly payload: WireServerUpdateSettingsInput;
    readonly response: WireServerSettings;
    readonly stream: false;
  };
  readonly "provider.auth.start": {
    readonly payload: WireProviderAuthStartInput;
    readonly response: WireProviderAuthState;
    readonly stream: false;
  };
  readonly "provider.auth.respond": {
    readonly payload: WireProviderAuthRespondInput;
    readonly response: WireProviderAuthState;
    readonly stream: false;
  };
  readonly "provider.auth.cancel": {
    readonly payload: WireProviderAuthCancelInput;
    readonly response: WireProviderAuthState;
    readonly stream: false;
  };
  readonly "provider.auth.logout": {
    readonly payload: WireProviderSetupInput;
    readonly response: WireProviderAuthState;
    readonly stream: false;
  };
  readonly "secrets.answerRequest": {
    readonly payload: WireSecretRequestAnswerInput;
    readonly response: void;
    readonly stream: false;
  };
  readonly "pullRequests.summary": {
    readonly payload: WirePullRequestRef;
    readonly response: WirePullRequestSummary;
    readonly stream: false;
  };
  readonly "pullRequests.checks": {
    readonly payload: WirePullRequestRef;
    readonly response: WirePullRequestChecks | null;
    readonly stream: false;
  };
  readonly "pullRequests.runAction": {
    readonly payload: WirePullRequestActionInput;
    readonly response: WirePullRequestSummary | null;
    readonly stream: false;
  };
  readonly "sourceControl.lookupRepository": {
    readonly payload: WireSourceControlRepositoryLookupInput;
    readonly response: WireSourceControlRepositoryInfo;
    readonly stream: false;
  };
  readonly "projectClone.start": {
    readonly payload: WireProjectCloneStartInput;
    readonly response: WireProjectCloneStartResult;
    readonly stream: false;
  };
  readonly "projectClone.cancel": {
    readonly payload: WireProjectCloneActionInput;
    readonly response: WireProjectCloneActionResult;
    readonly stream: false;
  };
  readonly "projects.mutate": {
    readonly payload: WireProjectMutation;
    readonly response: WireProject;
    readonly stream: false;
  };
  readonly "projects.ensureScratch": {
    readonly payload: WireEmptyObject;
    readonly response: WireProjectEnsureScratchResult;
    readonly stream: false;
  };
  readonly "projects.createNew": {
    readonly payload: WireProjectCreateNewInput;
    readonly response: WireProjectCreateNewResult;
    readonly stream: false;
  };
  readonly "shell.openInEditor": {
    readonly payload: WireLaunchEditorInput;
    readonly response: void;
    readonly stream: false;
  };
  readonly "shell.openExternal": {
    readonly payload: WireOpenExternalUrlInput;
    readonly response: void;
    readonly stream: false;
  };
  readonly "workspace.addTaskFolderRepository": {
    readonly payload: {
      readonly threadId: string;
      readonly folderId: string;
      readonly startFromOrigin?: boolean;
    };
    readonly response: {
      readonly root: string;
      readonly projectId: string;
      readonly projectRoot: string;
      readonly anchor: string;
      readonly projectPath: string;
      readonly projectIsWorktree: boolean;
      readonly repositories: ReadonlyArray<{
        readonly repositoryPath: string;
        readonly worktreePath: string;
        readonly name: string;
      }>;
    };
    readonly stream: false;
  };
  readonly "filesystem.browse": {
    readonly payload: WireFilesystemBrowseInput;
    readonly response: WireFilesystemBrowseResult;
    readonly stream: false;
  };
  readonly "assets.createMarkdownMediaUrls": {
    readonly payload: WireAssetCreateMarkdownMediaUrlsInput;
    readonly response: WireAssetCreateMarkdownMediaUrlsResult;
    readonly stream: false;
  };
  readonly "assets.createUrl": {
    readonly payload: WireAssetCreateUrlInput;
    readonly response: WireAssetCreateUrlResult;
    readonly stream: false;
  };
  readonly "attachments.createUploadUrl": {
    readonly payload: WireAttachmentCreateUploadUrlInput;
    readonly response: WireAttachmentCreateUploadUrlResult;
    readonly stream: false;
  };
  readonly "attachments.delete": {
    readonly payload: WireAttachmentDeleteInput;
    readonly response: void;
    readonly stream: false;
  };
  readonly "orchestration.worktreeSetup.cancel": {
    readonly payload: WireWorktreeSetupCancelInput;
    readonly response: WireWorktreeSetupCancelResult;
    readonly stream: false;
  };
  readonly "vcs.listRefs": {
    readonly payload: WireVcsListRefsInput;
    readonly response: WireVcsListRefsResult;
    readonly stream: false;
  };
  readonly "vcs.removeWorktree": {
    readonly payload: WireVcsRemoveWorktreeInput;
    readonly response: void;
    readonly stream: false;
  };
  readonly "orchestration.dispatchCommand": {
    readonly payload: WirePublicOrchestrationV2Command;
    readonly response: WireOrchestrationV2DispatchCommandResult;
    readonly stream: false;
  };
  readonly "orchestration.getQuotaSwitchOffer": {
    readonly payload: { readonly threadId: string };
    readonly response: {
      readonly expectedRunId: string;
      readonly sourceSelection: WireModelSelection;
      readonly targets: ReadonlyArray<{
        readonly selection: WireModelSelection;
        readonly quota: "confirmed" | "unknown";
      }>;
    } | null;
    readonly stream: false;
  };
  readonly "orchestration.switchQuotaAndContinue": {
    readonly payload: {
      readonly commandId: string;
      readonly threadId: string;
      readonly expectedRunId: string;
      readonly target: WireModelSelection;
    };
    readonly response: { readonly status: "accepted" | "stale-offer" };
    readonly stream: false;
  };
  readonly "orchestration.getQuotaPools": {
    readonly payload: Record<never, never>;
    readonly response: ReadonlyArray<{
      readonly driver: string;
      readonly reportingAccounts: ReadonlyArray<string>;
      readonly windows: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly remainingPercent: number;
        readonly nextResetAt: number | null;
      }>;
    }>;
    readonly stream: false;
  };
  readonly "orchestration.getNativeChildWork": {
    readonly payload: WireOrchestrationV2GetNativeChildWorkInput;
    readonly response: WireOrchestrationV2GetNativeChildWorkResult;
    readonly stream: false;
  };
  readonly "orchestration.forceStopThread": {
    readonly payload: WireOrchestrationV2ForceStopThreadInput;
    readonly response: WireOrchestrationV2ForceStopThreadResult;
    readonly stream: false;
  };
  readonly "orchestration.getTurnItem": {
    readonly payload: WireOrchestrationV2GetTurnItemInput;
    readonly response: WireOrchestrationV2GetTurnItemResult;
    readonly stream: false;
  };
  readonly "orchestration.getThreadSubagents": {
    readonly payload: WireOrchestrationV2GetThreadSubagentsInput;
    readonly response: WireOrchestrationV2GetThreadSubagentsResult;
    readonly stream: false;
  };
  readonly "orchestration.searchThreads": {
    readonly payload: WireOrchestrationV2SearchThreadsInput;
    readonly response: WireOrchestrationV2SearchThreadsResult;
    readonly stream: false;
  };
  readonly "orchestration.getThreadFamily": {
    readonly payload: WireOrchestrationV2GetThreadFamilyInput;
    readonly response: WireOrchestrationV2ThreadFamily;
    readonly stream: false;
  };
  readonly "orchestration.getOlderSettledThreads": {
    readonly payload: WireOrchestrationV2GetOlderSettledThreadsInput;
    readonly response: WireOrchestrationV2OlderSettledThreadsPage;
    readonly stream: false;
  };
  readonly "orchestration.launchThread": {
    readonly payload: WireOrchestrationV2ThreadLaunchInput;
    readonly response: WireOrchestrationV2ThreadLaunchResult;
    readonly stream: false;
  };
  readonly "system.requestDrainAndRestart": {
    readonly payload: { readonly deadlineMs?: number; readonly stagedRelease?: string };
    readonly response: WireServerDrainState;
    readonly stream: false;
  };
  readonly "system.cancelDrain": {
    readonly payload: {};
    readonly response: WireServerDrainState;
    readonly stream: false;
  };
  readonly "claudeville.focus": {
    readonly payload: WireClaudeVilleFocusInput;
    readonly response: WireClaudeVilleFocusResult;
    readonly stream: false;
  };
}

/** All 10 mounted streaming WS RPC endpoints. */
export interface WireWsStreamRpcMap {
  readonly subscribeServerConfig: {
    readonly payload: WireSubscribeServerConfigInput;
    readonly response: WireServerConfigStreamEvent;
    readonly stream: true;
  };
  readonly "provider.auth.subscribe": {
    readonly payload: WireProviderSetupInput;
    readonly response: WireProviderAuthState;
    readonly stream: true;
  };
  readonly "pullRequests.subscribeLinkedThreadRefreshes": {
    readonly payload: WireEmptyObject;
    readonly response: number;
    readonly stream: true;
  };
  readonly subscribeProjectClones: {
    readonly payload: WireProjectCloneSubscribeInput;
    readonly response: WireProjectCloneListEvent;
    readonly stream: true;
  };
  readonly "orchestration.subscribeWorktreeSetup": {
    readonly payload: WireWorktreeSetupSubscribeInput;
    readonly response: WireWorktreeSetupEvent;
    readonly stream: true;
  };
  readonly "orchestration.subscribeShell": {
    readonly payload: WireOrchestrationV2SubscribeShellInput;
    readonly response: WireOrchestrationV2ShellStreamItem;
    readonly stream: true;
  };
  readonly "orchestration.subscribeThread": {
    readonly payload: WireOrchestrationV2SubscribeThreadInput;
    readonly response: WireOrchestrationV2RawThreadStreamItem;
    readonly stream: true;
  };
  readonly "orchestration.subscribeCommandOutput": {
    readonly payload: WireOrchestrationV2SubscribeCommandOutputInput;
    readonly response: WireCommandOutputFrame;
    readonly stream: true;
  };
  readonly "orchestration.subscribeSubagentTelemetry": {
    readonly payload: WireOrchestrationV2SubscribeSubagentTelemetryInput;
    readonly response: WireOrchestrationV2SubagentTelemetryFrame;
    readonly stream: true;
  };
  readonly "cockpit.subscribeUiCommands": {
    readonly payload: WireCockpitSubscribeUiCommandsInput;
    readonly response: WireCockpitUiCommandEvent;
    readonly stream: true;
  };
}

/** Complete WS surface map for `@hobotnica/cockpit`. */
export interface WireWsRpcMap extends WireWsUnaryRpcMap, WireWsStreamRpcMap {}

export type WireWsUnaryRpcTag = keyof WireWsUnaryRpcMap;
export type WireWsStreamRpcTag = keyof WireWsStreamRpcMap;
export type WireWsRpcTag = keyof WireWsRpcMap;

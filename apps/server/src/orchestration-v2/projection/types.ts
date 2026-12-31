import type { readDelegatedForkHistory } from "../ContextHandoffService.ts";
import type * as TaskTimeouts from "../TaskTimeouts.ts";
import type * as WakeGroups from "../WakeGroups.ts";
import type * as Stream from "effect/Stream";
import type { ThreadFindInput, ThreadFindResult } from "../ThreadFind.ts";
import type {
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2AppThread,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PendingOperatorAction,
  PlanId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DomainEvent,
  OrchestrationV2OlderSettledCount,
  OrchestrationV2OlderSettledCursor,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShellSnapshot,
  OrchestrationV2ShellThreadStatus,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  SubagentPlanProgress,
  SubagentTokenUsage,
  RunId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import type * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type { ProjectionStoreV2Error } from "./errors.ts";
import type { ProjectionCheckpointContext, PayloadRow, PullRequestThread } from "./codecs.ts";

export type ProjectionRecoveryKind =
  | "queued-runs"
  | "queued-pause-wakes"
  | "runtime"
  | "restart-continuations"
  | "subagent-results"
  | "delegated-completions"
  | "unread-steers";

export type ProjectionLimitRecoveryCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "status"
  | "lastErrorClass"
  | "latestRunId"
  | "usageLimitResetAt"
  | "archivedAt"
  | "settledOverride"
  | "pendingRuntimeRequest"
  | "latestRunCompletedAt"
  | "updatedAt"
  | "limitRecovery"
> & {
  readonly modelSelection?: OrchestrationV2AppThread["modelSelection"];
  readonly selectionRevision?: OrchestrationV2AppThread["quotaSelectionRevision"];
  readonly nextEligibleSwitchAt?: number;
};

/** The latest still-ahead usage-limit reset of a provider instance and model, from failed runs. */
export type ProjectionUsageLimitObservation = {
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly limitedUntil: string;
};

export type ProjectionThreadPullRequests = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt" | "pullRequests"
>;

export type ProjectionSettlementCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "branch"
  | "worktreePath"
  | "lineage"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "createdAt"
  | "updatedAt"
  | "archivedAt"
  | "settledOverride"
  | "autoSettleDisabledAt"
  | "chiefOfStaffScope"
  | "latestRunId"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "latestUserMessageAt"
  | "status"
  | "activityRunStartedAt"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
> & {
  /** Latest user or MCP agent message; automatic server and provider wakes are excluded. */
  readonly latestResumingMessageAt: DateTime.Utc | null;
};

export interface ProjectionProviderControlContext {
  readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] | undefined;
  readonly providerTurn: OrchestrationV2ProviderTurn | undefined;
  readonly attempt: OrchestrationV2ThreadProjection["attempts"][number] | undefined;
  readonly message: OrchestrationV2ConversationMessage | undefined;
  readonly run: OrchestrationV2Run | undefined;
}

export interface ProjectionProviderControlTarget {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId?: RunAttemptId;
  readonly messageId?: MessageId;
}

export type ProjectionRuntimeRecoveryState = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "attempts"
  | "nodes"
  | "subagents"
  | "providerSessions"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "messages"
  | "turnItems"
>;

export type ProjectionPendingUserInputs = Pick<
  OrchestrationV2ThreadProjection,
  "runtimeRequests" | "nodes" | "turnItems"
>;

export type ProjectionThreadProviderContext = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "providerSessions" | "providerThreads"
>;
export interface ProjectionRuntimeResponseContext {
  readonly request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined;
  readonly node: OrchestrationV2ThreadProjection["nodes"][number] | undefined;
  readonly item: OrchestrationV2ThreadProjection["turnItems"][number] | undefined;
  readonly session: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
}

export const PROMPT_NARROWING_BLOCKING_FILTERS = [
  "runIds",
  "runStatuses",
  "latestRunLimit",
  "turnItemRunId",
  "turnItemRunIds",
  "turnItemNodeIds",
  "turnItemRequestIds",
  "turnItemStatuses",
] as const satisfies ReadonlyArray<keyof ProjectionRecordFilter>;

export interface ProjectionRecordFilter {
  readonly waveLedgerLimit?: number;
  readonly providerThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly providerTurnIds?: ReadonlyArray<ProviderTurnId>;
  readonly providerTurnAttemptIds?: ReadonlyArray<RunAttemptId>;
  readonly attemptIds?: ReadonlyArray<RunAttemptId>;
  readonly messageRoles?: ReadonlyArray<OrchestrationV2ConversationMessage["role"]>;
  readonly monitorNotificationsOnly?: boolean;
  /** User messages that are monitor notifications or delegated-completion wakes, through their partial index. */
  readonly delegatedTaskMessagesOnly?: true;
  readonly turnItemRunId?: RunId;
  readonly messageIds?: ReadonlyArray<MessageId>;
  readonly messageRunIds?: ReadonlyArray<RunId>;
  readonly turnItemRunIds?: ReadonlyArray<RunId | null>;
  readonly turnItemNodeIds?: ReadonlyArray<NodeId>;
  readonly runIds?: ReadonlyArray<RunId>;
  /** For each run in `runIds`, follow its earliest restart continuation at each hop. */
  readonly includeRestartContinuations?: true;
  /** Without `includeLatestRun`, reads through a status index and sorts the matches, so keep it to statuses few runs hold. */
  readonly runStatuses?: ReadonlyArray<OrchestrationV2Run["status"]>;
  /** Keeps the thread's highest-ordinal run even when `runStatuses` excludes it. */
  readonly includeLatestRun?: true;
  /** The thread's N highest-ordinal runs, plus any run `runStatuses` matches. Ignores `includeLatestRun`. */
  readonly latestRunLimit?: number;
  /** Keeps the run `latestExecutedRun` picks even when `runStatuses` excludes it. Ignores `includeLatestRun`. */
  readonly includeLatestExecutedRun?: true;
  readonly providerTurnThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly runningProviderTurnsOnly?: true;
  /** Only the provider turn whose token usage was updated last. */
  readonly latestProviderTurnUsageOnly?: true;
  readonly runtimeRequestStatuses?: ReadonlyArray<OrchestrationV2RuntimeRequest["status"]>;
  readonly contextTransferStatuses?: ReadonlyArray<OrchestrationV2ContextTransfer["status"]>;
  readonly subagentIds?: ReadonlyArray<NodeId>;
  readonly subagentRunIds?: ReadonlyArray<RunId>;
  readonly subagentChildThreadIds?: ReadonlyArray<ThreadId>;
  readonly nodeIds?: ReadonlyArray<NodeId>;
  readonly turnItemRequestIds?: ReadonlyArray<RuntimeRequestId>;
  readonly turnItemTypes?: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  readonly turnItemStatuses?: ReadonlyArray<OrchestrationV2TurnItem["status"]>;
  readonly omitSettledLeafNodes?: boolean;
  /**
   * Skips ended subagents whose completion was acknowledged, delivered or disposed, unless their
   * run is active or `except` names them.
   */
  readonly omitSettledSubagents?: true | { readonly except: ReadonlyArray<NodeId> };
  /**
   * Also skips the provider thread of each subagent that `omitSettledSubagents: true` skips, and
   * with `omitSettledLeafNodes` its node. A provider thread that shares a provider session with
   * the thread stays.
   */
  readonly omitSettledSubagentRecords?: boolean;
  /**
   * For a compacted thread, reads attempts, nodes, messages and provider turns of the recent runs
   * and the runs named here. Turn items are the failed errors of every run and the prompts of the
   * recent, fresh-context and model-switch runs. `turnItemTypes` does not apply. A read without `runs`, or with a run or turn-item
   * filter, keeps its filtered items. Runs stay whole.
   */
  readonly sinceLastCompaction?: {
    readonly keepRunIds: ReadonlyArray<RunId>;
    /** Keeps the run that already holds this message, for a message that is sent again. */
    readonly keepMessageId: MessageId;
  };
}

export type ProjectionRecordField = Exclude<
  keyof OrchestrationV2ThreadProjection,
  "thread" | "updatedAt" | "visibleTurnItems"
>;
export type ProjectionRecords<K extends ProjectionRecordField> = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | K
>;

/**
 * A page holds the oldest matches after `afterPosition`, or with `beforePosition`,
 * the newest matches before it. `itemId` ignores both bounds.
 */
export interface ProjectionTimelinePageOptions {
  readonly afterPosition?: number;
  readonly beforePosition?: number;
  readonly itemId?: TurnItemId;
  readonly attachmentId?: string;
  readonly view?: "messages" | "activity";
  readonly itemTypes?: ReadonlyArray<string>;
  readonly limit: number;
}
export interface ProjectionTimelinePage {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly totalItems: number;
  /** Matches exist after the page. */
  readonly hasMore: boolean;
  /** Matches exist before the page. */
  readonly hasEarlier: boolean;
}

export interface ShellSnapshotOptions {
  readonly isolateUnreadable?: boolean;
  readonly location?: "active" | "archive";
  readonly projectId?: ProjectId;
  readonly unsettledOnly?: boolean;
  /** Only the threads using this worktree, compared as normalized paths. */
  readonly worktreePath?: string;
  readonly threadIds?: ReadonlyArray<ThreadId>;
}

/** What a shell subscriber's trims read from an active thread, without building its shell. */
export interface ActiveShellIndexEntry extends Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "lineage" | "chiefOfStaffScope" | "settledOverride" | "settledAt"
> {
  /** Whether the thread carries a non-null `delegatedFrom` origin, read from the active-shell index. */
  readonly hasDelegatedFrom?: boolean | undefined;
  /** False only when no run, request, work item, or watch can make the shell live. */
  readonly mayBeLive: boolean;
  /** Whether it delegated a task to a linked environment, whose clients nest that task under it. */
  readonly hasRemoteTasks: boolean;
}

/** What thread listings filter and order an active thread by, without building its shell. */
export type ActiveThreadListEntry = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "lineage"
  | "delegatedFrom"
  | "chiefOfStaffScope"
  | "launchedByThreadId"
  | "settledOverride"
  | "settledAt"
  | "updatedAt"
>;

export interface OlderSettledThreadsQuery {
  readonly before: OrchestrationV2OlderSettledCursor;
  readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly limit: number;
}

export interface OlderSettledThreadsListing {
  readonly nextCursor: OrchestrationV2OlderSettledCursor | null;
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** Only for `limit: 0`. */
  readonly counts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
}

export interface HydratedDelegatedTask {
  readonly subagent: OrchestrationV2Subagent;
  readonly childThread: OrchestrationV2AppThread;
  readonly toolCallCount: number;
  readonly tokenUsage: SubagentTokenUsage | null;
  readonly lastActivityAtMs: number;
}

export type ThreadSubagentPageRow = Omit<OrchestrationV2Subagent, "waveId"> & {
  readonly waveId: string | null;
  readonly effort?: string | null;
  readonly toolCallCount?: number;
  readonly failureSummary?: string | null;
  readonly failureClass?: string | null;
  readonly planProgress?: SubagentPlanProgress | null;
  readonly tokenUsage?: SubagentTokenUsage | null;
};

export type ChiefOfStaffLookup =
  | { readonly scope: "global" }
  | { readonly scope: "project"; readonly projectId: ProjectId };

export interface ProjectionStoreV2Shape {
  readonly searchThreadStream: (
    input: ThreadFindInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, ProjectionStoreV2Error>;
  readonly searchThread: (
    input: ThreadFindInput,
  ) => Effect.Effect<ThreadFindResult, ProjectionStoreV2Error>;
  /** Files thread deletion may remove; `includeShownByLiveFork` adds ones a live fork shows. */
  readonly getThreadAttachmentIds: (
    threadId: ThreadId,
    options?: { readonly includeShownByLiveFork?: boolean },
  ) => Effect.Effect<ReadonlyArray<string>, ProjectionStoreV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "work",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, ProjectionStoreV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, ProjectionStoreV2Error>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getSubagentCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly listThreadSubagentsPage: (input: {
    readonly threadId: ThreadId;
    readonly cursor?: string;
    readonly limit?: number;
  }) => Effect.Effect<
    {
      readonly subagents: ReadonlyArray<ThreadSubagentPageRow>;
      readonly nextCursor: string | null;
    },
    ProjectionStoreV2Error
  >;
  readonly listPausedDelegatedTasks: Effect.Effect<
    ReadonlyArray<OrchestrationV2Subagent>,
    ProjectionStoreV2Error
  >;
  readonly listOpenDelegatedTasks: Effect.Effect<
    ReadonlyArray<HydratedDelegatedTask>,
    ProjectionStoreV2Error
  >;
  readonly findDelegatedTaskByChildThread: (
    childThreadId: ThreadId,
  ) => Effect.Effect<HydratedDelegatedTask | null, ProjectionStoreV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** Child threads of the thread's app-owned tasks, in task order, without decoding the tasks. */
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  readonly hasPendingDelegatedCompletion: (
    childThreadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getNextTurnItemOrdinal: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, ProjectionStoreV2Error>;
  readonly getAssistantMessageItem: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<
    (OrchestrationV2TurnItem & { readonly delegatedHistory?: true }) | null,
    ProjectionStoreV2Error
  >;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    ProjectionStoreV2Error
  >;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, ProjectionStoreV2Error>;

  readonly getDelegatedForkHistory: (
    thread: OrchestrationV2AppThread,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof readDelegatedForkHistory>> & { readonly revision: number },
    ProjectionStoreV2Error
  >;
  readonly getDelegatedHistoryRevision: (
    threadId: ThreadId,
    sourceThreadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;

  readonly getForkSourceRunIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<RunId>, ProjectionStoreV2Error>;

  readonly taskTimeouts: Effect.Effect<
    ReturnType<typeof TaskTimeouts.make> & {
      readonly changed: Effect.Effect<void>;
      readonly notify: Effect.Effect<void>;
    }
  >;
  readonly wakeGroups: Effect.Effect<ReturnType<typeof WakeGroups.make>>;
  readonly apply: (
    event: OrchestrationV2DomainEvent,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  readonly getPullRequestSnapshot: (options: {
    readonly threadId?: ThreadId;
    readonly unsettledOnly?: boolean;
  }) => Effect.Effect<
    {
      readonly snapshotSequence: number;
      readonly threads: ReadonlyArray<typeof PullRequestThread.Type>;
    },
    ProjectionStoreV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>;
  readonly getInactiveThreadStatuses: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<
    ReadonlyMap<ThreadId, OrchestrationV2ShellThreadStatus>,
    ProjectionStoreV2Error
  >;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  /** Every active thread, in shell order. */
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    ProjectionStoreV2Error
  >;
  /** Every active thread, or one project's. */
  readonly listActiveThreads: (
    projectId?: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, ProjectionStoreV2Error>;
  /** The active thread holding a Chief of Staff scope; the oldest wins a duplicate. */
  readonly findChiefOfStaffThreadId: (
    input: ChiefOfStaffLookup,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  /** Every active thread holding a Chief of Staff scope, oldest first. */
  readonly listChiefOfStaffThreadIds: (
    input: ChiefOfStaffLookup,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /** Each project's active Chief of Staff thread. */
  readonly listChiefOfStaffByProject: () => Effect.Effect<
    ReadonlyMap<ProjectId, ThreadId>,
    ProjectionStoreV2Error
  >;
  /** How many active threads a thread launched still have a queued or active run. */
  readonly countActiveLaunchedByThreadId: (
    launcherThreadId: ThreadId,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** The same count for several launchers. A launcher with none has no entry. */
  readonly countActiveLaunchedByThreadIds: (
    launcherThreadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyMap<ThreadId, number>, ProjectionStoreV2Error>;
  /** Older settled thread ids below a cursor, newest settle first, and per-project counts. */
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, ProjectionStoreV2Error>;
  /**
   * Callers that combine the shell with other reads run this inside their own
   * transaction and the returned decode after it commits, so the shared
   * connection is not held while thousands of rows are converted.
   */
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>,
    ProjectionStoreV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, ProjectionStoreV2Error>;
  readonly listPendingOperatorActions: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<
    ReadonlyArray<
      Pick<OrchestrationV2PendingOperatorAction, "kind" | "id" | "createdAt"> & {
        readonly threadId: ThreadId;
      }
    >,
    ProjectionStoreV2Error
  >;
  readonly getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread, ProjectionStoreV2Error>;
  /** Like getThread, but a missing thread is null, so an expected miss is not an error span. */
  readonly findThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread | null, ProjectionStoreV2Error>;
  readonly getLimitRecoveryCandidates: (options: {
    readonly now: DateTime.Utc;
    readonly autoResume: boolean;
    readonly autoSwitch?: boolean;
  }) => Effect.Effect<ReadonlyArray<ProjectionLimitRecoveryCandidate>, ProjectionStoreV2Error>;
  readonly getUsageLimitObservations: (
    now: DateTime.Utc,
  ) => Effect.Effect<ReadonlyArray<ProjectionUsageLimitObservation>, ProjectionStoreV2Error>;
  /** Epoch ms of the next armed reset or quota-switch cooldown. */
  readonly getLimitRecoveryWakeAt: (
    now: DateTime.Utc,
    autoSwitch?: boolean,
  ) => Effect.Effect<number | null, ProjectionStoreV2Error>;
  readonly getSettlementCandidates: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionSettlementCandidate>, ProjectionStoreV2Error>;
  readonly getThreadsWithPullRequests: (
    threadId?: ThreadId,
    options?: { readonly includeArchived?: boolean },
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadPullRequests>, ProjectionStoreV2Error>;
  readonly getThreadWorktreePaths: (options?: {
    readonly includeArchived?: boolean;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly worktreePath: string }>,
    ProjectionStoreV2Error
  >;
  readonly getTurnStartContext: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "attempts"
      | "nodes"
      | "subagents"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "messages"
      | "checkpointScopes"
      | "contextHandoffs"
      | "contextTransfers"
      | "turnItems"
    > & { readonly hasConversation: boolean },
    ProjectionStoreV2Error
  >;
  /**
   * Only the items a handoff can render, compacted, with older tool rows left unread. `null`
   * selects items without a run.
   */
  readonly getTurnStartHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<HandoffHistoryItem>, ProjectionStoreV2Error>;
  /** Items of every type, compacted: fork visibility and digests need rows a handoff skips. */
  readonly getHandoffItems: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  /** `getHandoffItems` with older tool rows left unread. */
  readonly getBoundedHandoffItems: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<HandoffHistoryItem>, ProjectionStoreV2Error>;
  /** Adds up `cost` over complete items: a native session holds the full outputs a handoff cuts. */
  readonly sumTurnStartHistory: (
    threadId: ThreadId,
    cost: (item: OrchestrationV2TurnItem) => number,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error>;
  readonly getRuntimeRecoveryProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRuntimeRecoveryState, ProjectionStoreV2Error>;
  readonly getPendingNativeUserInputs: (
    threadId: ThreadId,
    providerTurnId: ProviderTurnId,
  ) => Effect.Effect<ProjectionPendingUserInputs, ProjectionStoreV2Error>;
  readonly getPlan: (
    threadId: ThreadId,
    planId: PlanId,
  ) => Effect.Effect<OrchestrationV2PlanArtifact | undefined, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest: (
    threadId: ThreadId,
    requestId: TurnItemId,
    resultId: TurnItemId,
    nodeId?: NodeId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** Statuses of the given subagents, without their prompt and result bodies. */
  readonly getSubagentStatuses: (
    threadId: ThreadId,
    subagentIds: ReadonlyArray<NodeId>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly subagentId: NodeId; readonly status: string }>,
    ProjectionStoreV2Error
  >;
  /** Whether Stop reached the run. Reads one index entry, however long the thread is. */
  readonly hasRunInterruptRequest: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** One run and node with the run's provider thread, active attempt and provider turn, read together. */
  readonly getRunProviderRecords: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "nodes" | "providerThreads" | "providerTurns" | "attempts">,
    ProjectionStoreV2Error
  >;
  /** `getRunProviderRecords` and the thread's cards of one type, read together. */
  readonly getRunCardRecords: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    cardType: "secret_request" | "link_request",
  ) => Effect.Effect<
    ProjectionRecords<
      "runs" | "nodes" | "providerThreads" | "providerTurns" | "attempts" | "turnItems"
    >,
    ProjectionStoreV2Error
  >;
  readonly isNodeStored: (
    node: OrchestrationV2ExecutionNode,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getRuntimeRequest: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<
    OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined,
    ProjectionStoreV2Error
  >;
  readonly getProviderControlContext: (
    threadId: ThreadId,
    target: ProjectionProviderControlTarget,
  ) => Effect.Effect<ProjectionProviderControlContext, ProjectionStoreV2Error>;
  readonly getRunningTurnContext: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Pick<ProjectionProviderControlContext, "run" | "providerThread" | "providerTurn">,
    ProjectionStoreV2Error
  >;
  readonly getThreadProviderContext: (
    threadId: ThreadId,
    targetInstanceId?: ProviderInstanceId,
  ) => Effect.Effect<ProjectionThreadProviderContext, ProjectionStoreV2Error>;
  readonly getRuntimeResponseContext: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<ProjectionRuntimeResponseContext, ProjectionStoreV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, ProjectionStoreV2Error>;
  readonly getRunMessage: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2ConversationMessage | undefined, ProjectionStoreV2Error>;
  readonly getRun: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2Run | undefined, ProjectionStoreV2Error>;
  /**
   * One snapshot: the `windowSize` runs that ended last, unfinished runs, the runs of `taskIds` and
   * their wakes. `runsFloor` is set when older runs were left out; every run that ran after it is
   * in `runs`. `turnItems` holds only pending notifications.
   */
  readonly getDelegatedChildControls: (
    threadId: ThreadId,
    input: { readonly taskIds: ReadonlyArray<NodeId>; readonly windowSize: number },
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "messages" | "subagents" | "providerThreads" | "turnItems"> & {
      readonly runsFloor: OrchestrationV2Run | undefined;
    },
    ProjectionStoreV2Error
  >;
  readonly canStartQueuedRun: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getHeldQueuedRuns: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, ProjectionStoreV2Error>;
  readonly getRecoveryThreadIds: (
    kind: ProjectionRecoveryKind,
    projects?: {
      readonly include?: ReadonlyArray<string>;
      readonly exclude?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  readonly getUnreadableThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    ProjectionStoreV2Error
  >;
  /** Context handoffs come without `history` and `delivery`; no window reader uses them. */
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: {
      readonly rowLimit: number;
      readonly userTurnLimit?: number | undefined;
      readonly deferWork?: boolean | undefined;
      readonly anchorItemId?: TurnItemId | undefined;
      readonly anchorThreadId?: ThreadId | undefined;
    },
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    ProjectionStoreV2Error
  >;
}

export type ProjectionWindow = Omit<
  Parameters<ProjectionStoreV2Shape["getThreadSnapshotWindow"]>[1],
  "anchorThreadId"
> & {
  readonly suppressLocal?: boolean | undefined;
  readonly requiredRunId?: RunId | undefined;
  readonly forkRunIdsJson?: string | undefined;
  readonly historyAnchor?: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | undefined;
};

export const ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION = 2;

export type ShellPendingTurnItemRow = PayloadRow & {
  readonly thread_id: string;
  readonly owning_provider_instance_id: string | null;
};

export type ShellThreadRow = {
  readonly fork_run_ids_json: string | null;
  readonly thread_id: string;
  readonly payload_json: string;
  readonly forked_from_run_source_thread_id: string | null;
  readonly worktree_path: string | null;
  readonly latest_run_id: string | null;
  readonly latest_run_status: string | null;
  readonly latest_run_requested_at: string | null;
  readonly latest_run_started_at: string | null;
  readonly latest_run_completed_at: string | null;
  readonly latest_run_stop_requested: number;
  readonly latest_run_background_wake: number;
  readonly active_run_id: string | null;
  readonly active_run_status: string | null;
  readonly invalid_current_run_payload: number;
  readonly activity_run_status: string | null;
  readonly activity_run_started_at: string | null;
  readonly last_error: string | null;
  readonly terminal_failure_payload_json: string | null;
  readonly blocking_run_id: string | null;
  readonly blocking_run_requested_at: string | null;
  readonly blocking_run_started_at: string | null;
  readonly blocking_run_completed_at: string | null;
  readonly blocking_run_stop_requested: number;
  readonly blocking_run_background_wake: number;
  readonly blocking_failure_payload_json: string | null;
  readonly pending_request_payload_json: string | null;
  readonly pending_secret_request_payload_json: string | null;
  readonly pending_link_request_payload_json: string | null;
  readonly latest_user_message_at: string | null;
  readonly latest_user_authored_message_at: string | null;
  readonly has_actionable_proposed_plan: number;
};

export type ShellRunRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly ordinal: number;
  readonly rolled_back_at: string | null;
};

export type ShellRun = {
  readonly ordinal: number;
  readonly rolledBackAt: DateTime.Utc | null;
};

export type SettlementThreadRow = Pick<
  ShellThreadRow,
  | "thread_id"
  | "payload_json"
  | "latest_run_id"
  | "latest_run_status"
  | "latest_run_requested_at"
  | "latest_run_started_at"
  | "latest_run_completed_at"
  | "latest_user_message_at"
> & {
  readonly latest_resuming_message_at: string | null;
};

export type ShellRunItemCountRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly item_count: number;
};

export type ShellItemCountRow = {
  readonly thread_id: string;
  readonly item_count: number;
};

export type ShellThreadCountRow = {
  readonly thread_id: string;
  readonly count: number;
};

export type ShellActiveThreadWatchRow = {
  readonly watcher_thread_id: string;
  readonly watch_id: string;
  readonly target_thread_id: string;
  readonly wake_group: string | null;
};

export type ShellPendingOperatorActionRow = {
  readonly thread_id: string;
  readonly kind: OrchestrationV2PendingOperatorAction["kind"];
  readonly action_id: string;
  readonly request_kind: string;
  readonly created_at: string;
  readonly item_payload_json: string | null;
};

/** `unread` marks a tool row too old to fit in a handoff, so its payload was never loaded. */
export type HandoffHistoryItem =
  | OrchestrationV2TurnItem
  | {
      readonly id: TurnItemId;
      readonly runId: RunId | null;
      readonly ordinal: number;
      readonly unread: true;
    };

export type TimelineIndexItem = Pick<
  OrchestrationV2TurnItem,
  "id" | "threadId" | "runId" | "nodeId" | "parentItemId" | "type" | "status" | "ordinal"
> & {
  readonly messageTool?: boolean;
  readonly inputIntent?: Extract<OrchestrationV2TurnItem, { type: "user_message" }>["inputIntent"];
  readonly createdBy?: "user" | "agent" | "system";
  readonly messageId?: MessageId;
  readonly runStatus?: string | undefined;
  readonly attemptId?: string | null;
  readonly attemptStatus?: string | null;
  readonly persistentOutput?: boolean;
  readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
  readonly payloadBytes?: number;
  readonly subagentBytes?: number;
};

export type TimelineIndexRow = {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: TimelineIndexItem;
  readonly hydrated?: OrchestrationV2TurnItem;
  readonly delegated?: true;
};

export type TimelineIndex = {
  readonly records: ProjectionRecords<"runs" | "attempts">;
  /** The thread and every fork source the index read. */
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly local: ReadonlyArray<TimelineIndexRow>;
  readonly visible: ReadonlyArray<TimelineIndexRow>;
};

export type ScopedPayloadRow = { readonly scope_id: string; readonly payload_json: string };

export type IndexedTimelineRow = TimelineIndexRow & {
  readonly position: number;
  readonly canonicalPosition: number;
};

export type PositionedTimelineRow = Pick<
  TimelineIndexRow,
  "sourceThreadId" | "sourceItemId" | "visibility" | "hydrated" | "delegated"
> & { readonly position: number };

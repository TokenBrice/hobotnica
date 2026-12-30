import type { readDelegatedForkHistory } from "../ContextHandoffService.ts";
import * as TaskTimeouts from "../TaskTimeouts.ts";
import * as WakeGroups from "../WakeGroups.ts";
import { ChildWorkspaceArtifact } from "@hobotnica/contracts";
import * as Stream from "effect/Stream";
import type { ThreadFindInput, ThreadFindResult } from "../ThreadFind.ts";
import type {
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
} from "@hobotnica/contracts";
import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import { truncateBoundedText } from "../subagentDiagnostics.ts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PendingOperatorAction,
  OrchestrationV2PendingRuntimeRequestSummary,
  PlanId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DomainEvent,
  OrchestrationV2OlderSettledCount,
  OrchestrationV2OlderSettledCursor,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderThread,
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
} from "@hobotnica/contracts";
import {
  SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS,
  SHELL_PENDING_OPERATOR_ACTIONS_MAX_ITEMS,
  OrchestrationV2AppThreadJson as OrchestrationV2AppThreadJsonSchema,
  OrchestrationV2CheckpointScopeJson as OrchestrationV2CheckpointScopeJsonSchema,
  OrchestrationV2ContextHandoffJson as OrchestrationV2ContextHandoffJsonSchema,
  OrchestrationV2ContextTransferJson as OrchestrationV2ContextTransferJsonSchema,
  OrchestrationV2ConversationMessageJson as OrchestrationV2ConversationMessageJsonSchema,
  OrchestrationV2ExecutionNodeJson as OrchestrationV2ExecutionNodeJsonSchema,
  OrchestrationV2PlanArtifact as OrchestrationV2PlanArtifactSchema,
  OrchestrationV2ProviderSessionJson as OrchestrationV2ProviderSessionJsonSchema,
  OrchestrationV2ProviderThreadJson as OrchestrationV2ProviderThreadJsonSchema,
  OrchestrationV2ProviderTurnJson as OrchestrationV2ProviderTurnJsonSchema,
  OrchestrationV2RunAttemptJson as OrchestrationV2RunAttemptJsonSchema,
  OrchestrationV2RunJson as OrchestrationV2RunJsonSchema,
  OrchestrationV2RuntimeRequestJson as OrchestrationV2RuntimeRequestJsonSchema,
  OrchestrationV2SubagentJson as OrchestrationV2SubagentJsonSchema,
  OrchestrationV2TurnItemJson as OrchestrationV2TurnItemJsonSchema,
  RunId,
  MessageId,
  RuntimeRequestId,
  EnvironmentId,
  ThreadId,
  TurnItemId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
} from "@hobotnica/contracts";
import { createOrchestrationV2TurnItemVisibility } from "@hobotnica/shared/orchestrationV2Timeline";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { MCP_APP_OUTPUT_KEY } from "@hobotnica/shared/mcpApp";
import { HANDOFF_COMMAND_OUTPUT_CHARS } from "@hobotnica/provider-core/server/handoffBudget";
import { ProjectionStoreReadError, ProjectionStoreV2Error } from "./errors.ts";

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

const ProjectionCheckpointContext = Schema.Struct({
  runs: Schema.Array(
    OrchestrationV2RunJsonSchema.mapFields(({ id, ordinal, status }) => ({ id, ordinal, status })),
  ),
  checkpointScopes: Schema.Array(
    OrchestrationV2CheckpointScopeJsonSchema.mapFields(({ id, runId, kind, cwd }) => ({
      id,
      runId,
      kind,
      cwd,
      // SQLite reads an absent JSON key as null.
      label: Schema.optionalKey(Schema.NullOr(Schema.String)),
      repositoryPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
    })),
  ),
});
export type ProjectionCheckpointContext = typeof ProjectionCheckpointContext.Type;
export const decodeCheckpointContext = Schema.decodeUnknownEffect(ProjectionCheckpointContext);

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

// A fork inherits its source's history before it has messages of its own,
// unless a portable handoff's budget left none of that history to deliver.
export const inheritsForkConversation = ({
  thread,
  contextTransfers,
  contextHandoffs,
}: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers" | "contextHandoffs">) => {
  if (thread.forkedFrom?.type !== "run") return false;
  const resolution = contextTransfers.find(
    (transfer) => transfer.type === "fork" && transfer.targetThreadId === thread.id,
  )?.resolution;
  return (
    resolution?.strategy !== "portable_context" ||
    contextHandoffs.some(
      (handoff) =>
        handoff.id === resolution.contextHandoffId && (handoff.history?.messages.length ?? 0) > 0,
    )
  );
};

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
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt"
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

/**
 * Whether an event bumps its thread's `updatedAt` to `occurredAt`, in SQLite and in memory alike.
 * Thread events carry their own `updatedAt`; wave and wake-group bookkeeping is not activity.
 */
export const EVENT_TOUCHES_THREAD: Readonly<Record<OrchestrationV2DomainEvent["type"], boolean>> = {
  "wave.created": false,
  "wave.synthesis.updated": false,
  "wave.member.launched": false,
  "wave.member.settled": false,
  "wave.settled": false,
  "wave.stopping": false,
  "thread.created": false,
  "thread.deleted": false,
  "thread.settled": false,
  "thread.unsettled": false,
  "thread.snoozed": false,
  "thread.unsnoozed": false,
  "thread.pinned": false,
  "thread.auto-settle-set": false,
  "thread.unpinned": false,
  "thread.pin-reordered": false,
  "thread.active-reordered": false,
  "thread.tags-updated": false,
  "thread.visited": false,
  "thread.marked-unread": false,
  "thread.metadata-updated": false,
  "thread.pull-request-synced": false,
  "thread.issue-synced": false,
  "thread.runtime-mode-updated": false,
  "thread.interaction-mode-updated": false,
  "thread.model-selection-updated": false,
  "thread.provider-switched": false,
  "thread.guest-share-updated": false,
  "thread.pull-request-link-updated": false,
  "thread.visit-recorded": false,
  "run.checkpoint.updated": false,
  "run.workspace-artifact.updated": false,
  "thread.worktree-cleanup.updated": false,
  "thread.checkpoint-operation.updated": false,
  "wake-group.updated": false,
  "run.created": true,
  "run.updated": true,
  "run.background-work-cancelled": true,
  "run.output-submitted": true,
  "run-attempt.created": true,
  "run-attempt.updated": true,
  "node.updated": true,
  "subagent.updated": true,
  "delegated_task.paused": true,
  "provider-session.attached": true,
  "provider-session.updated": true,
  "provider-session.detached": true,
  "provider-thread.updated": true,
  "provider-turn.updated": true,
  "runtime-request.updated": true,
  "message.updated": true,
  "turn-item.updated": true,
  "plan.updated": true,
  "checkpoint-scope.created": true,
  "context-handoff.updated": true,
  "context-transfer.created": true,
  "context-transfer.updated": true,
};

// The provider batch owns the writer, so no other write can change these rows before it commits.
export interface ProviderBatchProjection {
  readonly nodeReads: Map<NodeId, string | undefined>;
  /** Thread `updated_at` bumps, written once by `writeThreadTouches` before the batch commits. */
  readonly threadTouches: Map<ThreadId, string>;
}
export class ProviderBatchProjectionState extends Context.Reference<
  ProviderBatchProjection | undefined
>("hobotnica/orchestration-v2/ProjectionStore/ProviderBatchProjectionState", {
  defaultValue: () => undefined,
}) {}

// Runs per projected event or once per batch; the projection or batch commit span traces it.
export const writeThreadTouches = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  touches: ReadonlyMap<ThreadId, string>,
) {
  for (const [threadId, updatedAt] of touches) {
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET
        updated_at = ${updatedAt},
        payload_json = json_set(payload_json, '$.updatedAt', ${updatedAt})
      WHERE thread_id = ${threadId}
    `;
  }
});

export const ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION = 2;

export function upsertById<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  next: T,
): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  if (index === -1) {
    return [...items, next];
  }

  const updated = [...items];
  updated[index] = next;
  return updated;
}

/** Adapters resend whole rosters without runs, so a task keeps the run it first appeared under. */
export function attributePendingBackgroundTasks(
  next: OrchestrationV2ProviderThread,
  previous: Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks"> | undefined,
  runId: OrchestrationV2DomainEvent["runId"],
  occurredAt: DateTime.Utc,
): OrchestrationV2ProviderThread {
  const tasks = next.pendingBackgroundTasks ?? [];
  if (tasks.length === 0) return next;
  const known = new Map(
    (previous?.pendingBackgroundTasks ?? []).map((task) => [task.taskId, task]),
  );
  return {
    ...next,
    pendingBackgroundTasks: tasks.map(({ needsUserActionAt: _, ...task }) => {
      const prior = known.get(task.taskId);
      const owner = task.runId ?? (prior === undefined ? runId : prior.runId);
      const markedAt = prior?.needsUserAction === true ? prior.needsUserActionAt : undefined;
      return {
        ...task,
        ...(owner === undefined ? {} : { runId: owner }),
        ...(task.needsUserAction === true
          ? { needsUserActionAt: markedAt ?? DateTime.formatIso(occurredAt) }
          : {}),
      };
    }),
  };
}

export function upsertProviderTurn(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  next: OrchestrationV2ProviderTurn,
): Array<OrchestrationV2ProviderTurn> {
  const current = turns.find((turn) => turn.id === next.id);
  return upsertById(turns, {
    ...next,
    ...((next.tokenUsage ?? current?.tokenUsage) === undefined
      ? {}
      : { tokenUsage: next.tokenUsage ?? current?.tokenUsage }),
    ...(current?.turnTokenUsage !== undefined &&
    (next.turnTokenUsage === undefined ||
      (current.turnTokenUsage.usageStatus === "complete" &&
        next.turnTokenUsage.usageStatus !== "complete") ||
      (current.turnTokenUsage.usageStatus === "partial" &&
        next.turnTokenUsage.usageStatus === "unavailable"))
      ? { turnTokenUsage: current.turnTokenUsage }
      : {}),
  });
}

export const recordedWorktreeCleanup = (thread: OrchestrationV2AppThread) =>
  thread.worktreeCleanupState === undefined
    ? {}
    : { worktreeCleanupState: thread.worktreeCleanupState };

export { normalizeLegacyRollback } from "@hobotnica/shared/orchestrationV2RunMerge";

export type PayloadRow = {
  readonly payload_json: string;
};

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

export type ShellPendingOperatorActionRow = {
  readonly thread_id: string;
  readonly kind: OrchestrationV2PendingOperatorAction["kind"];
  readonly action_id: string;
  readonly request_kind: string;
  readonly created_at: string;
  readonly item_payload_json: string | null;
};

export const encodeTimelineSources = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        threadId: Schema.String,
        id: Schema.NullOr(Schema.String),
        delegated: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
);
export const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
export const isThreadId = Schema.is(ThreadId);
const decodeNullableThreadId = Schema.decodeUnknownEffect(Schema.NullOr(ThreadId));
export const decodeProjectId = Schema.decodeUnknownEffect(ProjectId);
export const decodeEnvironmentId = Schema.decodeUnknownEffect(EnvironmentId);
export const decodeString = Schema.decodeUnknownEffect(Schema.String);
export const isMessageId = Schema.is(MessageId);

export const shellIndexLineage = Effect.fnUntraced(function* (row: {
  readonly relationship_to_parent: string | null;
  readonly parent_thread_id: unknown;
  readonly root_thread_id: unknown;
  readonly side_chat: number | null;
  readonly workflow_step?: number | null;
}) {
  return {
    parentThreadId: yield* decodeNullableThreadId(row.parent_thread_id),
    relationshipToParent:
      row.relationship_to_parent === "fork" || row.relationship_to_parent === "subagent"
        ? row.relationship_to_parent
        : null,
    rootThreadId: yield* decodeThreadId(row.root_thread_id),
    ...(row.side_chat === null ? {} : { sideChat: row.side_chat === 1 }),
    ...(row.workflow_step === 1 ? { workflowStep: true as const } : {}),
  } satisfies OrchestrationV2ThreadShell["lineage"];
});

export const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
export const encodeRowIdList = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Number)),
);

/** `unread` marks a tool row too old to fit in a handoff, so its payload was never loaded. */
export type HandoffHistoryItem =
  | OrchestrationV2TurnItem
  | {
      readonly id: TurnItemId;
      readonly runId: RunId | null;
      readonly ordinal: number;
      readonly unread: true;
    };

/** The types `historicalMessage` renders. */
export const HANDOFF_HISTORY_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "error",
  "run_interrupt_result",
  "file_change",
  "proposed_plan",
  "subagent",
  "todo_list",
  "compaction",
  "dynamic_tool",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const HANDOFF_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
] satisfies ReadonlyArray<(typeof HANDOFF_HISTORY_ITEM_TYPES)[number]>);

// A handoff holds at most 64 KB and one item's header alone costs about 250 bytes, so the newest
// rows of one tool type can already fill it.
const HANDOFF_TOOL_ITEMS_READ = 256;

/** The tool rows of `rows` (oldest first) that are too old to fit in a handoff. */
export function toolRowsPastHandoff<Row extends { readonly type: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlySet<Row> {
  const past = new Set<Row>();
  const read = new Map<string, number>();
  for (const row of rows.toReversed()) {
    if (!HANDOFF_TOOL_ITEM_TYPES.has(row.type)) continue;
    const count = read.get(row.type) ?? 0;
    if (count >= HANDOFF_TOOL_ITEMS_READ) past.add(row);
    else read.set(row.type, count + 1);
  }
  return past;
}

// V8 slices keep the whole source string alive; a copy does not.
const copyText = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");

const HANDOFF_COMMAND_INPUT_CHARS = 2_000;

const limitCommandInput = (text: string) =>
  text.length <= HANDOFF_COMMAND_INPUT_CHARS
    ? text
    : copyText(
        `${text.slice(0, HANDOFF_COMMAND_INPUT_CHARS).replace(/[\uD800-\uDBFF]$/u, "")}\n[truncated]`,
      );

// The budget counts at least one token per character, so a text longer than the token cap never
// fits whole. The excerpt that replaces it keeps both ends, so only its middle can go early.
const limitSubagentText = (text: string, tokenCap: number) => {
  if (text.length <= tokenCap) return text;
  const half = Math.floor(tokenCap / 2);
  const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/u, "");
  const tail = text.slice(-half).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyText(`${head}\n[Middle of subagent text omitted.]\n${tail}`);
};

/** Drops the bodies no handoff or digest renders and shortens the ones they do. */
export function compactHandoffItem(
  item: OrchestrationV2TurnItem,
  tokenCap: number,
): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution": {
      // One extra unit lets limitCommandOutput still see that the output was cut.
      const keep = HANDOFF_COMMAND_OUTPUT_CHARS + 1;
      return {
        ...item,
        input: limitCommandInput(item.input),
        title: item.title === null ? null : limitCommandInput(item.title),
        ...(item.output !== undefined && item.output.length > keep
          ? { output: copyText(item.output.slice(-keep)) }
          : {}),
      };
    }
    case "file_change": {
      const { diffStr: _diff, oldStr: _old, newStr: _new, ...paths } = item;
      return paths;
    }
    case "dynamic_tool": {
      const { output: _output, ...tool } = item;
      return { ...tool, input: null };
    }
    case "file_search":
    case "web_search": {
      const { results: _results, ...search } = item;
      return search;
    }
    case "reasoning":
      return { ...item, text: "" };
    case "subagent": {
      // `historicalMessage` renders only the first of result, progress and prompt that is set.
      const { progress, ...subagent } = item;
      if (item.result !== null)
        return { ...subagent, prompt: "", result: limitSubagentText(item.result, tokenCap) };
      if (progress !== undefined)
        return { ...subagent, prompt: "", progress: limitSubagentText(progress, tokenCap) };
      return { ...subagent, prompt: limitSubagentText(item.prompt, tokenCap) };
    }
    default:
      return item;
  }
}

// Empty filters still scan SQLite rows; short-circuit them, including turnItemTypes: [].
export const matchesNothing = (...filters: ReadonlyArray<ReadonlyArray<unknown> | undefined>) =>
  filters.some((values) => values?.length === 0);

export const encodeThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);
export const encodeThreadUpdatedAt = Schema.encodeEffect(
  OrchestrationV2AppThreadJsonSchema.fields.updatedAt,
);
export const encodeWorktreeCleanupState = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema.fields.worktreeCleanupState.schema),
);

export const encodeWorkspaceArtifact = Schema.encodeEffect(
  Schema.fromJsonString(ChildWorkspaceArtifact),
);
export const encodeRunPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema),
);
export const encodeRestartCancelledBackgroundWork = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.restartCancelledBackgroundWork),
);
export const encodeRunOutput = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema.fields.output),
);
export const encodeRunAttemptPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
export const encodeNodePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
export const encodeSubagentPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
export const encodeProviderSessionPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
export const encodeProviderThreadPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
export const encodeProviderTurnPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
export const encodeRuntimeRequestPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
export const encodeMessagePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJsonSchema),
);
export const encodePlanPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2PlanArtifactSchema),
);
export const encodeTurnItemPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
// The codec every *Json payload schema uses for timestamps, so index columns match payload_json.
export const encodePayloadTimestamp = Schema.encodeEffect(Schema.DateTimeUtcFromString);
export const encodeCheckpointScopePayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
export const encodeContextHandoffPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
export const encodeContextTransferPayload = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

const PullRequestThread = OrchestrationV2AppThreadJsonSchema.mapFields(
  ({
    id,
    projectId,
    lineage,
    createdAt,
    updatedAt,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }) => ({
    id,
    projectId,
    lineage,
    createdAt,
    updatedAt,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }),
);
export const decodePullRequestThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestThread),
);

const forkRunIdsJson = Schema.fromJsonString(Schema.Array(RunId));
export const decodeForkRunIds = Schema.decodeUnknownEffect(forkRunIdsJson);
export const encodeForkRunIds = Schema.encodeEffect(forkRunIdsJson);

export const decodeThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2AppThreadJsonSchema),
);
export const decodeRunPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunJsonSchema),
);
export const decodeRunAttemptPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RunAttemptJsonSchema),
);
export const decodeNodePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJsonSchema),
);
export const decodeSubagentPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2SubagentJsonSchema),
);
export const decodeProviderSessionPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJsonSchema),
);
export const decodeProviderThreadPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJsonSchema),
);
export const decodeProviderTurnPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJsonSchema),
);
export const decodeRuntimeRequestPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2RuntimeRequestJsonSchema),
);
export const decodeMessagePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJsonSchema),
);
export const decodePlanJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2PlanArtifactSchema),
);
export const decodeTurnItemPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJsonSchema),
);
export const decodeValidShellRun = Schema.decodeUnknownEffect(Schema.Literal(0));
export const decodeNullableTimestamp = Schema.decodeUnknownEffect(
  Schema.NullOr(Schema.DateTimeUtcFromString),
);
export const decodeCheckpointScopePayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2CheckpointScopeJsonSchema),
);
export const decodeContextHandoffPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJsonSchema),
);
export const decodeContextTransferPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextTransferJsonSchema),
);

export function parseEncodedPayload(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

export function stringField(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : String(value);
}

export function nullableStringField(
  payload: Record<string, unknown>,
  field: string,
): string | null {
  const value = payload[field];
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : String(value);
}

export function booleanInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

/**
 * Inserts a projection row, or overwrites every non-key column with the incoming value.
 * `merge` replaces that overwrite for columns whose stored value is fenced or merged.
 */
export const upsertProjectionRow = (
  sql: SqlClient.SqlClient,
  table: string,
  key: string,
  row: Readonly<Record<string, unknown>>,
  merge: Readonly<Record<string, Statement.Fragment>> = {},
) => {
  const columns = Object.keys(row);
  return sql`
    INSERT INTO ${sql(table)} (${sql.csv(columns.map((column) => sql`${sql(column)}`))})
    VALUES (${sql.csv(columns.map((column) => sql`${row[column]}`))})
    ON CONFLICT(${sql(key)})
    DO UPDATE SET ${sql.csv(
      columns
        .filter((column) => column !== key)
        .map((column) => sql`${sql(column)} = ${merge[column] ?? sql`excluded.${sql(column)}`}`),
    )}
  `;
};

/**
 * `upsertProjectionRow` for rows that stream: SQLite rewrites every index over a column named in
 * SET, so a repeat of the stored row names only `mutable`. A row whose other columns differ, such
 * as one that moved to another run, takes the full upsert.
 */
export const upsertStreamedProjectionRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  table: string,
  key: string,
  row: Readonly<Record<string, unknown>>,
  mutable: ReadonlyArray<string>,
) {
  const columns = Object.keys(row);
  const guarded = columns.filter((column) => column !== key && !mutable.includes(column));
  const written = yield* sql`
    INSERT INTO ${sql(table)} (${sql.csv(columns.map((column) => sql`${sql(column)}`))})
    VALUES (${sql.csv(columns.map((column) => sql`${row[column]}`))})
    ON CONFLICT(${sql(key)})
    DO UPDATE SET ${sql.csv(mutable.map((column) => sql`${sql(column)} = excluded.${sql(column)}`))}
    WHERE ${sql.and(
      guarded.map((column) => sql`${sql(table)}.${sql(column)} IS excluded.${sql(column)}`),
    )}
    RETURNING 1 AS written
  `;
  if (written.length === 0) yield* upsertProjectionRow(sql, table, key, row);
});

export const decodeRows =
  <A, E>(decode: (json: string) => Effect.Effect<A, E>, threadId: ThreadId) =>
  (rows: ReadonlyArray<PayloadRow>): Effect.Effect<Array<A>, ProjectionStoreReadError> =>
    Effect.forEach(rows, (row) => decode(row.payload_json)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectionStoreReadError({
            threadId,
            cause,
          }),
      ),
    );

function messageIdForTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.messageId;
    default:
      return null;
  }
}

export function sortMessagesByTurnItemOrder(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  messageOrdinals = new Map<string, number>(),
): Array<OrchestrationV2ConversationMessage> {
  for (const turnItem of turnItems) {
    const messageId = messageIdForTurnItem(turnItem);
    if (messageId === null) {
      continue;
    }
    const existing = messageOrdinals.get(messageId);
    if (existing === undefined || turnItem.ordinal < existing) {
      messageOrdinals.set(messageId, turnItem.ordinal);
    }
  }

  return messages.toSorted((left, right) => {
    const leftOrdinal = messageOrdinals.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrdinal = messageOrdinals.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrdinal !== rightOrdinal) {
      return leftOrdinal - rightOrdinal;
    }

    const leftCreatedAt = DateTime.toEpochMillis(left.createdAt);
    const rightCreatedAt = DateTime.toEpochMillis(right.createdAt);
    if (leftCreatedAt !== rightCreatedAt) {
      return leftCreatedAt - rightCreatedAt;
    }

    return left.id.localeCompare(right.id);
  });
}

export function activeLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  return projection.turnItems.filter(isVisible).map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

export function localVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  return activeLocalTurnItems(projection);
}

export function inheritedVisibleTurnItemsFromLocalItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  return items.map((item) => ({
    visibility: "inherited" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

export function withLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    visibleTurnItems: localVisibleTurnItems(projection),
  };
}

export function renumberVisibleTurnItems(
  rows: ReadonlyArray<Omit<OrchestrationV2ProjectedTurnItem, "position">>,
  offset = 0,
): Array<OrchestrationV2ProjectedTurnItem> {
  return rows.map((row, position) => ({ ...row, position: position + offset }));
}

export function makeForkMarkerTurnItem(input: {
  readonly targetProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly sourceThreadId: ThreadId;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Extract<OrchestrationV2TurnItem, { type: "fork" }> {
  const createdAt = input.targetProjection.thread.createdAt;
  return {
    id: TurnItemId.make(`turn-item:fork:${input.targetProjection.thread.id}`),
    threadId: input.targetProjection.thread.id,
    runId: null,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Forked from conversation",
    startedAt: null,
    completedAt: createdAt,
    updatedAt: createdAt,
    type: "fork",
    source: { type: "run", threadId: input.sourceThreadId, runId: input.sourceRunId },
    targetThreadId: input.targetProjection.thread.id,
  };
}

// Keep later rollbacks from hiding inherited history while retaining evidence of undelivered input.
export function createInheritedTurnItemVisibility(
  source: Parameters<typeof createOrchestrationV2TurnItemVisibility>[0],
) {
  const cancelledRunIds = new Set(
    source.attempts
      .filter((attempt) => attempt.status === "cancelled")
      .map((attempt) => attempt.runId),
  );
  return createOrchestrationV2TurnItemVisibility({
    ...source,
    runs: source.runs.flatMap((run) =>
      run.status !== "rolled_back"
        ? [run]
        : cancelledRunIds.has(run.id)
          ? [{ ...run, status: "cancelled" as const }]
          : [],
    ),
  });
}

export function isRolledBackBeforeFork(
  rolledBackAt: DateTime.Utc | null,
  forkCreatedAt: DateTime.Utc,
): boolean {
  return rolledBackAt !== null && DateTime.isLessThan(rolledBackAt, forkCreatedAt);
}

function visibleTurnItemsThroughRun(input: {
  readonly sourceProjection: OrchestrationV2ThreadProjection;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
  readonly inheritedRunIds: ReadonlyArray<RunId>;
}): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  const sourceRun = input.sourceProjection.runs.find((run) => run.id === input.sourceRunId);
  if (sourceRun === undefined) {
    return [];
  }

  const inheritedRunIds = new Set(input.inheritedRunIds);
  const isVisible = createInheritedTurnItemVisibility({
    runs: input.sourceProjection.runs,
    attempts: input.sourceProjection.attempts,
    items: input.sourceProjection.turnItems,
  });
  const inheritedPrefix = input.sourceProjection.visibleTurnItems
    .filter(
      (row) => row.item.threadId !== input.sourceProjection.thread.id || row.item.type === "fork",
    )
    .map((row) => ({
      visibility: "inherited" as const,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: row.item,
    }));
  const localPrefix = inheritedVisibleTurnItemsFromLocalItems(
    input.sourceProjection.turnItems.filter(
      (item) => isVisible(item) && item.runId !== null && inheritedRunIds.has(item.runId),
    ),
  );

  return [...inheritedPrefix, ...localPrefix];
}

// Side chats show only their own rows; the fork transfer carries the parent's context to the model.
export function inheritedRunFork(thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "lineage">) {
  return thread.forkedFrom?.type === "run" && thread.lineage.sideChat !== true
    ? thread.forkedFrom
    : null;
}

export function buildVisibleTurnItems(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly sourceProjection: OrchestrationV2ThreadProjection | null;
  readonly inheritedRowCount?: number;
  readonly inheritedRunIds?: ReadonlyArray<RunId>;
}): Array<OrchestrationV2ProjectedTurnItem> {
  const forkedFrom = inheritedRunFork(input.projection.thread);
  if (
    forkedFrom === null ||
    (input.sourceProjection === null && input.inheritedRowCount === undefined)
  ) {
    return localVisibleTurnItems(input.projection);
  }

  const inherited =
    input.sourceProjection === null
      ? []
      : visibleTurnItemsThroughRun({
          sourceProjection: input.sourceProjection,
          sourceRunId: forkedFrom.runId,
          inheritedRunIds: input.inheritedRunIds ?? [],
        });
  const markerItem = makeForkMarkerTurnItem({
    targetProjection: input.projection,
    sourceThreadId: forkedFrom.threadId,
    sourceRunId: forkedFrom.runId,
  });
  const local = activeLocalTurnItems(input.projection).map((row) => ({
    visibility: "local" as const,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    item: row.item,
  }));

  return renumberVisibleTurnItems(
    [
      ...inherited,
      {
        visibility: "synthetic",
        sourceThreadId: forkedFrom.threadId,
        sourceItemId: markerItem.id,
        item: markerItem,
      },
      ...local,
    ],
    input.inheritedRowCount ?? input.sourceProjection?.visibleTurnItems[0]?.position ?? 0,
  );
}

export function pendingRuntimeRequestSummary(
  request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if (request === null) return null;
  return {
    id: request.id,
    kind: request.kind,
    createdAt: request.createdAt,
    blocking: request.responseCapability.type !== "message",
  };
}

export function secretRequestAsPendingInput(
  item: OrchestrationV2TurnItem | null,
): OrchestrationV2PendingRuntimeRequestSummary | null {
  if ((item?.type !== "secret_request" && item?.type !== "link_request") || item.nodeId === null)
    return null;
  return {
    id: RuntimeRequestId.make(item.id),
    kind: "user_input",
    createdAt: item.startedAt ?? item.updatedAt,
    blocking: true,
    userOnly: true,
  };
}

export const linkCardStillAsks = (
  item: OrchestrationV2TurnItem,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
) =>
  latestUserAuthoredMessageAt === null ||
  !DateTime.isGreaterThan(latestUserAuthoredMessageAt, item.startedAt ?? item.updatedAt);

export function defaultOperatorActionSummary(
  kind: OrchestrationV2PendingOperatorAction["kind"],
  requestKind: string,
): string {
  if (kind === "paused_task") return "Delegated task paused";
  if (kind === "secret") return "Secret required";
  if (kind === "question") return "Question awaiting response";
  return (
    truncateBoundedText(
      `Approval required (${requestKind})`,
      SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS,
    ) ?? "Approval required"
  );
}

export function operatorActionSummaryForTurnItem(
  item: OrchestrationV2TurnItem | null,
  fallback: string,
): string {
  if (item === null) return fallback;
  switch (item.type) {
    case "approval_request":
      return (
        truncateBoundedText(
          item.prompt ?? item.reason ?? item.title,
          SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS,
        ) ?? fallback
      );
    case "user_input_request": {
      const firstQuestion = item.questions[0];
      return (
        truncateBoundedText(
          firstQuestion?.header ?? firstQuestion?.question ?? item.title,
          SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS,
        ) ?? fallback
      );
    }
    case "secret_request":
      // Strict redaction: expose only the operator-facing label, never placeholders or values.
      return (
        truncateBoundedText(item.label, SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS) ?? fallback
      );
    default:
      return fallback;
  }
}

export function sortAndCapPendingOperatorActions(
  actions: ReadonlyArray<OrchestrationV2PendingOperatorAction>,
): {
  readonly count: number;
  readonly actions: ReadonlyArray<OrchestrationV2PendingOperatorAction>;
} {
  if (actions.length === 0) return { count: 0, actions: [] };
  const sorted = actions.toSorted((left, right) => {
    const leftMs = Date.parse(left.createdAt);
    const rightMs = Date.parse(right.createdAt);
    const timeDiff =
      Number.isFinite(leftMs) && Number.isFinite(rightMs)
        ? leftMs - rightMs
        : left.createdAt.localeCompare(right.createdAt);
    return timeDiff || left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id);
  });
  return {
    count: sorted.length,
    actions: sorted.slice(0, SHELL_PENDING_OPERATOR_ACTIONS_MAX_ITEMS),
  };
}

export function providerInstanceHistoryForShell(input: {
  readonly threadId: ThreadId;
  readonly providerThreads: ReadonlyArray<
    OrchestrationV2ThreadProjection["providerThreads"][number]
  >;
}): ReadonlyArray<ProviderInstanceId> {
  const history: Array<ProviderInstanceId> = [];
  for (const providerThread of input.providerThreads
    .filter((thread) => thread.appThreadId === input.threadId && thread.ownerNodeId === null)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
        left.id.localeCompare(right.id),
    )) {
    if (!history.includes(providerThread.providerInstanceId)) {
      history.push(providerThread.providerInstanceId);
    }
  }
  return history;
}

export function activeProviderGoalForShell(
  providerThreads: ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>,
  activeProviderThreadId: OrchestrationV2ThreadProjection["thread"]["activeProviderThreadId"],
): OrchestrationV2ThreadShell["goal"] {
  return providerThreads.find((thread) => thread.id === activeProviderThreadId)?.goal ?? null;
}

export type ShellActivityRunStatus = "preparing" | "running" | "starting" | "waiting";

export type ShellThreadState = {
  readonly thread: OrchestrationV2ThreadProjection["thread"];
  readonly latestRunId: RunId | null;
  readonly latestRunStatus: OrchestrationV2ShellThreadStatus;
  readonly latestRunRequestedAt: DateTime.Utc | null;
  readonly latestRunStartedAt: DateTime.Utc | null;
  readonly latestRunCompletedAt: DateTime.Utc | null;
  readonly latestRunStopRequested: boolean;
  readonly latestRunBackgroundWake: boolean;
  readonly activeRunId: RunId | null;
  readonly blockedOnThreadWait: boolean;
  readonly activityRunStatus: ShellActivityRunStatus | null;
  readonly activityRunStartedAt: DateTime.Utc | null;
  readonly lastError: string | null;
  readonly lastErrorClass: OrchestrationV2ThreadShell["lastErrorClass"];
  readonly lastErrorCode: OrchestrationV2ThreadShell["lastErrorCode"];
  readonly usageLimitResetAt: OrchestrationV2ThreadShell["usageLimitResetAt"];
  readonly pendingRuntimeRequest: OrchestrationV2PendingRuntimeRequestSummary | null;
  readonly activeSubagentCount: number;
  readonly pendingOperatorActionCount: number;
  readonly pendingOperatorActions: ReadonlyArray<OrchestrationV2PendingOperatorAction>;
  readonly latestUserMessageAt: DateTime.Utc | null;
  readonly latestUserAuthoredMessageAt: DateTime.Utc | null;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  readonly providerInstanceHistory: OrchestrationV2ThreadShell["providerInstanceHistory"];
  readonly goal: OrchestrationV2ThreadShell["goal"];
  readonly itemCount: number;
  readonly updatedAt: OrchestrationV2ThreadProjection["updatedAt"];
  readonly runsById: ReadonlyMap<RunId, ShellRun>;
  readonly inheritedRunIds: ReadonlySet<RunId> | null;
  readonly itemCountByRunId: ReadonlyMap<RunId, number>;
};

export function shellStatusFromStoredRunStatus(
  status: string | null,
): OrchestrationV2ShellThreadStatus {
  switch (status) {
    case null:
      return "idle";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
    case "completed":
    case "interrupted":
    case "failed":
    case "cancelled":
    case "rolled_back":
      return status;
    default:
      return "failed";
  }
}

function itemCountThroughRun(input: {
  readonly state: ShellThreadState;
  readonly runId: RunId;
  readonly forkCreatedAt: DateTime.Utc;
  readonly inheritedRunIds: ReadonlySet<RunId> | null;
}): number {
  const runOrdinal = input.state.runsById.get(input.runId)?.ordinal;
  if (runOrdinal === undefined) {
    return 0;
  }

  let count = 0;
  for (const [runId, itemCount] of input.state.itemCountByRunId) {
    const itemRun = input.state.runsById.get(runId);
    if (
      itemRun !== undefined &&
      (input.inheritedRunIds?.has(runId) ??
        (itemRun.ordinal <= runOrdinal &&
          !isRolledBackBeforeFork(itemRun.rolledBackAt, input.forkCreatedAt)))
    ) {
      count += itemCount;
    }
  }
  return count;
}

export function shellForkSourceIds(
  rows: ReadonlyArray<{ readonly forked_from_run_source_thread_id: string | null }>,
): ReadonlyArray<ThreadId> {
  return [
    ...new Set(
      rows.flatMap((row) =>
        isThreadId(row.forked_from_run_source_thread_id)
          ? [row.forked_from_run_source_thread_id]
          : [],
      ),
    ),
  ];
}

export function visibleItemCountForShell(input: {
  readonly threadId: ThreadId;
  readonly statesByThreadId: ReadonlyMap<ThreadId, ShellThreadState>;
  readonly seenThreadIds?: ReadonlySet<ThreadId>;
}): number {
  const state = input.statesByThreadId.get(input.threadId);
  if (state === undefined) {
    return 0;
  }

  const forkedFrom = inheritedRunFork(state.thread);
  if (forkedFrom === null) {
    return state.itemCount;
  }

  const seenThreadIds = input.seenThreadIds ?? new Set<ThreadId>();
  if (seenThreadIds.has(state.thread.id)) {
    return state.itemCount;
  }

  const sourceState = input.statesByThreadId.get(forkedFrom.threadId);
  if (sourceState === undefined) {
    return state.itemCount;
  }

  const inheritedPrefixCount =
    inheritedRunFork(sourceState.thread) !== null
      ? visibleItemCountForShell({
          threadId: sourceState.thread.id,
          statesByThreadId: input.statesByThreadId,
          seenThreadIds: new Set([...seenThreadIds, state.thread.id]),
        }) - sourceState.itemCount
      : 0;

  return (
    inheritedPrefixCount +
    itemCountThroughRun({
      state: sourceState,
      runId: forkedFrom.runId,
      forkCreatedAt: state.thread.createdAt,
      inheritedRunIds: state.inheritedRunIds,
    }) +
    1 +
    state.itemCount
  );
}

/** For optional shell fields whose readers treat absence like null or false. */
export function recordedShellFields<Fields extends Partial<OrchestrationV2ThreadShell>>(
  fields: Fields,
): Partial<Fields> {
  const recorded: Partial<Fields> = {};
  for (const key in fields) {
    const value = fields[key];
    if (value !== null && value !== undefined && value !== false) recorded[key] = value;
  }
  return recorded;
}

export function shellFromState(input: {
  readonly state: ShellThreadState;
  readonly visibleItemCount: number;
}): OrchestrationV2ThreadShell {
  return {
    createdBy: input.state.thread.createdBy,
    creationSource: input.state.thread.creationSource,
    id: input.state.thread.id,
    projectId: input.state.thread.projectId,
    title: input.state.thread.title,
    providerInstanceId: input.state.thread.providerInstanceId,
    modelSelection: input.state.thread.modelSelection,
    runtimeMode: input.state.thread.runtimeMode,
    interactionMode: input.state.thread.interactionMode,
    branch: input.state.thread.branch,
    worktreePath: input.state.thread.worktreePath,
    pullRequests: threadPullRequestsOf(input.state.thread),
    ...(input.state.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: input.state.thread.linkedPullRequest }),
    ...(input.state.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: input.state.thread.branchPullRequest }),
    ...(input.state.thread.issues === undefined ? {} : { issues: input.state.thread.issues }),
    ...(input.state.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: input.state.thread.activeOrderKey }),
    lineage: input.state.thread.lineage,
    forkedFrom: input.state.thread.forkedFrom,
    ...(input.state.thread.contextForkSource === undefined
      ? {}
      : { contextForkSource: input.state.thread.contextForkSource }),
    activeProviderThreadId: input.state.thread.activeProviderThreadId,
    ...(input.state.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: input.state.thread.historyOrigin }),
    ...(input.state.thread.linkOrigin === undefined
      ? {}
      : { linkOrigin: input.state.thread.linkOrigin }),
    ...(input.state.thread.delegatedFrom === undefined
      ? {}
      : { delegatedFrom: input.state.thread.delegatedFrom }),
    ...(input.state.thread.workflowRun === undefined
      ? {}
      : { workflowRun: input.state.thread.workflowRun }),
    latestRunId: input.state.latestRunId,
    latestRunRequestedAt: input.state.latestRunRequestedAt,
    latestRunStartedAt: input.state.latestRunStartedAt,
    latestRunCompletedAt: input.state.latestRunCompletedAt,
    activeRunId: input.state.activeRunId,
    activityRunStatus: input.state.activityRunStatus,
    activityRunStartedAt: input.state.activityRunStartedAt,
    status: input.state.latestRunStatus,
    ...recordedShellFields({
      latestRunStopRequested: input.state.latestRunStopRequested,
      latestRunBackgroundWake: input.state.latestRunBackgroundWake,
      blockedOnThreadWait: input.state.blockedOnThreadWait,
      lastError: input.state.lastError,
      lastErrorClass: input.state.lastErrorClass,
      lastErrorCode: input.state.lastErrorCode,
      usageLimitResetAt: input.state.usageLimitResetAt,
      goal: input.state.goal,
      unsettledAt: input.state.thread.unsettledAt,
      autoSettleDisabledAt: input.state.thread.autoSettleDisabledAt,
      opens: input.state.thread.opens,
      titleRegeneration: input.state.thread.titleRegeneration,
      lastTitleRegeneration: input.state.thread.lastTitleRegeneration,
      limitRecovery: input.state.thread.limitRecovery,
    }),
    pendingRuntimeRequest: input.state.pendingRuntimeRequest,
    activeSubagentCount: input.state.activeSubagentCount,
    pendingOperatorActionCount: input.state.pendingOperatorActionCount,
    ...(input.state.pendingOperatorActions.length > 0
      ? { pendingOperatorActions: input.state.pendingOperatorActions }
      : {}),
    latestVisibleMessage: null,
    latestUserMessageAt: input.state.latestUserMessageAt,
    latestUserAuthoredMessageAt: input.state.latestUserAuthoredMessageAt,
    hasActionableProposedPlan: input.state.hasActionableProposedPlan,
    pendingBackgroundTasks: input.state.pendingBackgroundTasks,
    providerInstanceHistory: input.state.providerInstanceHistory,
    itemCount: input.state.itemCount,
    visibleItemCount: input.visibleItemCount,
    createdAt: input.state.thread.createdAt,
    updatedAt: input.state.updatedAt,
    archivedAt: input.state.thread.archivedAt,
    settledOverride: input.state.thread.settledOverride,
    settledAt: input.state.thread.settledAt,
    ...(input.state.thread.tags?.length ? { tags: input.state.thread.tags } : {}),
    lastVisitedAt: input.state.thread.lastVisitedAt,
    ...recordedWorktreeCleanup(input.state.thread),
    deletedAt: input.state.thread.deletedAt,
  };
}

// Dynamic tool output the client renders inline (HTML, MCP apps, viewed images, delegated
// tasks, messages sent to the user), so its work group never defers. The tool name must be a
// toolName value itself: tool output that only mentions one is ordinary work.
const INLINE_WORK_OUTPUT = new RegExp(
  `htmlRender|${MCP_APP_OUTPUT_KEY}|"viewedImagePath"|sentMessage`,
  "i",
);
const INLINE_TOOL_NAME = /"toolName":"[^"]*(?:delegate.task|send.to.user)"/i;

export const isInlineWorkOutput = (payloadJson: string) =>
  INLINE_WORK_OUTPUT.test(payloadJson) || INLINE_TOOL_NAME.test(payloadJson);

/** A timestamp column, or null when it holds none that can be read. */
export const storedTimestamp = (value: string | null): DateTime.Utc | null =>
  value === null ? null : Option.getOrNull(Option.map(DateTime.make(value), DateTime.toUtc));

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

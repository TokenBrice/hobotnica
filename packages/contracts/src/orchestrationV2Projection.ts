import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  CommandId,
  ForwardCompatibleUnion,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { StoredThreadTags } from "./historicalRecords.ts";
import { ThreadIssueLink } from "./issue.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { ThreadLinkedPullRequest, ThreadPullRequestLink } from "./threadPullRequest.ts";
import {
  OrchestrationV2AppThreadLineage,
  OrchestrationV2ChiefOfStaffScope,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2LimitRecovery,
  OrchestrationV2LinkOrigin,
  OrchestrationV2ThreadHistoryOrigin,
  OrchestrationV2WorkflowOrigin,
  isListedThreadLineage,
} from "./orchestrationV2Core.ts";
import {
  ContextForkSource,
  LenientThreadOpens,
  OrchestrationV2CreationFields,
  OrchestrationV2LastTitleRegeneration,
  projectedTurnItemArray,
  turnItemArray,
} from "./orchestrationV2Internal.ts";
import {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2RunStatus,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
} from "./orchestrationV2Entities.ts";
import { OrchestrationV2ProviderFailureClass } from "./orchestrationV2TurnItems.ts";
import {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "./orchestrationV2Events.ts";

export const RunLedgerRollup = Schema.Struct({
  runs: NonNegativeInt,
  wallMs: NonNegativeInt,
  turnCount: Schema.NullOr(NonNegativeInt),
  inputTokens: Schema.NullOr(NonNegativeInt),
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  outputTokens: Schema.NullOr(NonNegativeInt),
  usageStatus: Schema.Literals(["complete", "partial", "unknown"]),
  pausedCount: NonNegativeInt,
  ackRuns: NonNegativeInt,
});
export type RunLedgerRollup = typeof RunLedgerRollup.Type;

export const OrchestrationV2ThreadProjection = Schema.Struct({
  runLedger: Schema.optionalKey(RunLedgerRollup),
  waveRunLedgers: Schema.optionalKey(Schema.Record(Schema.String, RunLedgerRollup)),
  thread: OrchestrationV2AppThread,
  runs: Schema.Array(OrchestrationV2Run),
  attempts: Schema.Array(OrchestrationV2RunAttempt),
  nodes: Schema.Array(OrchestrationV2ExecutionNode),
  subagents: Schema.Array(OrchestrationV2Subagent),
  providerSessions: Schema.Array(OrchestrationV2ProviderSession),
  providerThreads: Schema.Array(OrchestrationV2ProviderThread),
  providerTurns: Schema.Array(OrchestrationV2ProviderTurn),
  runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequest),
  messages: Schema.Array(OrchestrationV2ConversationMessage),
  plans: Schema.Array(OrchestrationV2PlanArtifact),
  turnItems: turnItemArray(OrchestrationV2TurnItem),
  checkpointScopes: Schema.Array(OrchestrationV2CheckpointScope),
  contextHandoffs: Schema.Array(OrchestrationV2ContextHandoff),
  contextTransfers: Schema.Array(OrchestrationV2ContextTransfer),
  visibleTurnItems: projectedTurnItemArray(
    OrchestrationV2ProjectedTurnItem,
    OrchestrationV2ProjectedTurnItem.mapFields((fields) => ({
      ...fields,
      item: ForwardCompatibleUnion(OrchestrationV2TurnItem.members, "type"),
    })),
  ),
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2ThreadProjection = typeof OrchestrationV2ThreadProjection.Type;

/** Server bookkeeping that no client reads: snapshots omit it and live streams skip its events. */
export const OrchestrationV2ClientThreadProjection = OrchestrationV2ThreadProjection.mapFields(
  Struct.omit(["nodes", "checkpointScopes", "contextHandoffs", "contextTransfers"]),
);
export type OrchestrationV2ClientThreadProjection =
  typeof OrchestrationV2ClientThreadProjection.Type;

export const OrchestrationV2ShellThreadStatus = Schema.Union([
  Schema.Literal("idle"),
  OrchestrationV2RunStatus,
]);
export type OrchestrationV2ShellThreadStatus = typeof OrchestrationV2ShellThreadStatus.Type;

export const OrchestrationV2PendingRuntimeRequestSummary = Schema.Struct({
  id: RuntimeRequestId,
  kind: OrchestrationV2RuntimeRequest.fields.kind,
  createdAt: Schema.DateTimeUtc,
  /** False for async questions the run keeps working past. Absent from older servers. */
  blocking: Schema.optional(Schema.Boolean),
  /** Secret and link cards: only the user can answer them, never a coordinating agent. */
  userOnly: Schema.optional(Schema.Boolean),
});
export type OrchestrationV2PendingRuntimeRequestSummary =
  typeof OrchestrationV2PendingRuntimeRequestSummary.Type;

export const SHELL_PENDING_OPERATOR_ACTIONS_MAX_ITEMS = 8;
export const SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS = 160;
export const SHELL_ACTIVE_THREAD_WATCHES_MAX_ITEMS = 32;

export const OrchestrationV2ActiveThreadWatchSummary = Schema.Struct({
  watchId: TrimmedNonEmptyString,
  targetThreadId: ThreadId,
  wakeGroup: Schema.optionalKey(TrimmedNonEmptyString),
});
export type OrchestrationV2ActiveThreadWatchSummary =
  typeof OrchestrationV2ActiveThreadWatchSummary.Type;

export const OrchestrationV2PendingOperatorAction = Schema.Struct({
  kind: Schema.Literals(["approval", "question", "secret", "paused_task"]),
  id: TrimmedNonEmptyString,
  summary: Schema.String.check(Schema.isMaxLength(SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS)),
  createdAt: IsoDateTime,
});
export type OrchestrationV2PendingOperatorAction = typeof OrchestrationV2PendingOperatorAction.Type;

export const OrchestrationV2LatestVisibleMessageSummary = Schema.Struct({
  id: MessageId,
  role: OrchestrationV2ConversationMessage.fields.role,
  text: Schema.String,
  updatedAt: Schema.DateTimeUtc,
});
export type OrchestrationV2LatestVisibleMessageSummary =
  typeof OrchestrationV2LatestVisibleMessageSummary.Type;

export const OrchestrationV2ThreadShell = Schema.Struct({
  worktreeCleanupState: OrchestrationV2AppThread.fields.worktreeCleanupState,
  chiefOfStaffScope: Schema.optionalKey(OrchestrationV2ChiefOfStaffScope),
  launchedByThreadId: Schema.optionalKey(ThreadId),
  activeThreadWatches: Schema.optionalKey(
    Schema.Array(OrchestrationV2ActiveThreadWatchSummary).check(
      Schema.isMaxLength(SHELL_ACTIVE_THREAD_WATCHES_MAX_ITEMS),
    ),
  ),
  ...OrchestrationV2CreationFields,
  id: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  providerInstanceId: ProviderInstanceId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  linkedPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  branchPullRequest: Schema.optional(Schema.NullOr(ThreadLinkedPullRequest)),
  /** Issues linked to this thread; optional so pre-linking servers still decode. */
  issues: Schema.optional(Schema.Array(ThreadIssueLink)),
  lineage: OrchestrationV2AppThreadLineage,
  contextForkSource: Schema.optionalKey(Schema.NullOr(ContextForkSource)),
  forkedFrom: OrchestrationV2AppThread.fields.forkedFrom,
  activeProviderThreadId: Schema.NullOr(ProviderThreadId),
  historyOrigin: Schema.optional(OrchestrationV2ThreadHistoryOrigin),
  linkOrigin: Schema.optional(OrchestrationV2LinkOrigin),
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
  latestRunId: Schema.NullOr(RunId),
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  latestRunStopRequested: Schema.optional(Schema.Boolean),
  /** The latest run answers a background-work progress wake, like a Monitor line, not a terminal one. Absent from older servers. */
  latestRunBackgroundWake: Schema.optional(Schema.Boolean),
  activeRunId: Schema.NullOr(RunId),
  activityRunStartedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  activityRunStatus: Schema.optional(
    Schema.NullOr(Schema.Literals(["preparing", "starting", "running", "waiting"])),
  ),
  blockedOnThreadWait: Schema.optional(Schema.Boolean),
  status: OrchestrationV2ShellThreadStatus,
  lastError: Schema.optional(Schema.NullOr(Schema.String)),
  lastErrorClass: Schema.optional(Schema.NullOr(OrchestrationV2ProviderFailureClass)),
  lastErrorCode: Schema.optional(Schema.NullOr(Schema.String)),
  usageLimitResetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  pendingRuntimeRequest: Schema.NullOr(OrchestrationV2PendingRuntimeRequestSummary),
  activeSubagentCount: Schema.optional(NonNegativeInt).pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  pendingOperatorActionCount: Schema.optional(NonNegativeInt).pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  pendingOperatorActions: Schema.optional(
    Schema.Array(OrchestrationV2PendingOperatorAction).check(
      Schema.isMaxLength(SHELL_PENDING_OPERATOR_ACTIONS_MAX_ITEMS),
    ),
  ),
  /** Always null from current servers: clients that predate the optional key fail without it. */
  latestVisibleMessage: Schema.optionalKey(
    Schema.NullOr(OrchestrationV2LatestVisibleMessageSummary),
  ),
  latestUserMessageAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Excludes wakes and agent messages that advance latestUserMessageAt through the user role. */
  latestUserAuthoredMessageAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  hasActionableProposedPlan: Schema.Boolean,
  pendingBackgroundTasks: Schema.optional(Schema.Array(OrchestrationV2PendingBackgroundTask)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  providerInstanceHistory: Schema.optional(Schema.Array(ProviderInstanceId)).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  goal: Schema.optional(Schema.NullOr(OrchestrationV2ProviderGoal)),
  itemCount: NonNegativeInt,
  visibleItemCount: NonNegativeInt,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  archivedAt: Schema.NullOr(Schema.DateTimeUtc),
  settledOverride: Schema.NullOr(Schema.Literals(["settled", "active"])),
  settledAt: Schema.NullOr(Schema.DateTimeUtc),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  limitRecovery: Schema.optional(Schema.NullOr(OrchestrationV2LimitRecovery)),
  autoSettleDisabledAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  activeOrderKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Absent on threads written before tags existed; read as empty. */
  tags: Schema.optional(StoredThreadTags),
  lastVisitedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  opens: Schema.optional(LenientThreadOpens),
  titleRegeneration: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        requestId: CommandId,
        startedAt: Schema.DateTimeUtc,
      }),
    ),
  ),
  lastTitleRegeneration: Schema.optional(Schema.NullOr(OrchestrationV2LastTitleRegeneration)),
  deletedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type OrchestrationV2ThreadShell = typeof OrchestrationV2ThreadShell.Type;

const LIVE_SHELL_STATUSES: ReadonlySet<OrchestrationV2ShellThreadStatus> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * A subagent child that can still need the user or hold its parent. Shells that omit idle children
 * keep these, so every reader of live child rows (pending requests, working parents, background
 * work) still finds them.
 */
export function isLiveSubagentShell(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "status"
    | "pendingRuntimeRequest"
    | "pendingOperatorActionCount"
    | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    (thread.activityRunStatus ?? null) !== null ||
    LIVE_SHELL_STATUSES.has(thread.status) ||
    thread.pendingRuntimeRequest !== null ||
    (thread.pendingOperatorActionCount ?? 0) > 0 ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0
  );
}

/**
 * A settled top-level thread settled before `beforeMs`. Shells that omit older settled threads
 * count every such thread, so the server and clients share this one rule.
 */
export function isOlderSettledThreadShell(
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "settledOverride" | "settledAt"> & {
    readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"] | null;
    readonly hasDelegatedFrom?: boolean | undefined;
  },
  beforeMs: number,
): boolean {
  return (
    isListedThreadLineage(thread.lineage) &&
    thread.hasDelegatedFrom !== true &&
    thread.delegatedFrom == null &&
    thread.settledOverride === "settled" &&
    thread.settledAt !== null &&
    DateTime.toEpochMillis(thread.settledAt) < beforeMs
  );
}

export const OrchestrationV2OlderSettledCount = Schema.Struct({
  projectId: ProjectId,
  count: NonNegativeInt,
});
export type OrchestrationV2OlderSettledCount = typeof OrchestrationV2OlderSettledCount.Type;

/**
 * Snapshots that leave out older settled threads (`omitOlderSettled`) name the cut and count, per
 * project, every thread `isOlderSettledThreadShell` matches, sent or not. `asOfSequence` is the
 * snapshot's own sequence: the counts are exact until a later change.
 */
export const OrchestrationV2OlderSettledThreads = Schema.Struct({
  before: IsoDateTime,
  asOfSequence: NonNegativeInt,
  counts: Schema.Array(OrchestrationV2OlderSettledCount),
});
export type OrchestrationV2OlderSettledThreads = typeof OrchestrationV2OlderSettledThreads.Type;

export const OrchestrationV2ThreadShellSnapshot = Schema.Struct({
  schemaVersion: PositiveInt,
  snapshotSequence: NonNegativeInt,
  threads: Schema.Array(OrchestrationV2ThreadShell),
  archivedThreads: Schema.Array(OrchestrationV2ThreadShell),
});
export type OrchestrationV2ThreadShellSnapshot = typeof OrchestrationV2ThreadShellSnapshot.Type;

export const OrchestrationV2ShellSnapshot = Schema.Struct({
  ...OrchestrationV2ThreadShellSnapshot.fields,
  projects: Schema.Array(OrchestrationProjectShell),
  olderSettled: Schema.optionalKey(OrchestrationV2OlderSettledThreads),
});
export type OrchestrationV2ShellSnapshot = typeof OrchestrationV2ShellSnapshot.Type;

/** The HTTP shell snapshot. `projectIdentities` names its repository identities; see `knownProjectIdentities`. */
export const OrchestrationV2ShellHttpSnapshot = Schema.Struct({
  ...OrchestrationV2ShellSnapshot.fields,
  projectIdentities: Schema.optionalKey(Schema.String),
});
export type OrchestrationV2ShellHttpSnapshot = typeof OrchestrationV2ShellHttpSnapshot.Type;

/**
 * The HTTP shell route's answer to `resumeFrom` when the socket can replay from that cursor:
 * the client keeps its rows and subscribes from the cursor.
 */
export const OrchestrationV2ShellResumable = Schema.Struct({
  resumable: Schema.Literal(true),
});
export type OrchestrationV2ShellResumable = typeof OrchestrationV2ShellResumable.Type;

export const OrchestrationV2ShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("synchronized"),
    /** Sent only after a complete replay: every event through here was delivered or filtered out. */
    throughSequence: Schema.optionalKey(NonNegativeInt),
  }),
  /**
   * The only item of a resume the server cannot replay when the client asked for
   * `httpSnapshotFallback`: load the HTTP snapshot and subscribe again from its cursor.
   */
  Schema.Struct({
    kind: Schema.Literal("snapshot-required"),
  }),
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationV2ShellSnapshot,
    resolvedRepositoryIdentityRoots: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal("project.updated"),
    sequence: NonNegativeInt,
    project: OrchestrationProjectShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("project.removed"),
    sequence: NonNegativeInt,
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.updated"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    thread: OrchestrationV2ThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread.removed"),
    sequence: NonNegativeInt,
    location: Schema.Literals(["active", "archive"]),
    threadId: ThreadId,
  }),
]);
export type OrchestrationV2ShellStreamItem = typeof OrchestrationV2ShellStreamItem.Type;

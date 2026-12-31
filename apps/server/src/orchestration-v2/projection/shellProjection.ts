import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import { truncateBoundedText } from "../subagentDiagnostics.ts";
import {
  type OrchestrationV2ActiveThreadWatchSummary,
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingOperatorAction,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  SHELL_PENDING_OPERATOR_ACTION_SUMMARY_MAX_CHARS,
  SHELL_PENDING_OPERATOR_ACTIONS_MAX_ITEMS,
  type RunId,
  RuntimeRequestId,
  type ThreadId,
  type ProviderInstanceId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ShellRun } from "./types.ts";
import { decodeThreadId, isThreadId, decodeNullableThreadId } from "./codecs.ts";
import { isRolledBackBeforeFork, inheritedRunFork } from "./timelineVisibility.ts";

export const recordedWorktreeCleanup = (thread: OrchestrationV2AppThread) =>
  thread.worktreeCleanupState === undefined
    ? {}
    : { worktreeCleanupState: thread.worktreeCleanupState };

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
  readonly activeThreadWatches: ReadonlyArray<OrchestrationV2ActiveThreadWatchSummary>;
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
export function recordedShellFields<
  Fields extends {
    readonly [Key in keyof OrchestrationV2ThreadShell]?:
      | OrchestrationV2ThreadShell[Key]
      | undefined;
  },
>(fields: Fields): { [Key in keyof Fields]?: NonNullable<Fields[Key]> } {
  const recorded: { [Key in keyof Fields]?: NonNullable<Fields[Key]> } = {};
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
      chiefOfStaffScope: input.state.thread.chiefOfStaffScope,
      launchedByThreadId: input.state.thread.launchedByThreadId,
    }),
    pendingRuntimeRequest: input.state.pendingRuntimeRequest,
    activeSubagentCount: input.state.activeSubagentCount,
    ...(input.state.activeThreadWatches.length > 0
      ? { activeThreadWatches: input.state.activeThreadWatches }
      : {}),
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

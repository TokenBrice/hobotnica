// In-memory twin of the SQL thread shell, so tests can check the shell a projection implies.
import {
  latestRootProviderFailure,
  threadErrorSummary,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import type {
  OrchestrationV2PendingOperatorAction,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import {
  idleCompactionOf,
  isOrchestrationV2WorkActive,
  orchestrationV2RunWorkStartedAt,
  RunId,
} from "@hobotnica/contracts";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
} from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import {
  type ShellActivityRunStatus,
  activeLocalTurnItems,
  activeProviderGoalForShell,
  defaultOperatorActionSummary,
  linkCardStillAsks,
  operatorActionSummaryForTurnItem,
  recordedShellFields,
  pendingRuntimeRequestSummary,
  providerInstanceHistoryForShell,
  recordedWorktreeCleanup,
  secretRequestAsPendingInput,
  sortAndCapPendingOperatorActions,
} from "../projection/helpers.ts";
import { projectionShellLatestRun } from "../ProjectionStore.ts";

/**
 * A secret card is answered while its agent waits in the run. A link card's
 * agent asked without waiting, so the card waits on the user after its run,
 * until the user writes in the thread again and so has moved past it.
 */
const waitsOnUser = (
  item: OrchestrationV2TurnItem,
  liveRunIds: ReadonlySet<RunId>,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
) =>
  (item.type === "link_request" && linkCardStillAsks(item, latestUserAuthoredMessageAt)) ||
  (item.type === "secret_request" && item.runId !== null && liveRunIds.has(item.runId));

function pendingOperatorActionsFromProjection(
  projection: OrchestrationV2ThreadProjection,
  liveRunIds: ReadonlySet<RunId>,
): {
  readonly count: number;
  readonly actions: ReadonlyArray<OrchestrationV2PendingOperatorAction>;
} {
  const isSubagentThread = projection.thread.lineage.relationshipToParent === "subagent";
  const latestItemByRequestId = new Map<string, OrchestrationV2TurnItem>();
  for (const item of projection.turnItems) {
    if (item.type !== "approval_request" && item.type !== "user_input_request") continue;
    const prior = latestItemByRequestId.get(item.requestId);
    if (
      prior === undefined ||
      DateTime.toEpochMillis(item.updatedAt) > DateTime.toEpochMillis(prior.updatedAt) ||
      (DateTime.toEpochMillis(item.updatedAt) === DateTime.toEpochMillis(prior.updatedAt) &&
        item.id.localeCompare(prior.id) > 0)
    ) {
      latestItemByRequestId.set(item.requestId, item);
    }
  }
  const actions: Array<OrchestrationV2PendingOperatorAction> = [];
  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    if (isSubagentThread && request.kind === "user_input") continue;
    const kind = request.kind === "user_input" ? ("question" as const) : ("approval" as const);
    const fallback = defaultOperatorActionSummary(kind, request.kind);
    actions.push({
      kind,
      id: request.id,
      summary: operatorActionSummaryForTurnItem(
        latestItemByRequestId.get(request.id) ?? null,
        fallback,
      ),
      createdAt: DateTime.formatIso(request.createdAt),
    });
  }
  for (const item of projection.turnItems) {
    if (
      item.type !== "secret_request" ||
      item.status !== "waiting" ||
      item.secretStatus !== "pending" ||
      item.runId === null ||
      !liveRunIds.has(item.runId)
    ) {
      continue;
    }
    actions.push({
      kind: "secret",
      id: item.id,
      summary: operatorActionSummaryForTurnItem(item, "Secret required"),
      createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
    });
  }
  for (const task of projection.subagents) {
    if (task.origin !== "app_owned" || task.workState !== "paused") continue;
    actions.push({
      kind: "paused_task",
      id: task.id,
      summary: "Delegated task paused",
      createdAt: DateTime.formatIso(task.updatedAt),
    });
  }
  return sortAndCapPendingOperatorActions(actions);
}

export function threadShellFromProjection(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadShell {
  const { providerSession, runs, latestRun } = projectionShellLatestRun(projection);
  const activeRun =
    runs
      .filter(isInterruptibleRunForShell)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  const activityRun =
    runs.filter(isActivityRunForShell).toSorted((left, right) => right.ordinal - left.ordinal)[0] ??
    null;
  const liveRunIds = new Set(runs.filter(isActivityRunForShell).map((run) => run.id));
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  let pendingRuntimeRequest = pendingRuntimeRequestSummary(
    projection.runtimeRequests
      .filter((request) => request.status === "pending")
      .toSorted(
        (left, right) =>
          Number(left.kind === "user_input") - Number(right.kind === "user_input") ||
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
          left.id.localeCompare(right.id),
      )[0] ?? null,
  );

  const userMessages = projection.messages
    .filter((message) => message.role === "user" && idleCompactionOf(message) === undefined)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
  const latestUserAuthoredMessageAt =
    userMessages.find((message) => message.createdBy === "user")?.updatedAt ?? null;
  if (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") {
    const waitingCard = secretRequestAsPendingInput(
      projection.turnItems
        .filter(
          (item) =>
            item.status === "waiting" && waitsOnUser(item, liveRunIds, latestUserAuthoredMessageAt),
        )
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
        )[0] ?? null,
    );
    if (
      waitingCard !== null &&
      (pendingRuntimeRequest === null ||
        DateTime.toEpochMillis(waitingCard.createdAt) >=
          DateTime.toEpochMillis(pendingRuntimeRequest.createdAt))
    ) {
      pendingRuntimeRequest = waitingCard;
    }
  }
  const latestUserMessage = userMessages[0] ?? null;
  const pendingOperatorActions = pendingOperatorActionsFromProjection(projection, liveRunIds);
  const pendingBackgroundTasks = derivePendingBackgroundWork({
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs,
    pullRequests: projection.thread.pullRequests,
  });
  return {
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    id: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    pullRequests: threadPullRequestsOf(projection.thread),
    ...(projection.thread.linkedPullRequest === undefined
      ? {}
      : { linkedPullRequest: projection.thread.linkedPullRequest }),
    ...(projection.thread.branchPullRequest === undefined
      ? {}
      : { branchPullRequest: projection.thread.branchPullRequest }),
    ...(projection.thread.issues === undefined ? {} : { issues: projection.thread.issues }),
    ...(projection.thread.activeOrderKey === undefined
      ? {}
      : { activeOrderKey: projection.thread.activeOrderKey }),
    lineage: projection.thread.lineage,
    forkedFrom: projection.thread.forkedFrom,
    ...(projection.thread.contextForkSource === undefined
      ? {}
      : { contextForkSource: projection.thread.contextForkSource }),
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    ...(projection.thread.historyOrigin === undefined
      ? {}
      : { historyOrigin: projection.thread.historyOrigin }),
    ...(projection.thread.linkOrigin === undefined
      ? {}
      : { linkOrigin: projection.thread.linkOrigin }),
    ...(projection.thread.delegatedFrom === undefined
      ? {}
      : { delegatedFrom: projection.thread.delegatedFrom }),
    ...(projection.thread.workflowRun === undefined
      ? {}
      : { workflowRun: projection.thread.workflowRun }),
    latestRunId: latestRun?.id ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    activeRunId: activeRun?.id ?? null,
    activityRunStatus: activityRun?.status ?? null,
    activityRunStartedAt:
      activityRun === null ? null : orchestrationV2RunWorkStartedAt(activityRun),
    status: latestRun?.status ?? "idle",
    ...recordedShellFields({
      latestRunStopRequested:
        latestRun != null &&
        projection.turnItems.some(
          (item) => item.runId === latestRun.id && item.type === "run_interrupt_request",
        ),
      latestRunBackgroundWake:
        latestRun != null && isBackgroundWakeRunForShell(latestRun, projection),
      blockedOnThreadWait: deriveBlockedOnThreadWait({
        activeRun,
        turnItems: projection.turnItems,
      }),
      ...threadErrorSummary(
        latestRootProviderFailure(latestRun, projection.turnItems),
        providerSession?.lastError ?? null,
      ),
      goal: activeProviderGoalForShell(
        projection.providerThreads,
        projection.thread.activeProviderThreadId,
      ),
      unsettledAt: projection.thread.unsettledAt,
      autoSettleDisabledAt: projection.thread.autoSettleDisabledAt,
      opens: projection.thread.opens,
      titleRegeneration: projection.thread.titleRegeneration,
      lastTitleRegeneration: projection.thread.lastTitleRegeneration,
      limitRecovery: projection.thread.limitRecovery,
      chiefOfStaffScope: projection.thread.chiefOfStaffScope,
      launchedByThreadId: projection.thread.launchedByThreadId,
    }),
    pendingRuntimeRequest,
    activeSubagentCount: projection.subagents.filter(
      (subagent) =>
        isOrchestrationV2WorkActive(subagent.status) &&
        (subagent.runId === null || !rolledBackRunIds.has(subagent.runId)),
    ).length,
    pendingOperatorActionCount: pendingOperatorActions.count,
    ...(pendingOperatorActions.actions.length > 0
      ? { pendingOperatorActions: pendingOperatorActions.actions }
      : {}),
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessage?.updatedAt ?? null,
    latestUserAuthoredMessageAt,
    hasActionableProposedPlan: projection.plans.some(
      (plan) => plan.kind === "proposed_plan" && plan.status === "active",
    ),
    pendingBackgroundTasks: [...pendingBackgroundTasks],
    providerInstanceHistory: providerInstanceHistoryForShell({
      threadId: projection.thread.id,
      providerThreads: projection.providerThreads,
    }),
    itemCount: activeLocalTurnItems(projection).length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: projection.thread.createdAt,
    updatedAt: projection.thread.updatedAt,
    archivedAt: projection.thread.archivedAt,
    settledOverride: projection.thread.settledOverride,
    settledAt: projection.thread.settledAt,
    ...(projection.thread.tags?.length ? { tags: projection.thread.tags } : {}),
    lastVisitedAt: projection.thread.lastVisitedAt,
    ...recordedWorktreeCleanup(projection.thread),
    deletedAt: projection.thread.deletedAt,
  };
}

const BACKGROUND_WAKE_SOURCE_KINDS = new Set(["background_task", "command", "monitor"]);

function isBackgroundWakeRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return (
    message?.delegatedCompletion === undefined &&
    // Only progress wakes; a terminal one ("Command … finished") is the work reporting its end.
    message?.notification?.outcome === "updated" &&
    BACKGROUND_WAKE_SOURCE_KINDS.has(message.notification.source.kind) &&
    // A follow-up the user steered into the wake makes the run theirs.
    !projection.messages.some(
      (candidate) => candidate.runId === run.id && candidate.createdBy === "user",
    )
  );
}

function isInterruptibleRunForShell(run: OrchestrationV2ThreadProjection["runs"][number]): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

function isActivityRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
): run is OrchestrationV2ThreadProjection["runs"][number] & {
  readonly status: ShellActivityRunStatus;
} {
  return isInterruptibleRunForShell(run) || run.status === "waiting";
}

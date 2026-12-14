import {
  type RunId,
  type NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpWaveStatusResult,
  type OrchestratorMcpThreadTimelineItem,
  ProviderRequestKind,
  type ThreadId,
} from "@hobotnica/contracts";
import {
  latestRootProviderFailure,
  runRanAfter,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DELEGATED_FORK_EMPTY } from "../../orchestration-v2/ContextHandoffService.ts";
import {
  decodeDelegatedTaskRow,
  deriveDelegatedTaskPhase,
  lifecycleHasActiveWork,
} from "../../orchestration-v2/orchestrator/delegatedTaskReducer.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@hobotnica/provider-core/server/subagentProjection";
import {
  delegatedTaskAwaitsWork,
  isUndeliveredCapContinuationFailure,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type { McpThreadInvocationScope } from "../McpInvocationContext.ts";
import { errorMessage, failure, mapThreadManagementFailure, stableCommandId } from "./access.ts";
import { runExecutedModel } from "./resultFormat.ts";
import type { makeAccess } from "./access.ts";

const MAX_LISTED_TASKS = 10;

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run === undefined ? undefined : runOutcome(run)) {
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "running":
    case undefined:
      return "running";
  }
}

export function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      !(run.status === "queued" && run.queueHeld === true) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

export function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export function taskReadIsActionable(prepared: {
  readonly result: OrchestratorMcpDelegateTaskResult;
  /** The server still owes an automatic continuation for this pause. */
  readonly autoContinuing: boolean;
}): boolean {
  return (
    isTerminalTaskStatus(prepared.result.status) ||
    prepared.result.hasPendingQuestion ||
    prepared.result.pendingApproval !== null ||
    (prepared.result.status === "paused" && !prepared.autoContinuing)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);

function pendingTaskApproval(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests">,
  taskId: NodeId,
  originalRun: OrchestrationV2Run | undefined,
) {
  const taskRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          !ThreadManagementService.isTerminalRunStatus(run.status) &&
          (run.delegatedTaskId === taskId ||
            // Legacy tasks own only their original run, not later turns in the child thread.
            (run.delegatedTaskId === undefined && run.id === originalRun?.id)),
      )
      .map((run) => run.id),
  );
  let approval: OrchestratorMcpDelegateTaskResult["pendingApproval"] = null;
  let oldestCreatedAt = Infinity;
  for (const request of child.runtimeRequests) {
    if (
      request.status !== "pending" ||
      request.responseCapability.type !== "live" ||
      !isApprovalRequestKind(request.kind)
    ) {
      continue;
    }
    const runId = child.nodes.find((node) => node.id === request.nodeId)?.runId;
    if (runId === undefined || runId === null || !taskRunIds.has(runId)) continue;
    const createdAt = DateTime.toEpochMillis(request.createdAt);
    if (createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
      approval = { requestId: request.id, kind: request.kind, runId };
    }
  }
  return approval;
}

/** Every task `directAppOwnedChildTasks` can return, so callers load only those. */
export function directChildTaskIds(
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<NodeId> {
  const ids = new Set<NodeId>();
  if (target.thread.forkedFrom?.type === "node") ids.add(target.thread.forkedFrom.nodeId);
  for (const run of target.runs) {
    if (returnedRunIds.has(run.id) && run.delegatedTaskId !== undefined) {
      ids.add(run.delegatedTaskId);
    }
  }
  return [...ids];
}

export function directAppOwnedChildTasks(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  returnedRunIds: ReadonlySet<RunId | null>,
): ReadonlyArray<OrchestrationV2Subagent> {
  if (
    target.thread.lineage.parentThreadId !== parent.thread.id ||
    target.thread.lineage.relationshipToParent !== "subagent"
  ) {
    return [];
  }
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.id ===
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined) &&
      task.childThreadId === target.thread.id,
  );
  const taskIds = new Set(
    target.runs
      .filter((run) => returnedRunIds.has(run.id))
      .map((run) => run.delegatedTaskId ?? original?.id),
  );
  return parent.subagents.filter(
    (task) =>
      taskIds.has(task.id) &&
      task.origin === "app_owned" &&
      task.childThreadId === target.thread.id,
  );
}

// The child's transfers include the results it sent, so the parent's transfers are never read.
export function taskResultTransfer(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
) {
  const originalRun = delegatedTaskRun(child, task);
  const resultRunIds = new Set(
    child.runs
      .filter(
        (run) =>
          run.delegatedTaskId === task.id ||
          (originalRun?.delegatedTaskId === undefined && run.delegatedTaskId === undefined),
      )
      .map((run) => run.id),
  );
  if (originalRun !== undefined) resultRunIds.add(originalRun.id);
  return child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      ((transfer.sourcePoint.runId !== undefined && resultRunIds.has(transfer.sourcePoint.runId)) ||
        (transfer.sourcePoint.runId === undefined && originalRun?.delegatedTaskId === undefined)),
  );
}

/**
 * The run whose root failure a settled task's result reports: the source of the task's own result
 * transfer. Ownership is settled before the transfer is chosen, so a task never reports another
 * task's failure; a transfer that records no run, or names one the child lacks, yields no source.
 */
export function taskFailureSourceRun(
  parentThreadId: ThreadId,
  child: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "contextTransfers" | "messages">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const forkedFrom = child.thread.forkedFrom;
  if (forkedFrom?.type !== "node") return undefined;
  const taskRuns = delegatedTaskRuns(child, task.id);
  let owned: ReadonlyArray<OrchestrationV2Run>;
  if (taskRuns.length > 0) {
    owned = taskRuns;
  } else if (task.id === forkedFrom.nodeId) {
    // The untagged original owns the child's untagged runs, minus the completion wakes of work
    // its follow-ups started.
    const followupTaskIds = new Set(
      child.runs.flatMap((run) =>
        run.delegatedTaskId === undefined || run.delegatedTaskId === task.id
          ? []
          : [run.delegatedTaskId],
      ),
    );
    const followupRunIds = new Set(
      [...followupTaskIds].flatMap((taskId) =>
        delegatedTaskRuns(child, taskId).map((run) => run.id),
      ),
    );
    owned = child.runs.filter(
      (run) => run.delegatedTaskId === undefined && !followupRunIds.has(run.id),
    );
  } else {
    return undefined;
  }
  const ownedRunIds = new Set(owned.map((run) => run.id));
  const transfer = child.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === task.childThreadId &&
      transfer.targetThreadId === parentThreadId &&
      transfer.sourcePoint.runId !== undefined &&
      ownedRunIds.has(transfer.sourcePoint.runId),
  );
  return owned.find((run) => run.id === transfer?.sourcePoint.runId);
}

export function pageIncludesTerminalTaskResult(input: {
  readonly parentThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "messages" | "turnItems" | "providerTurns"
  >;
}): boolean {
  const transfer = taskResultTransfer(input.parentThreadId, input.target, input.task);
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = subagentResultForRun(input.target, run);
  if (result.messageId === null && result.turnItemId === null) return false;

  const onPage = (matches: (item: OrchestratorMcpThreadTimelineItem) => boolean) =>
    input.items.some(
      (item) =>
        item.sourceThreadId === input.target.thread.id &&
        matches(item) &&
        item.text !== null &&
        !item.textTruncated,
    );
  // The result ends with the stop reason, so the page shows it only when it has both.
  const notice = subagentStopNotice(input.target, run);
  return (
    onPage(
      (item) =>
        (result.turnItemId !== null && item.itemId === result.turnItemId) ||
        (result.messageId !== null &&
          item.type === "assistant_message" &&
          item.messageId === result.messageId),
    ) &&
    (notice === undefined || onPage((item) => item.itemId === notice.id))
  );
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
  awaitingContinuationRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = new Set(
    projection.messages
      .filter((message) => message.notification?.source.kind === "monitor")
      .map((message) => message.runId),
  );
  // A restart-cut run, and each cut run before it in the chain, has no outcome while a
  // continuation is pending, live, or ran to a result.
  const runsById = new Map(projection.runs.map((run) => [run.id, run]));
  const supersededRunIds = new Set<RunId>();
  const supersede = (runId: RunId | undefined) => {
    let id = runId;
    while (id !== undefined && !supersededRunIds.has(id)) {
      supersededRunIds.add(id);
      id = runsById.get(id)?.restartContinuationOfRunId;
    }
  };
  supersede(awaitingContinuationRun?.id);
  for (const run of projection.runs) {
    if (
      !ThreadManagementService.isTerminalRunStatus(run.status) ||
      (run.status !== "rolled_back" && run.startedAt !== null)
    )
      supersede(run.restartContinuationOfRunId);
  }
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        !supersededRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || runRanAfter(run, latest) ? run : latest),
      undefined,
    );
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

export const makeTaskResults = (
  threadManagement: ThreadManagementService.ThreadManagementService["Service"],
  access: ReturnType<typeof makeAccess>,
) => {
  const {
    getWave,
    loadCallerRecords,
    loadTasks,
    loadThreadRecords,
    requestKey,
    requireCapability,
  } = access;

  const taskNotFound = Effect.fn("OrchestratorMcpService.taskNotFound")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
  ): Effect.fn.Return<never, OrchestratorMcpFailure> {
    const { subagents } = yield* loadThreadRecords(scope.thread.threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const open = subagents.filter(
      (task) =>
        task.origin === "app_owned" &&
        (task.childThreadId !== null || task.remoteChild !== undefined),
    );
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => (task.title ? `${task.id} (${task.title})` : task.id))
      .join(", ");
    const more =
      open.length > MAX_LISTED_TASKS ? `, and ${open.length - MAX_LISTED_TASKS} more` : "";
    return yield* failure(
      "task_not_found",
      `No delegated task with id ${taskId} exists on thread ${scope.thread.threadId}. ` +
        (open.length === 0
          ? "This thread has no open delegated tasks."
          : `Open delegated tasks on this thread: ${listed}${more}.`),
    );
  });

  const isTaskOn = (task: OrchestrationV2Subagent, threadId: ThreadId) =>
    task.threadId === threadId &&
    task.origin === "app_owned" &&
    (task.childThreadId !== null || task.remoteChild !== undefined);

  const prepareTaskRead = Effect.fn("OrchestratorMcpService.prepareTaskRead")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
  ) {
    yield* requireCapability(scope);
    const threadId = scope.thread.threadId;
    const task = (yield* loadTasks(threadId, [taskId])).find(
      (candidate) => candidate.id === taskId && isTaskOn(candidate, threadId),
    );
    if (task === undefined) return yield* taskNotFound(scope, taskId);
    return yield* prepareTaskResult(scope, task, waitTimedOut);
  });

  // A child whose finish never reached its parent (a dropped reaction) settles on the next read,
  // not at the next restart. Recovery takes the parent's lock and keeps stop and timeout precedence.
  const settleLostCompletion = Effect.fn("OrchestratorMcpService.settleLostCompletion")(function* (
    task: OrchestrationV2Subagent & { readonly childThreadId: ThreadId },
  ) {
    yield* threadManagement.recoverDelegatedTask(task.childThreadId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to settle a delegated task on read", {
          taskId: task.id,
          cause,
        }),
      ),
    );
    const settled = (yield* loadTasks(task.threadId, [task.id])).find(
      (candidate) => candidate.id === task.id,
    );
    return settled !== undefined && decodeDelegatedTaskRow(settled)._tag === "Settled"
      ? settled
      : undefined;
  });

  const prepareTaskResult = Effect.fn("OrchestratorMcpService.prepareTaskResult")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut = false,
    recordedWaveStatus?: OrchestratorMcpWaveStatusResult["status"],
  ) {
    const prepared = yield* readTaskResult(scope, task, waitTimedOut, recordedWaveStatus);
    if (!prepared.lostCompletion || task.childThreadId === null) return prepared;
    const settled = yield* settleLostCompletion({ ...task, childThreadId: task.childThreadId });
    return settled === undefined
      ? prepared
      : yield* readTaskResult(scope, settled, waitTimedOut, recordedWaveStatus);
  });

  const readTaskResult = Effect.fn("OrchestratorMcpService.readTaskResult")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
    recordedWaveStatus: OrchestratorMcpWaveStatusResult["status"] | undefined,
  ) {
    if (task.childThreadId === null) {
      const response = remoteTaskResult(task, waitTimedOut);
      return {
        result: response,
        autoContinuing: false,
        canWake: true,
        cancellableWhileBound: false,
        acknowledge: acknowledgeTaskResult(scope, task, response.status),
        lostCompletion: false,
      };
    }
    const durable = decodeDelegatedTaskRow(task);
    // Internal only: a pending pause reads as paused, but the server, not the caller, owns its next step.
    const autoContinuing = durable._tag === "Paused" && durable.budget.autoResumePending === true;
    const settledTask = durable._tag === "Settled";
    const childControls = yield* threadManagement
      .getThreadRecords(
        task.childThreadId,
        [
          "runs",
          "messages",
          "contextTransfers",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "nodes",
        ],
        // Progress reads only active or undelivered tasks under the child.
        { messageRoles: ["user"], omitSettledLeafNodes: true, omitSettledSubagents: true },
      )
      .pipe(mapThreadManagementFailure);
    const childRun = delegatedTaskRun(childControls, task);
    const progress = delegatedTaskProgress(childControls);
    const followupRuns =
      childRun?.delegatedTaskId === task.id ? delegatedTaskRuns(childControls, task.id) : undefined;
    const taskResultRun =
      followupRuns === undefined ? progress.resultRun : delegatedTaskResultRun(followupRuns);
    const taskWorkState =
      followupRuns === undefined
        ? progress.state
        : !isTerminalTaskStatus(taskStatusForRun(taskResultRun))
          ? "working"
          : delegatedTaskAwaitsWork(followupRuns, childControls)
            ? "waiting_for_children"
            : "result_available";
    const hasExecutionTimeout = task.executionTimeoutMs !== undefined;
    const timeoutClaim =
      hasExecutionTimeout &&
      durable._tag === "Active" &&
      (yield* threadManagement.isTaskTimeoutClaimed(task.id).pipe(mapThreadManagementFailure));
    const restartPending =
      durable._tag !== "Paused" &&
      !settledTask &&
      taskWorkState === "result_available" &&
      (yield* threadManagement
        .delegatedTaskResultPending(task.childThreadId, childRun?.delegatedTaskId)
        .pipe(mapThreadManagementFailure));
    const waitingForStructuredResult =
      task.structuredResult === undefined && childRun?.outputSchema !== undefined;
    const phaseInputs = {
      durable,
      timeoutClaim,
      child: taskWorkState,
      waveStatus:
        recordedWaveStatus ??
        (task.waveId !== undefined &&
        (durable._tag === "StoppingForTimeout" ||
          (hasExecutionTimeout && lifecycleHasActiveWork(durable)))
          ? (yield* getWave(task.threadId, task.waveId))?.wave.status
          : undefined),
      hasExecutionTimeout,
      turnLimitReached: false,
      undeliveredCapContinuation:
        taskResultRun !== undefined &&
        task.cancelledRunId === undefined &&
        isUndeliveredCapContinuationFailure(taskResultRun, task, childControls.providerTurns),
      restartPending,
      expectsWorkspaceArtifact: childControls.runs.some(
        (run) => run.workspacePreparation?.type === "worktree",
      ),
      waitingForStructuredResult,
    };
    // Turn-limit errors are loaded with the report after selecting the candidate run.
    const preliminary = deriveDelegatedTaskPhase(phaseInputs);
    const terminalCandidate =
      preliminary.phase === "Paused" ||
      preliminary.provisional === "pause_or_timeout" ||
      preliminary.provisional === "workspace"
        ? undefined
        : latestTerminalResultRun(
            childControls,
            childRun,
            preliminary.provisional === "restart" ? taskResultRun : undefined,
          );
    // Only the task's own result looks back for its report, and only among its own runs.
    const reportRuns =
      !settledTask && taskResultRun !== undefined
        ? delegatedTaskReportRuns(childControls, taskResultRun)
        : [];
    const failureRun = settledTask
      ? taskFailureSourceRun(scope.thread.threadId, childControls, task)
      : undefined;
    const resultRunIds = [
      ...new Set(
        [
          taskResultRun?.id,
          terminalCandidate?.id,
          failureRun?.id,
          ...reportRuns.map((run) => run.id),
        ].filter((id): id is RunId => id !== undefined),
      ),
    ];
    const resultRecords = yield* threadManagement
      .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: resultRunIds,
        turnItemRunIds: resultRunIds,
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      })
      .pipe(mapThreadManagementFailure);
    const turnLimitReached =
      preliminary.phase === "Active" &&
      taskWorkState === "result_available" &&
      taskResultRun !== undefined &&
      task.cancelledRunId === undefined &&
      latestRootProviderFailure(taskResultRun, resultRecords.turnItems)?.class ===
        "turn_limit_reached";
    const { workState, provisional, cancellableWhileBound } = turnLimitReached
      ? deriveDelegatedTaskPhase({ ...phaseInputs, turnLimitReached })
      : preliminary;
    const terminalRun =
      provisional === "pause_or_timeout" || provisional === "workspace"
        ? undefined
        : terminalCandidate;
    const childProjection = {
      ...childControls,
      messages: [...childControls.messages, ...resultRecords.messages],
      turnItems: resultRecords.turnItems,
    };
    const resultText = (run: OrchestrationV2Run) =>
      subagentResultForRun(
        { ...childProjection, runs: run.id === taskResultRun?.id ? reportRuns : [] },
        run,
      ).text;
    const pause = durable._tag === "Paused" ? durable.pause : undefined;
    const runStatus = taskStatusForRun(taskResultRun ?? childRun);
    const status =
      workState === "paused"
        ? "paused"
        : settledTask
          ? taskStatusForRun(
              durable.outcome === "rolled_back" ? childRun : { status: durable.outcome },
            )
          : workState === "result_available"
            ? // A cancelled task's finished turn settles it as interrupted.
              durable._tag === "Cancelling" && runStatus === "completed"
              ? "interrupted"
              : runStatus
            : runStatus === "queued" || runStatus === "starting"
              ? runStatus
              : "running";
    const derivedResult =
      workState === "paused"
        ? (pause?.partialSummary ?? null)
        : settledTask
          ? task.result
          : taskResultRun !== undefined && isTerminalTaskStatus(status)
            ? resultText(taskResultRun)
            : null;
    const resultTransfers = childControls.contextTransfers.filter(
      (transfer) =>
        transfer.type === "subagent_result" &&
        transfer.sourceThreadId === task.childThreadId &&
        transfer.targetThreadId === scope.thread.threadId,
    );
    const failure =
      settledTask && status === "failed" && failureRun !== undefined
        ? latestRootProviderFailure(failureRun, resultRecords.turnItems)
        : null;
    const usageLimitResetAt =
      failure?.class === "usage_limit" && failure.resetAt != null ? failure.resetAt : undefined;
    const usageLimit =
      usageLimitResetAt !== undefined &&
      Date.parse(usageLimitResetAt) > (yield* Clock.currentTimeMillis)
        ? { limitedUntil: usageLimitResetAt }
        : undefined;
    const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
      !canExposeTaskRunResult(run)
        ? null
        : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
          (run.id === childRun?.id
            ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
            : undefined) ??
          null);
    const resultTransfer = taskResultTransfer(scope.thread.threadId, childProjection, task) ?? null;
    const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
    const latestTerminalSummary = canExposeTaskRunResult(terminalRun)
      ? terminalRun.id === childRun?.id
        ? derivedResult
        : resultText(terminalRun)
      : null;
    const resultContextTransferId = resultTransfer?.id ?? null;
    const latestTerminalResultContextTransferId = resultTransferForRun(terminalRun)?.id ?? null;
    const executionRun =
      task.result === null
        ? (taskResultRun ?? childRun)
        : (childControls.runs.find((run) => run.id === resultTransfer?.sourcePoint.runId) ??
          childRun);
    const modelSelection = executionRun?.modelSelection ??
      childControls.thread.modelSelection ?? {
        instanceId: task.providerInstanceId,
        model: task.model,
      };
    const emptyContextFork =
      childControls.thread.contextForkSource === null ||
      childControls.contextTransfers.some(
        (transfer) =>
          transfer.mode === "delegated_portable" && transfer.error === DELEGATED_FORK_EMPTY,
      );
    const result = {
      taskId: task.id,
      ...(emptyContextFork ? { warnings: [DELEGATED_FORK_EMPTY] } : {}),
      childThreadId: task.childThreadId,
      link: formatThreadLink(
        { environmentId: scope.environmentId, threadId: task.childThreadId },
        childControls.thread.title,
      ),
      childRunId: childRun?.id ?? null,
      childNodeId: task.id,
      status,
      ...(task.cancellationReason === undefined || status !== "cancelled"
        ? {}
        : { cancellationReason: task.cancellationReason }),
      workState,
      ...(pause === undefined ? {} : { pause }),
      hasPendingChildRuns: hasPendingChildRuns(childProjection, childRun),
      providerInstanceId: modelSelection.instanceId,
      model: modelSelection.model,
      executedModel: runExecutedModel(childControls, executionRun),
      options: modelSelection.options ?? [],
      summary: derivedResult,
      ...(task.workspace === undefined ? {} : { workspace: task.workspace }),
      ...(pause?.partialSummaryTruncated !== undefined
        ? { summaryTruncated: pause.partialSummaryTruncated }
        : {}),
      ...(failure === null
        ? {}
        : { failure: { class: failure.class, code: failure.code, retryable: failure.retryable } }),
      ...(usageLimit === undefined ? {} : { usageLimit }),
      ...(waitingForStructuredResult
        ? {}
        : {
            structuredResult: task.structuredResult ?? {
              status: "not_requested",
              sourceRunId: null,
            },
          }),
      resultContextTransferId,
      latestTerminalRunId: terminalRun?.id ?? null,
      latestTerminalStatus:
        task.cancellationReason === "execution_timeout" && status === "cancelled"
          ? "cancelled"
          : terminalStatus !== null && isTerminalTaskStatus(terminalStatus)
            ? terminalStatus
            : null,
      latestTerminalSummary: latestTerminalSummary === derivedResult ? null : latestTerminalSummary,
      latestTerminalResultContextTransferId:
        latestTerminalResultContextTransferId === resultContextTransferId
          ? null
          : latestTerminalResultContextTransferId,
      hasPendingQuestion:
        !isTerminalTaskStatus(status) &&
        childControls.runtimeRequests.some(
          (request) =>
            request.kind === "user_input" &&
            request.status === "pending" &&
            request.responseCapability.type === "live",
        ),
      pendingApproval:
        isTerminalTaskStatus(status) || durable.delivery._tag === "Disposed"
          ? null
          : pendingTaskApproval(childControls, task.id, childRun),
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
    return {
      result,
      autoContinuing,
      canWake: durable.delivery._tag !== "Disposed",
      cancellableWhileBound,
      acknowledge: acknowledgeTaskResult(scope, task, status),
      lostCompletion:
        (durable._tag === "Active" || durable._tag === "Cancelling") &&
        taskWorkState === "result_available" &&
        !restartPending,
    };
  });

  const acknowledgeTaskResult = (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    status: OrchestratorMcpDelegateTaskResult["status"],
  ) =>
    !isTerminalTaskStatus(status) ||
    task.completionWake === "group_barrier" ||
    task.completionDelivery?.state === "acknowledged" ||
    task.completionDelivery?.state === "disposed"
      ? () => Effect.void
      : Effect.fn("OrchestratorMcpService.acknowledgeTaskResult")(function* (
          operation = "task-status-acknowledge",
          restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
            effect,
        ) {
          const command = yield* restore(
            Effect.gen(function* () {
              const parentProjection = yield* loadCallerRecords(scope.thread.threadId, ["runs"]);
              const observingRun = ThreadManagementService.latestActiveRun({
                runs: parentProjection.runs.filter(
                  (run) => run.providerInstanceId === scope.thread.providerInstanceId,
                ),
              });
              return {
                type: "delegated_task.completion-delivery.acknowledge",
                commandId: stableCommandId({
                  scope,
                  requestKey: yield* requestKey(undefined),
                  operation,
                }),
                parentThreadId: scope.thread.threadId,
                taskId: task.id,
                observedByRunId: observingRun?.id ?? null,
              } as const;
            }),
          );
          yield* threadManagement
            .dispatch(command)
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Unable to acknowledge delegated task ${task.id}: ${errorMessage(error)}`,
                ),
              ),
            );
        });

  const taskResponse = (
    prepared: Effect.Success<ReturnType<typeof prepareTaskRead>>,
    wakes: boolean,
  ): OrchestratorMcpDelegateTaskResult => {
    const { result } = prepared;
    if (result.status === "paused" && result.pause !== undefined && !prepared.autoContinuing) {
      return {
        ...result,
        next: `Paused. Continue with task_resume({ taskId, expectedSourceRunId: "${result.pause.sourceRunId}", clientRequestId }).`,
      };
    }
    return wakes &&
      prepared.canWake &&
      !taskReadIsActionable(prepared) &&
      result.childThreadId !== null
      ? { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT }
      : result;
  };

  const readTask = Effect.fn("OrchestratorMcpService.readTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal = false,
    acknowledgementOperation?: string,
  ) {
    const prepared = yield* prepareTaskRead(scope, taskId, waitTimedOut);
    if (acknowledgeTerminal) yield* prepared.acknowledge(acknowledgementOperation);
    return taskResponse(prepared, true);
  });

  // A linked environment's follower records the result on the parent task row.
  const remoteTaskResult = (
    task: OrchestrationV2Subagent,
    waitTimedOut: boolean,
  ): OrchestratorMcpDelegateTaskResult => {
    const status: OrchestratorMcpDelegateTaskResult["status"] =
      task.result === null
        ? "running"
        : task.status === "completed" ||
            task.status === "failed" ||
            task.status === "cancelled" ||
            task.status === "interrupted"
          ? task.status
          : "completed";
    const terminal = isTerminalTaskStatus(status);
    return {
      taskId: task.id,
      childThreadId: null,
      ...(task.remoteChild === undefined
        ? {}
        : {
            remoteChild: task.remoteChild,
            link: formatThreadLink(task.remoteChild, task.remoteChild.title),
          }),
      childRunId: null,
      childNodeId: task.id,
      status,
      workState: terminal ? "result_available" : "working",
      hasPendingChildRuns: false,
      providerInstanceId: task.providerInstanceId,
      model: task.model,
      executedModel: task.executedModel ?? null,
      summary: task.result,
      structuredResult: { status: "not_requested", sourceRunId: null },
      resultContextTransferId: null,
      latestTerminalRunId: null,
      latestTerminalStatus: terminal
        ? (status as OrchestratorMcpDelegateTaskResult["latestTerminalStatus"])
        : null,
      latestTerminalSummary: terminal ? task.result : null,
      latestTerminalResultContextTransferId: null,
      // Its questions and approvals are answered in the environment it runs in.
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut,
    } satisfies OrchestratorMcpDelegateTaskResult;
  };

  return { isTaskOn, prepareTaskRead, prepareTaskResult, readTask, taskNotFound, taskResponse };
};

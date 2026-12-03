import { wakeGroupAdmissionError } from "../orchestration-v2/WakeGroups.ts";
import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  CommandId,
  type RunId,
  MessageId,
  NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpFailure,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateWaveInput,
  type OrchestratorMcpDelegateWaveResult,
  type OrchestrationV2ServerCommand,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpTaskResumeInput,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskStatusInput,
  type OrchestratorMcpTaskStatusResult,
  type OrchestratorMcpWaveStatusResult,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  ProviderRequestKind,
  ThreadId,
  MAX_EACH_WAKE_SEATS,
  MAX_WAVE_SEATS,
  MAX_WAVE_TOTAL_BRIEF_BYTES,
  waveBriefBytes,
} from "@hobotnica/contracts";
import { runRanAfter } from "@hobotnica/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import { latestRootProviderFailure } from "@hobotnica/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  DELEGATED_FORK_EMPTY,
  makeParentDigest,
} from "../orchestration-v2/ContextHandoffService.ts";
import {
  decodeDelegatedTaskRow,
  deriveDelegatedTaskPhase,
  lifecycleHasActiveWork,
} from "../orchestration-v2/orchestrator/delegatedTaskReducer.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { SubagentActivityHub } from "../orchestration-v2/SubagentActivityHub.ts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
  subagentThreadTitle,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
} from "@hobotnica/provider-core/server/subagentProjection";
import {
  checkDelegatedStopModes,
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  delegatedTaskAwaitsWork,
  isUndeliveredCapContinuationFailure,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "./McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode, taskPrompt } from "./delegatedTaskModes.ts";
import { assertTargetWithinLimits } from "./threadAccess.ts";
import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  THREAD_READ_RESULT_MAX_BYTES,
  THREAD_READ_WAVE_LEDGER_LIMIT,
  THREAD_READ_WAVE_LEDGER_MAX_BYTES,
  agentStopReason,
  errorMessage,
  failure,
  isThreadManagementError,
  mapThreadManagementFailure,
  stableCommandId,
  stableOperationMessageId,
  stablePart,
  threadManagementFailure,
} from "./orchestrator/access.ts";
import {
  DEFAULT_THREAD_ITEM_MAX_CHARS,
  DEFAULT_THREAD_LIST_LIMIT,
  DEFAULT_THREAD_READ_LIMIT,
  DEFAULT_THREAD_RUN_LIMIT,
  LIVE_LISTED_THREAD_STATUSES,
  WAVE_PAGE_MAX_MEMBERS,
  WAVE_PAGE_NEXT_PAGE,
  WAVE_PAGE_NEXT_TRUNCATED,
  type WaveStatusMember,
  callToolResultBytes,
  decodeWaveCursor,
  encodeWaveCursor,
  jsonBytes,
  listItemFromShell,
  listedThreadStatus,
  runExecutedModel,
  threadDetail,
  threadRun,
  threadSettlement,
  timelineItemsWithinBudget,
  toolResultBytes,
  waveCounts,
  waveMemberWithin,
  wavePageUnlisted,
} from "./orchestrator/resultFormat.ts";
import { mergeRosterSeatTarget } from "./orchestrator/targets.ts";
import { makeAccess } from "./orchestrator/access.ts";
import { makeRequestSecret } from "./orchestrator/secretRequest.ts";
import { makeTargets } from "./orchestrator/targets.ts";

export { callToolResultBytes } from "./orchestrator/resultFormat.ts";

export interface OrchestratorMcpServiceShape {
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateWave: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateWaveInput,
  ) => Effect.Effect<OrchestratorMcpDelegateWaveResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly resumeTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskResumeInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly taskStatus: {
    (
      scope: McpInvocationScope,
      input: {
        readonly taskId: NodeId;
        readonly taskIds?: never;
        readonly waveId?: never;
        readonly cursor?: never;
      },
    ): Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
    (
      scope: McpInvocationScope,
      input: OrchestratorMcpTaskStatusInput,
    ): Effect.Effect<OrchestratorMcpTaskStatusResult, OrchestratorMcpFailure>;
  };
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  /** Only status reaches the agent, never this value. */
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("hobotnica/mcp/OrchestratorMcpService") {}

const TASK_WAKE_EVENTS = [
  { thread: "parent", eventType: "subagent.updated" },
  { thread: "parent", eventType: "delegated_task.paused" },
  { thread: "child", eventType: "run.updated" },
  { thread: "child", eventType: "subagent.updated" },
  { thread: "child", eventType: "provider-thread.updated" },
  { thread: "child", eventType: "runtime-request.updated" },
] as const;
const MAX_LISTED_TASKS = 10;
// Requests read-only access; the orchestrator applies it only where the target driver opts in.
const readOnlyRole = (role: string | undefined) => role === "research" || role === "review";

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

function delegatedTaskRun(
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

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function endsTaskWait(result: OrchestratorMcpDelegateTaskResult): boolean {
  return (
    result.status === "paused" ||
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    isTerminalTaskStatus(result.status)
  );
}

const isApprovalRequestKind = Schema.is(ProviderRequestKind);
const isTaskStatusInput = Schema.is(OrchestratorMcpTaskStatusInput);
const isTaskCancelInput = Schema.is(OrchestratorMcpTaskCancelInput);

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
function directChildTaskIds(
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

function directAppOwnedChildTasks(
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
function taskResultTransfer(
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

function pageIncludesTerminalTaskResult(input: {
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

function waveRequestFingerprint(input: OrchestratorMcpDelegateWaveInput) {
  const json = JSON.stringify(input, (_, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) =>
            left < right ? -1 : Number(left !== right),
          ),
        )
      : value,
  );
  return Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
    return new Uint8Array(digest).toHex();
  });
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  // Optional: MCP-only harnesses run without an outbox, and then never shorten a wait.
  const outbox = Option.getOrUndefined(yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2));
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const activity = yield* SubagentActivityHub;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const projectFiles = yield* ProjectFileLoader.make.pipe(
    Effect.provide([NodeFileSystem.layer, NodePath.layer]),
  );
  const access = makeAccess({ random, threadManagement, projects });
  const {
    assertLiveCallerForOtherThread,
    backgroundSubagentRun,
    getWave,
    loadCaller,
    loadCallerRecords,
    loadReadableThread,
    loadScopedThread,
    loadTasks,
    loadThreadCaller,
    loadThreadRecords,
    requestKey,
    requireCapability,
    requireProject,
    resolveProjectTarget,
    waveNotFound,
  } = access;
  const requestSecret = yield* makeRequestSecret({ random, threadManagement }, access);
  const targets = makeTargets(
    {
      threadManagement,
      providerRegistry,
      providerAdapters,
      projects,
      gitDriver,
      serverSettings,
      projectFiles,
    },
    access,
  );
  const {
    capabilities,
    loadProviders,
    parentWorkspaceCwd,
    resolveTargetRechecking,
    rostersFor,
    sharedCheckoutWarnings,
  } = targets;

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

  const prepareTaskResult = Effect.fn("OrchestratorMcpService.prepareTaskResult")(function* (
    scope: McpThreadInvocationScope,
    task: OrchestrationV2Subagent,
    waitTimedOut = false,
    recordedWaveStatus?: OrchestratorMcpWaveStatusResult["status"],
  ) {
    if (task.childThreadId === null) {
      const response = remoteTaskResult(task, waitTimedOut);
      return {
        result: response,
        canWake: true,
        cancellableWhileBound: false,
        acknowledge: acknowledgeTaskResult(scope, task, response.status),
      };
    }
    const durable = decodeDelegatedTaskRow(task);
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
    const resultRunIds = [
      ...new Set(
        [taskResultRun?.id, terminalCandidate?.id, ...reportRuns.map((run) => run.id)].filter(
          (id): id is RunId => id !== undefined,
        ),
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
      canWake: durable.delivery._tag !== "Disposed",
      cancellableWhileBound,
      acknowledge: acknowledgeTaskResult(scope, task, status),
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
  ): OrchestratorMcpDelegateTaskResult =>
    wakes &&
    prepared.canWake &&
    !endsTaskWait(prepared.result) &&
    prepared.result.childThreadId !== null
      ? { ...prepared.result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT }
      : prepared.result;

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

  const withTelemetry = Effect.fn("OrchestratorMcpService.withTelemetry")(function* (
    result: OrchestratorMcpDelegateTaskResult,
    parentId: ThreadId,
  ) {
    if (
      result.childThreadId === null ||
      (result.status !== "starting" && result.status !== "running")
    )
      return result;
    const overlay = yield* activity.getOverlayForThread(parentId);
    const live = overlay.get(result.childThreadId);
    if (
      live?.origin !== "app_owned" ||
      live.owningThreadId !== parentId ||
      live.childThreadId !== result.childThreadId ||
      live.subagentId !== result.taskId
    )
      return result;
    const {
      phase,
      activeToolName,
      currentActivityLabel,
      toolCallCount,
      lastTurnActivityAtMs,
      planProgress,
      tokenUsage,
      workingSet,
      failureClass,
    } = live;
    return {
      ...result,
      telemetry: {
        phase,
        activeToolName,
        currentActivityLabel,
        toolCallCount,
        ...(lastTurnActivityAtMs === undefined ? {} : { lastTurnActivityAtMs }),
        planProgress,
        tokenUsage,
        workingSet: [
          ...new Set(
            workingSet
              .toReversed()
              .flatMap(({ path, op }) =>
                op === "read" || op === "edit" || op === "write" ? [path] : [],
              ),
          ),
        ].slice(0, 8),
        failureClass,
        pendingApproval: result.pendingApproval,
      },
    };
  });

  const inspectTask = Effect.fn("OrchestratorMcpService.inspectTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    own: ReadonlyArray<OrchestrationV2Subagent>,
    acknowledge: boolean,
  ) {
    const owner = scope.thread.threadId;
    const ownTask = own.find((task) => task.id === taskId && isTaskOn(task, owner));
    if (ownTask !== undefined) {
      const prepared = yield* prepareTaskResult(scope, ownTask);
      if (acknowledge) yield* prepared.acknowledge();
      return yield* withTelemetry(taskResponse(prepared, true), owner);
    }
    return yield* taskNotFound(scope, taskId);
  });

  const inspectWave = Effect.fn("OrchestratorMcpService.inspectWave")(function* (
    scope: McpThreadInvocationScope,
    waveId: string,
    cursor: string | undefined,
  ) {
    const recorded = yield* getWave(scope.thread.threadId, waveId);
    if (recorded === undefined) return yield* waveNotFound(waveId);
    const { wave } = recorded;
    const start = cursor === undefined ? 0 : decodeWaveCursor(cursor, waveId);
    // Checked before purged seats drop out, so an issued cursor stays valid after a deletion.
    const last = recorded.members.at(-1)?.seat_index;
    if (start === undefined || (cursor !== undefined && (last === undefined || start > last))) {
      return yield* failure(
        "invalid_request",
        `The cursor does not belong to wave ${waveId}. Omit cursor to read its first page.`,
      );
    }
    // A deleted child clears its member's thread; it leaves the wave's pages and counts.
    const members = recorded.members.filter(
      (member) => member.task_id === null || member.thread_id !== null,
    );
    const remaining = members.filter((member) => member.seat_index >= start);
    const envelope = {
      waveId,
      status: wave.status,
      counts: waveCounts(members.map((member) => member.status)),
    };
    let used = callToolResultBytes({
      ...envelope,
      nextCursor: encodeWaveCursor(waveId, wave.total_members),
      next: `${WAVE_PAGE_NEXT_PAGE} ${WAVE_PAGE_NEXT_TRUNCATED} ${wavePageUnlisted(wave.total_members)}`,
      members: [],
    });
    const entries: Array<WaveStatusMember> = [];
    let unlisted: number | undefined;
    for (const member of remaining.slice(0, WAVE_PAGE_MAX_MEMBERS)) {
      const [task] =
        member.task_id === null
          ? []
          : (yield* loadTasks(wave.thread_id, [member.task_id])).filter(
              (task) =>
                task.id === member.task_id &&
                isTaskOn(task, wave.thread_id) &&
                task.waveId === waveId &&
                task.childThreadId === member.thread_id,
            );
      const budget = THREAD_READ_RESULT_MAX_BYTES - used - 2;
      const entry = waveMemberWithin(
        {
          seatIndex: member.seat_index,
          label: member.label,
          status: member.status,
          task:
            task === undefined
              ? null
              : yield* withTelemetry(
                  (yield* prepareTaskResult(scope, task, false, wave.status)).result,
                  wave.thread_id,
                ),
        },
        // Later members join only whole; one that needs cutting starts the next page.
        entries.length === 0 ? budget : Number.POSITIVE_INFINITY,
      );
      const bytes = toolResultBytes(entry) + 2;
      if (entries.length > 0 && bytes > budget) break;
      if (task !== undefined && entry.task === null) unlisted = member.seat_index;
      entries.push(entry);
      used += bytes;
    }
    const following = remaining[entries.length];
    const nextCursor =
      following === undefined ? null : encodeWaveCursor(waveId, following.seat_index);
    const truncated = entries.some(
      (entry) => entry.task !== null && entry.task.summaryTruncated === true,
    );
    const next = [
      ...(nextCursor === null ? [] : [WAVE_PAGE_NEXT_PAGE]),
      ...(truncated ? [WAVE_PAGE_NEXT_TRUNCATED] : []),
      ...(unlisted === undefined ? [] : [wavePageUnlisted(unlisted)]),
    ].join(" ");
    return {
      ...envelope,
      nextCursor,
      ...(next === "" ? {} : { next }),
      members: entries,
    } satisfies OrchestratorMcpWaveStatusResult;
  });

  const inspectTasks = Effect.fn("OrchestratorMcpService.inspectTasks")(function* (
    scope: McpThreadInvocationScope,
    taskIds: ReadonlyArray<NodeId>,
    acknowledge: boolean,
  ) {
    const tasks = yield* loadTasks(scope.thread.threadId, taskIds);
    return yield* Effect.forEach(taskIds, (id) => inspectTask(scope, id, tasks, acknowledge));
  });

  function taskStatus(
    scope: McpInvocationScope,
    input: { readonly taskId: NodeId; readonly taskIds?: never; readonly waveId?: never },
  ): Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  function taskStatus(
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskStatusInput,
  ): Effect.Effect<OrchestratorMcpTaskStatusResult, OrchestratorMcpFailure>;
  function taskStatus(
    callerScope: McpInvocationScope,
    input: OrchestratorMcpTaskStatusInput,
  ): Effect.Effect<OrchestratorMcpTaskStatusResult, OrchestratorMcpFailure> {
    return inspectTaskSelection(callerScope, input);
  }

  const inspectTaskSelection = Effect.fn("OrchestratorMcpService.taskStatus")(function* (
    callerScope: McpInvocationScope,
    input: OrchestratorMcpTaskStatusInput,
  ) {
    const scope = yield* requireThreadScope(callerScope, "task_status");
    yield* requireCapability(scope);
    if (input.cursor !== undefined && input.waveId === undefined) {
      return yield* failure("invalid_request", "Pass cursor only with waveId.");
    }
    if (!isTaskStatusInput(input)) {
      return yield* failure(
        "invalid_request",
        "Pass exactly one of taskId, taskIds (1 to 20), or waveId.",
      );
    }
    if (input.waveId !== undefined) return yield* inspectWave(scope, input.waveId, input.cursor);
    if (input.taskIds !== undefined) {
      return { tasks: yield* inspectTasks(scope, input.taskIds, false) };
    }
    return (yield* inspectTasks(scope, [input.taskId!], true))[0]!;
  });

  /**
   * Blocks for `mode=wait`. A wait that ends without a terminal result, including an
   * interrupted tools/call, upgrades the wake so a later result still reaches the parent.
   */
  const awaitTask = Effect.fn("OrchestratorMcpService.awaitTask")(function* (
    scope: McpThreadInvocationScope,
    taskId: NodeId,
    wakePolicyRequestKey: string,
    requestedTimeoutMs: number | undefined,
    groupBarrier: boolean,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
      effect,
    skipWait = false,
  ): Effect.fn.Return<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> {
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(1, requestedTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    );
    const upgradeWake = (observedPauseRunId?: RunId, releasePauseObservation = false) =>
      groupBarrier
        ? Effect.succeed(true)
        : threadManagement
            .dispatch({
              type: "delegated_task.wake-policy",
              commandId: stableCommandId({
                scope,
                requestKey:
                  observedPauseRunId === undefined
                    ? wakePolicyRequestKey
                    : `${wakePolicyRequestKey}:${observedPauseRunId}`,
                operation: releasePauseObservation
                  ? "release-task-pause-observation"
                  : "delegate-task-wake-policy",
              }),
              parentThreadId: scope.thread.threadId,
              taskId,
              completionWake: "always",
              ...(observedPauseRunId === undefined ? {} : { observedPauseRunId }),
              ...(releasePauseObservation ? { releasePauseObservation } : {}),
            })
            .pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (error._tag === "OrchestratorCommandPreviouslyRejectedError") {
                    const [task] = yield* loadTasks(scope.thread.threadId, [taskId]).pipe(
                      Effect.orElseSucceed(() => []),
                    );
                    if (
                      task?.id === taskId &&
                      task.origin === "app_owned" &&
                      task.threadId === scope.thread.threadId &&
                      (task.childThreadId !== null || task.remoteChild !== undefined) &&
                      task.completionWake === "always" &&
                      (observedPauseRunId === undefined ||
                        (task.observedPauseRunId === observedPauseRunId) !==
                          releasePauseObservation)
                    )
                      return true;
                  }
                  yield* Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
                    taskId,
                    outcome:
                      error._tag === "OrchestratorCommandPreviouslyRejectedError"
                        ? "previously_rejected"
                        : "dispatch_failed",
                    error,
                  });
                  return false;
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
                  taskId,
                  outcome: "defect",
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
    let observedPauseRunId: RunId | undefined;
    return yield* Effect.gen(function* () {
      const waited = skipWait
        ? Option.none()
        : yield* restore(waitForTask(scope, taskId, timeoutMs));
      const prepared = Option.isSome(waited)
        ? waited.value
        : yield* restore(prepareTaskRead(scope, taskId, true));
      // Check cancellation after the wait and before committing delivery outside its timeout.
      yield* restore(Effect.void);
      yield* prepared.acknowledge(undefined, restore);
      if (isTerminalTaskStatus(prepared.result.status)) return prepared.result;
      const pause = Option.isSome(waited) ? prepared.result.pause : undefined;
      observedPauseRunId = pause?.occurrenceRunId ?? pause?.sourceRunId;
      const wakes = yield* upgradeWake(observedPauseRunId);
      yield* restore(Effect.void);
      return taskResponse(prepared, wakes);
    }).pipe(
      Effect.onError(() =>
        Effect.asVoid(upgradeWake(observedPauseRunId, observedPauseRunId !== undefined)),
      ),
    );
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

  const waitForTask = Effect.fn("OrchestratorMcpService.waitForTask")(
    function* (scope: McpThreadInvocationScope, taskId: NodeId, _timeoutMs: number) {
      const streamError = (error: unknown) =>
        failure(
          "orchestration_error",
          `Unable to watch delegated task ${taskId}: ${errorMessage(error)}`,
        );
      // One global cursor before both reads captures later events from either thread.
      const afterSequence = yield* threadManagement
        .getThreadEventSequence(scope.thread.threadId)
        .pipe(Effect.mapError(streamError));
      const initial = yield* prepareTaskRead(scope, taskId);
      if (endsTaskWait(initial.result)) {
        return Option.some(initial);
      }
      // One stream per event type, so transcript events never fill a buffer.
      // A remote task has no child here; its completion lands on the parent.
      const childThreadId = initial.result.childThreadId;
      const wakeEvents =
        childThreadId === null
          ? TASK_WAKE_EVENTS.filter(({ thread }) => thread === "parent")
          : TASK_WAKE_EVENTS;
      return yield* Stream.mergeAll(
        wakeEvents.map(({ thread, eventType }) =>
          threadManagement
            .streamStoredEventsFrom({
              threadId:
                thread === "parent" || childThreadId === null
                  ? scope.thread.threadId
                  : childThreadId,
              afterSequence,
              eventType,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  thread === "child" ||
                  (event.type !== "subagent.updated" && event.type !== "delegated_task.paused") ||
                  event.payload.id === taskId,
              ),
            ),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(streamError),
        Stream.mapEffect(() => prepareTaskRead(scope, taskId)),
        Stream.filter(({ result }) => endsTaskWait(result)),
        Stream.runHead,
      );
    },
    (effect, _scope, _taskId, timeoutMs) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.map(Option.flatten)),
  );

  const delegatedWorkspaceStrategy = Effect.fn("OrchestratorMcpService.delegatedWorkspaceStrategy")(
    function* (
      parent: Pick<OrchestrationV2ThreadProjection, "thread">,
      overrides: { readonly baseRef?: string; readonly branch?: string },
    ): Effect.fn.Return<OrchestrationV2ThreadLaunchWorkspaceStrategy, OrchestratorMcpFailure> {
      if (
        overrides.branch !== undefined &&
        (overrides.branch.startsWith("-") || overrides.branch.startsWith("refs/"))
      ) {
        return yield* failure(
          "invalid_request",
          "Pass a local branch name without a refs/ prefix.",
        );
      }
      if (yield* threadLaunch.isNonGitProject(parent.thread.projectId)) {
        return { type: "worktree", baseRef: overrides.baseRef ?? "HEAD", branch: overrides.branch };
      }
      const project = yield* requireProject(parent.thread.projectId);
      const base = yield* gitDriver
        .resolveCommit({
          cwd:
            overrides.baseRef === undefined
              ? (parent.thread.worktreePath ?? project.workspaceRoot)
              : project.workspaceRoot,
          revision: overrides.baseRef ?? "HEAD",
        })
        .pipe(
          Effect.mapError(() =>
            failure("invalid_request", "Unable to resolve the delegated worktree base commit."),
          ),
        );
      // Launch preparation creates the worktree from the project root, so a
      // parent checkout in another repository (such as a Git folder inside
      // Scratch) would hand it a commit it cannot find.
      if (parent.thread.worktreePath !== null) {
        yield* gitDriver
          .resolveCommit({ cwd: project.workspaceRoot, revision: base.commitSha })
          .pipe(
            Effect.mapError(() =>
              failure(
                "invalid_request",
                `Isolation "worktree" creates the child checkout in project "${project.title}" (${project.workspaceRoot}), which does not contain the parent checkout's commit. Use isolation "shared" to work in the parent's checkout.`,
              ),
            ),
          );
      }
      // Other repositories in the project can only match a branch name, so name the
      // parent's branch when it still points at the parent's commit.
      const branch = parent.thread.branch;
      const branchAtBase =
        branch !== null &&
        (yield* gitDriver
          .resolveCommit({ cwd: project.workspaceRoot, revision: `refs/heads/${branch}` })
          .pipe(
            Effect.map((resolved) => resolved.commitSha === base.commitSha),
            Effect.orElseSucceed(() => false),
          ));
      return {
        type: "worktree",
        baseRef: overrides.baseRef ?? (branchAtBase ? branch : base.commitSha),
        baseCommitSha: base.commitSha,
        branch: overrides.branch,
        startFromOrigin: false,
      };
    },
  );

  const parentDigest = (
    threadId: ThreadId,
    mode: OrchestratorMcpDelegateTaskInput["contextMode"],
  ) =>
    mode !== "parent_digest"
      ? Effect.succeed("")
      : loadThreadRecords(threadId, ["runs", "attempts", "turnItems"], {
          turnItemTypes: ["user_message", "assistant_message", "proposed_plan", "file_change"],
        }).pipe(Effect.map(makeParentDigest));
  const worktreesDirectory = Effect.suspend(() =>
    threadLaunch.worktreesDirectory.pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail)),
    ),
  );

  return OrchestratorMcpService.of({
    requestSecret,
    capabilities,
    delegateWave: Effect.fn("OrchestratorMcpService.delegateWave")(function* (callerScope, input) {
      const promptSources =
        Number(input.brief !== undefined) +
        Number(input.seatBriefs !== undefined) +
        Number(input.tasks !== undefined);
      if (
        input.roster === undefined
          ? input.tasks === undefined || promptSources !== 1
          : promptSources !== 1
      ) {
        return yield* failure(
          "invalid_request",
          "Pass tasks alone, or a roster with exactly one of brief, seatBriefs, or per-seat tasks.",
        );
      }
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_wave");
      const fingerprint = yield* waveRequestFingerprint(input);
      const commandId = CommandId.make(
        `command:mcp:wave:${stablePart(parent.thread.id)}:${stablePart(input.clientRequestId)}`,
      );
      const command = {
        type: "wave.request" as const,
        commandId,
        parentThreadId: parent.thread.id,
        clientRequestId: input.clientRequestId,
        fingerprint,
      };
      const dispatch = (
        manifest?: NonNullable<
          Extract<OrchestrationV2ServerCommand, { type: "wave.request" }>["manifest"]
        >,
      ) =>
        threadManagement
          .dispatch({ ...command, ...(manifest === undefined ? {} : { manifest }) })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                userFacingDispatchErrorMessage(error) ?? errorMessage(error),
              ),
            ),
          );
      const existing = yield* dispatch();
      if (existing.wave !== undefined) return existing.wave;
      const digest = yield* parentDigest(parent.thread.id, input.contextMode);

      const parentRun =
        ThreadManagementService.latestActiveRun(parent) ??
        (yield* backgroundSubagentRun(scope, parent.thread.id));
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        parentRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* failure(
          "parent_not_active",
          "A wave requires an active run owned by this MCP provider session.",
        );
      }

      const roster =
        input.roster === undefined
          ? undefined
          : (yield* rostersFor(parent.thread.projectId)).find(
              (roster) => roster.id === input.roster,
            );
      if (input.roster !== undefined && roster === undefined) {
        return yield* failure("invalid_request", `Unknown team roster ${input.roster}.`);
      }
      const seatCount =
        roster?.seats.reduce((count, seat) => count + (seat.count ?? 1), 0) ??
        input.tasks?.length ??
        0;
      if (
        seatCount < 1 ||
        seatCount > MAX_WAVE_SEATS ||
        (input.tasks?.length ?? 0) > MAX_WAVE_SEATS ||
        (input.seatBriefs?.length ?? 0) > MAX_WAVE_SEATS
      ) {
        return yield* failure(
          "invalid_request",
          `A wave requires 1 to ${MAX_WAVE_SEATS} expanded seats.`,
        );
      }
      const wakePolicy = input.wakePolicy ?? roster?.wakePolicy ?? "all_settled";
      if (wakePolicy === "each" && seatCount > MAX_EACH_WAKE_SEATS) {
        return yield* failure(
          "invalid_request",
          `wakePolicy "each" allows at most ${MAX_EACH_WAKE_SEATS} seats. Use "all_settled" or "first_failure_or_all", then page results with task_status({ waveId, cursor }).`,
        );
      }
      const maxParallel = input.maxParallel ?? roster?.maxParallel ?? seatCount;
      if (!Number.isSafeInteger(maxParallel) || maxParallel < 1) {
        return yield* failure("invalid_request", "maxParallel must be a positive integer.");
      }
      if (input.seatBriefs !== undefined && input.seatBriefs.length !== seatCount) {
        return yield* failure(
          "invalid_request",
          `Roster ${input.roster} requires ${seatCount} seatBriefs.`,
        );
      }
      if (
        input.roster !== undefined &&
        input.tasks !== undefined &&
        input.tasks.length !== seatCount
      ) {
        return yield* failure(
          "invalid_request",
          `Roster ${input.roster} requires ${seatCount} tasks.`,
        );
      }
      const expandedRosterSeats =
        roster?.seats.flatMap((seat) => Array.from({ length: seat.count ?? 1 }, () => seat)) ?? [];
      const providers = yield* loadProviders;
      const primaryTasks =
        roster === undefined
          ? (input.tasks ?? [])
          : expandedRosterSeats.map((seat, seatIndex) => {
              const override = input.tasks?.[seatIndex];
              const rawBrief = override?.task ?? input.seatBriefs?.[seatIndex] ?? input.brief!;
              const resolvedTask =
                override !== undefined
                  ? override.task.trim()
                  : (seat.briefTemplate ?? "{{brief}}")
                      .replace(/\{\{(brief|seatLabel)\}\}/gu, (_, key) =>
                        key === "brief" ? rawBrief : (seat.label ?? `Seat ${seatIndex + 1}`),
                      )
                      .trim();
              const title =
                override !== undefined
                  ? override.title
                  : seat.briefTemplate !== undefined && rawBrief.trim().length > 0
                    ? subagentThreadTitle({
                        parentTitle: parent.thread.title,
                        prompt: rawBrief,
                        ordinal: seatIndex + 1,
                      })
                    : undefined;
              const { target, inheritParentOptions } = mergeRosterSeatTarget(
                seat.target,
                override?.target,
                parent.thread.modelSelection.instanceId,
                providers,
              );
              const outputSchema = override?.outputSchema ?? seat.outputSchema;
              const isolation = override?.isolation ?? seat.isolation;
              const runtimeMode = override?.runtimeMode ?? seat.runtimeMode;
              const interactionMode = override?.interactionMode ?? seat.interactionMode;
              return {
                task: resolvedTask,
                ...(override?.baseRef === undefined ? {} : { baseRef: override.baseRef }),
                ...(override?.branch === undefined ? {} : { branch: override.branch }),
                ...(outputSchema === undefined ? {} : { outputSchema }),
                ...(title === undefined ? {} : { title }),
                ...(override?.role === undefined ? {} : { role: override.role }),
                ...(override?.executionTimeoutMs === undefined
                  ? {}
                  : { executionTimeoutMs: override.executionTimeoutMs }),
                ...(target === undefined ? {} : { target }),
                ...(inheritParentOptions ? {} : { inheritParentOptions: false }),
                ...(isolation === undefined ? {} : { isolation }),
                ...(runtimeMode === undefined ? {} : { runtimeMode }),
                ...(interactionMode === undefined ? {} : { interactionMode }),
              };
            });
      const tasks: ReadonlyArray<
        NonNullable<OrchestratorMcpDelegateWaveInput["tasks"]>[number] & {
          readonly inheritParentOptions?: boolean;
        }
      > = primaryTasks;
      const seatFailure = (seatIndex: number, error: OrchestratorMcpFailure) => {
        const title = tasks[seatIndex]?.title;
        return failure(
          error.code,
          `Seat ${seatIndex + 1}${title === undefined ? "" : ` (${title})`}: ${error.message}`,
        );
      };
      const context = [
        input.sharedContext?.trim() ? `Shared wave context:\n${input.sharedContext.trim()}` : "",
        digest ? `Parent conversation digest:\n${digest}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const briefs = tasks.map((task) =>
        context === "" ? taskPrompt(task) : `${taskPrompt(task)}\n\n${context}`,
      );
      if (waveBriefBytes(briefs.map((brief) => ({ brief }))) > MAX_WAVE_TOTAL_BRIEF_BYTES) {
        return yield* failure(
          "invalid_request",
          `The resolved seat briefs total more than ${MAX_WAVE_TOTAL_BRIEF_BYTES} UTF-8 bytes. Shorten the brief or sharedContext, or use fewer seats.`,
        );
      }
      for (const [seatIndex, task] of tasks.entries()) {
        if (task.outputSchema === undefined) continue;
        const problem = outputRequestProblem(task.outputSchema, { text: briefs[seatIndex]! });
        if (problem !== null)
          return yield* seatFailure(seatIndex, failure("invalid_request", problem));
      }
      const cwd = yield* parentWorkspaceCwd(parent);
      const worktreeStrategy = yield* Effect.cached(delegatedWorkspaceStrategy(parent, {}));
      const reservationDirectory = yield* Effect.cached(worktreesDirectory);
      const resolvedSeats = yield* Effect.forEach(tasks, (task, seatIndex) =>
        Effect.gen(function* () {
          if (
            (task.target?.environmentId !== undefined &&
              task.target.environmentId !== scope.environmentId) ||
            (task.target?.projectId !== undefined &&
              task.target.projectId !== parent.thread.projectId)
          ) {
            return yield* failure(
              "invalid_request",
              "A wave seat must use the parent project and environment.",
            );
          }
          if (task.task.trim() === "" || task.task.length > 120_000) {
            return yield* failure(
              "invalid_request",
              "Seat brief must contain 1 to 120,000 characters.",
            );
          }
          const target = yield* resolveTargetRechecking({
            parent,
            target: task.target,
            providers,
            cwd,
            requireAvailableModel: true,
            ...(task.inheritParentOptions === undefined
              ? {}
              : { inheritParentOptions: task.inheritParentOptions }),
          });
          yield* threadManagement
            .assertProviderInstanceEnabled({
              projectId: parent.thread.projectId,
              commandId,
              instanceId: target.modelSelection.instanceId,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          const runtimeMode = yield* resolveRuntimeMode(
            parent.thread.runtimeMode,
            task.runtimeMode,
            target,
          );
          const interactionMode = yield* resolveInteractionMode(
            parent.thread.interactionMode,
            task.interactionMode,
          );
          const workspaceStrategy =
            task.isolation !== "worktree"
              ? undefined
              : task.baseRef === undefined && task.branch === undefined
                ? yield* worktreeStrategy
                : yield* delegatedWorkspaceStrategy(parent, task);
          return {
            brief: briefs[seatIndex]!,
            ...(task.outputSchema === undefined ? {} : { outputSchema: task.outputSchema }),
            ...(task.executionTimeoutMs === undefined
              ? {}
              : { executionTimeoutMs: task.executionTimeoutMs }),
            ...(input.maxAutoContinuations === undefined
              ? {}
              : { maxAutoContinuations: input.maxAutoContinuations }),
            ...(task.title === undefined ? {} : { label: task.title }),
            modelSelection: target.modelSelection,
            runtimeMode,
            interactionMode,
            ...(readOnlyRole(task.role) ? { workspaceAccess: "read_only" as const } : {}),
            ...(workspaceStrategy === undefined
              ? {}
              : {
                  workspaceStrategy,
                  workspaceReservationDirectory: yield* reservationDirectory,
                }),
          };
        }).pipe(Effect.mapError((error) => seatFailure(seatIndex, error))),
      );
      const seats = resolvedSeats;
      const readOnlyWave = tasks.every(({ role }) => readOnlyRole(role));
      const sharedSeats = seats.flatMap((seat, index) =>
        seat.workspaceStrategy === undefined
          ? [`Seat ${index + 1}${seat.label === undefined ? "" : ` (${seat.label})`}`]
          : [],
      );
      const warnings =
        readOnlyWave || sharedSeats.length === 0
          ? []
          : yield* sharedCheckoutWarnings(parent.thread.id, cwd);
      if (!readOnlyWave && maxParallel > 1 && sharedSeats.length > 1) {
        warnings.push(
          `Wave seats ${sharedSeats.join(", ")} can share this checkout concurrently. Use isolation: "worktree" to avoid concurrent edits.`,
        );
      }
      const result = yield* dispatch({
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId,
        ...(input.contextMode === "fork_latest_stable" ? { forkLatestStable: true } : {}),
        seats,
        ...(roster === undefined ? {} : { rosterId: roster.id, rosterName: roster.name }),
        ...(input.title === undefined ? {} : { title: input.title }),
        maxParallel,
        wakePolicy,
      });
      if (result.wave === undefined)
        return yield* failure("orchestration_error", "Wave was not recorded.");
      return warnings.length === 0
        ? result.wave
        : { ...result.wave, warnings: [...(result.wave.warnings ?? []), ...warnings] };
    }),
    delegateTask: Effect.fn("OrchestratorMcpService.delegateTask")(function* (callerScope, input) {
      // A task never runs elsewhere, so a foreign environment is refused, never run here.
      if (
        input.target?.environmentId !== undefined &&
        input.target.environmentId !== callerScope.environmentId
      ) {
        return yield* failure(
          "invalid_request",
          "Delegated tasks run only in this environment. Omit target.environmentId.",
        );
      }
      const { scope, parent } = yield* loadThreadCaller(callerScope, "delegate_task");
      if (
        input.target?.projectId !== undefined &&
        input.target.projectId !== parent.thread.projectId
      ) {
        return yield* failure(
          "invalid_request",
          "A delegated task runs in this thread's project. Omit target.projectId.",
        );
      }
      const key = yield* requestKey(input.clientRequestId);
      const commandId = stableCommandId({ scope, requestKey: key, operation: "delegate-task" });
      const isRetryOfAcceptedDelegation =
        input.clientRequestId !== undefined && (yield* threadManagement.hasReceipt(commandId));
      const parentRun =
        ThreadManagementService.latestActiveRun(parent) ??
        (yield* backgroundSubagentRun(scope, parent.thread.id));
      const sessionOwnsRun =
        parentRun !== undefined &&
        parentRun.rootNodeId !== null &&
        parentRun.providerInstanceId === scope.thread.providerInstanceId;
      const delegateFailure = (
        error: Effect.Error<ReturnType<typeof threadManagement.dispatch>>,
      ) => {
        if (error._tag === "ThreadManagementProviderInstanceDisabledError")
          return threadManagementFailure(error);
        const detail =
          error._tag === "OrchestratorCommandPreviouslyRejectedError"
            ? error.detail
            : userFacingDispatchErrorMessage(error);
        return failure(
          detail === wakeGroupAdmissionError ? "invalid_request" : "orchestration_error",
          `Unable to create delegated task: ${detail ?? errorMessage(error)}`,
        );
      };
      const readDelegation = Effect.fnUntraced(function* (
        result: Effect.Success<ReturnType<typeof threadManagement.dispatch>>,
        restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
      ) {
        const taskEvent = result.storedEvents.find(
          ({ event }) => event.type === "subagent.updated" && event.payload.origin === "app_owned",
        );
        if (taskEvent?.event.type !== "subagent.updated") {
          return yield* failure(
            "orchestration_error",
            "Delegated task command did not produce a task projection.",
          );
        }
        const task = taskEvent.event.payload;
        if (input.mode !== "wait") return yield* restore(readTask(scope, task.id, false, true));
        // A delegate waiting in its own admission slot for a child queued behind that slot
        // could hold the instance full, so it gets the wake-backed result straight away.
        const childRun = result.storedEvents.find(
          ({ event }) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.threadId === task.childThreadId,
        )?.event;
        const holdsSameInstanceSlot =
          parentRun?.delegatedAdmissionLimit !== undefined &&
          parentRun.providerInstanceId === task.providerInstanceId;
        const queuedBehindSlot =
          holdsSameInstanceSlot &&
          outbox !== undefined &&
          (childRun?.type === "run.created" || childRun?.type === "run.updated") &&
          (yield* outbox
            .awaitsDelegatedAdmission(childRun.payload.id)
            .pipe(Effect.orElseSucceed(() => false)));
        return yield* awaitTask(
          scope,
          task.id,
          key,
          input.timeoutMs,
          task.completionWake === "group_barrier",
          restore,
          queuedBehindSlot,
        );
      });
      if (isRetryOfAcceptedDelegation && (input.wakeGroup !== undefined || !sessionOwnsRun)) {
        const replay = yield* threadManagement
          .replayDelegatedTaskRequest(scope.thread.threadId, commandId)
          .pipe(Effect.mapError(delegateFailure));
        if (replay !== undefined)
          return yield* Effect.uninterruptibleMask((restore) => readDelegation(replay, restore));
      }
      if (!sessionOwnsRun) {
        return yield* failure(
          "parent_not_active",
          "Delegated tasks require an active run owned by this MCP provider session.",
        );
      }
      const providers = yield* loadProviders;
      const digest = isRetryOfAcceptedDelegation
        ? ""
        : yield* parentDigest(parent.thread.id, input.contextMode);
      const brief = taskPrompt(input);
      const cwd = yield* parentWorkspaceCwd(parent);
      const target = yield* resolveTargetRechecking({
        parent,
        target: input.target,
        providers,
        cwd,
        skipProjectEnablementFilter: isRetryOfAcceptedDelegation,
        skipAgentModeRefusal: isRetryOfAcceptedDelegation,
      });
      const runtimeMode = yield* resolveRuntimeMode(
        parent.thread.runtimeMode,
        input.runtimeMode,
        target,
      );
      const interactionMode = yield* resolveInteractionMode(
        parent.thread.interactionMode,
        input.interactionMode,
      );
      const workspaceStrategy =
        input.isolation === "worktree" && !isRetryOfAcceptedDelegation
          ? yield* delegatedWorkspaceStrategy(parent, input)
          : undefined;
      const workspaceReservationDirectory =
        workspaceStrategy === undefined ? undefined : yield* worktreesDirectory;
      const warnings =
        input.isolation === "worktree" || isRetryOfAcceptedDelegation
          ? []
          : yield* sharedCheckoutWarnings(parent.thread.id, cwd);
      const parentNodeId = parentRun.rootNodeId;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // ThreadManagementService.dispatch is the chokepoint for this command
          // type's own enablement check, using the same command id and its
          // receipt-replay exemption, so no separate assert runs here.
          const result = yield* threadManagement
            .dispatch({
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              commandId,
              parentThreadId: scope.thread.threadId,
              parentRunId: parentRun.id,
              parentNodeId,
              task: digest === "" ? brief : `${brief}\n\nParent conversation digest:\n${digest}`,
              ...(input.contextMode === "fork_latest_stable" ? { forkLatestStable: true } : {}),
              ...(input.wakeGroup === undefined ? {} : { wakeGroup: input.wakeGroup }),
              ...(input.executionTimeoutMs === undefined
                ? {}
                : { executionTimeoutMs: input.executionTimeoutMs }),
              ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
              ...(input.maxAutoContinuations === undefined
                ? {}
                : { maxAutoContinuations: input.maxAutoContinuations }),
              ...(input.title === undefined ? {} : { title: input.title }),
              modelSelection: target.modelSelection,
              runtimeMode,
              interactionMode,
              ...(readOnlyRole(input.role) ? { workspaceAccess: "read_only" as const } : {}),
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(workspaceReservationDirectory === undefined
                ? {}
                : { workspaceReservationDirectory }),
              // Async delegations wake the parent on every child terminal; wait
              // delegations deliver through the blocking tool call until `awaitTask`
              // gives up the wait (timeout, cancelled call) and upgrades the wake.
              completionWake:
                input.wakeGroup !== undefined
                  ? "group_barrier"
                  : input.mode === "wait"
                    ? "settled_only"
                    : "always",
            })
            .pipe(Effect.mapError(delegateFailure));
          const task = yield* readDelegation(result, restore);
          return warnings.length === 0
            ? task
            : { ...task, warnings: [...(task.warnings ?? []), ...warnings] };
        }),
      );
    }),
    resumeTask: Effect.fn("OrchestratorMcpService.resumeTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_resume");
      yield* threadManagement
        .dispatch({
          type: "thread.delegatedTask.resume",
          commandId: stableCommandId({
            scope,
            requestKey: input.clientRequestId,
            operation: `task-resume:${input.taskId}`,
          }),
          threadId: scope.thread.threadId,
          taskId: input.taskId,
          expectedSourceRunId: input.expectedSourceRunId,
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      return yield* readTask(scope, input.taskId);
    }),
    taskStatus,
    cancelTask: Effect.fn("OrchestratorMcpService.cancelTask")(function* (callerScope, input) {
      const scope = yield* requireThreadScope(callerScope, "task_cancel");
      yield* requireCapability(scope);
      if (!isTaskCancelInput(input)) {
        return yield* failure("invalid_request", "Pass exactly one of taskId or waveId.");
      }
      const parentId = scope.thread.threadId;
      const key = yield* requestKey(input.clientRequestId);
      const parentProjection = yield* loadThreadRecords(parentId, []);
      const modes = {
        runtimeMode: parentProjection.thread.runtimeMode,
        interactionMode: parentProjection.thread.interactionMode,
      };
      if (input.waveId !== undefined) {
        const waveId = input.waveId;
        const recorded = yield* getWave(parentId, waveId);
        if (recorded === undefined) return yield* waveNotFound(waveId);
        if (recorded.wave.status === "settled") return { waveId, status: "settled" as const };
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        yield* threadManagement
          .dispatch({
            type: "wave.stop",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `cancel-wave:${waveId}`,
            }),
            threadId: parentId,
            waveId,
            reason: agentStopReason(input.reason),
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, { ...modes, refused }),
            Effect.catch((error) =>
              Effect.gen(function* () {
                const refusal = yield* Ref.get(refused);
                if (refusal === undefined) {
                  const message = userFacingDispatchErrorMessage(error);
                  return yield* message === undefined
                    ? threadManagementFailure(error)
                    : failure("orchestration_error", message);
                }
                return yield* failure(
                  refusal.mode === "runtime"
                    ? "runtime_mode_escalation_denied"
                    : "interaction_mode_escalation_denied",
                  `Wave ${waveId} affects work in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's.`,
                );
              }),
            ),
          );
        return { waveId, status: "cancel_requested" as const };
      }
      const taskId = input.taskId!;
      const { result: current, cancellableWhileBound } = yield* prepareTaskRead(scope, taskId);
      const childThreadId = current.childThreadId;
      if (childThreadId === null) return yield* taskNotFound(scope, taskId);
      yield* checkDelegatedStopModes(
        [childThreadId],
        (id) => threadManagement.getThreadShell(id).pipe(Effect.mapError(threadManagementFailure)),
        (id) =>
          threadManagement
            .listAppOwnedChildThreadIds(id)
            .pipe(Effect.mapError(threadManagementFailure)),
        (_id, target) =>
          Effect.gen(function* () {
            yield* resolveRuntimeMode(modes.runtimeMode, target.runtimeMode);
            yield* resolveInteractionMode(modes.interactionMode, target.interactionMode);
          }),
      );
      const parentTask = (yield* loadTasks(scope.thread.threadId, [taskId])).find(
        (task) => task.id === taskId && task.origin === "app_owned",
      );
      const disposeCompletionDelivery =
        parentTask?.completionDelivery?.state === "disposed"
          ? Effect.void
          : threadManagement
              .dispatch({
                type: "delegated_task.completion-delivery.dispose",
                commandId: stableCommandId({
                  scope,
                  requestKey: key,
                  operation: "cancel-task-completion-delivery",
                }),
                parentThreadId: scope.thread.threadId,
                taskId,
              })
              .pipe(
                Effect.asVoid,
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to dispose delegated task ${taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
                ),
              );
      const stopChild = Effect.gen(function* () {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "cancel-task" });
        const reason = agentStopReason(input.reason);
        const command = {
          type: "thread.stop" as const,
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
          reason,
        };
        yield* threadManagement
          .cancelDelegatedTask({
            parentThreadId: scope.thread.threadId,
            taskId,
            command,
            stopDescendants: (remoteDispatch) =>
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
              }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
        const stopped = yield* threadManagement
          .getThreadRecords(childThreadId, ["runs"])
          .pipe(Effect.mapError(threadManagementFailure));
        for (const run of stopped.runs) {
          if (
            run.status !== "queued" ||
            (run.delegatedTaskId !== taskId && run.id !== current.childRunId)
          )
            continue;
          // Stop preserves the queue for Resume. Cancelling a task must also
          // remove that task's queued turn, including a previously held one.
          yield* threadManagement
            .dispatch({
              type: "queued-run.cancel",
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: `cancel-task-queued-run:${run.id}`,
              }),
              threadId: childThreadId,
              runId: run.id,
            })
            .pipe(Effect.mapError(threadManagementFailure));
        }
      });
      // Checked above; a user raising one of these threads meanwhile is
      // caught again under that thread's lock, which leaves it running.
      const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
      const stopWithinLimit = stopChild.pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: parentProjection.thread.runtimeMode,
          interactionMode: parentProjection.thread.interactionMode,
          refused,
        }),
        Effect.catch((error) =>
          Effect.flatMap(Ref.get(refused), (refusal) =>
            Effect.fail(
              refusal === undefined
                ? error
                : failure(
                    refusal.mode === "runtime"
                      ? "runtime_mode_escalation_denied"
                      : "interaction_mode_escalation_denied",
                    `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
                  ),
            ),
          ),
        ),
      );
      // A follow-up that lost its child run stays running on the parent, while its
      // status here comes from the child's last run. Stop on the parent cancels that task.
      const cancelOrphan = Effect.gen(function* () {
        if (
          parentTask?.runId == null ||
          !lifecycleHasActiveWork(decodeDelegatedTaskRow(parentTask))
        )
          return false;
        yield* threadManagement.dispatch({
          type: "subagent.stop",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "cancel-task-orphan",
          }),
          threadId: scope.thread.threadId,
          runId: parentTask.runId,
          subagentId: parentTask.id,
        });
        const { subagents } = yield* threadManagement.getThreadRecords(
          scope.thread.threadId,
          ["subagents"],
          { subagentIds: [taskId] },
        );
        return subagents.some((task) => task.id === taskId && task.status === "cancelled");
      }).pipe(Effect.mapError(threadManagementFailure));
      if (isTerminalTaskStatus(current.status)) {
        // The child can still run work for another turn, so it is stopped either way.
        yield* stopWithinLimit;
        const cancelled = yield* cancelOrphan;
        yield* disposeCompletionDelivery;
        return {
          taskId,
          status: cancelled ? "cancelled" : current.status,
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      const child = yield* loadThreadRecords(childThreadId, ["runs"]);
      const hasBoundChildRun = child.runs.some(
        (run) =>
          run.delegatedTaskId === taskId ||
          (child.thread.forkedFrom?.type === "node" &&
            child.thread.forkedFrom.nodeId === taskId &&
            run.ordinal === 1),
      );
      if (
        current.workState !== "waiting_for_children" &&
        !(hasBoundChildRun && cancellableWhileBound) &&
        ThreadManagementService.latestActiveRun(child) === undefined &&
        !child.runs.some(
          (run) =>
            run.status === "queued" &&
            (run.delegatedTaskId === taskId || run.id === current.childRunId),
        )
      ) {
        if (yield* cancelOrphan) return { taskId, status: "cancelled" };
        return yield* failure(
          "task_not_cancellable",
          `Delegated task ${taskId} has no interruptible child run.`,
        );
      }
      yield* stopWithinLimit;
      yield* disposeCompletionDelivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
            taskId,
            cause,
          }),
        ),
      );
      return {
        taskId,
        status: "cancel_requested",
      };
    }),
    listThreads: Effect.fn("OrchestratorMcpService.listThreads")(function* (scope, input) {
      const { parent } = yield* loadCaller(scope, []);
      const projectId = input.allProjects
        ? null
        : yield* resolveProjectTarget(
            parent,
            input.projectId,
            "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a Hobotnica thread.",
          );
      if (!input.allProjects && input.projectId !== undefined) {
        yield* requireProject(input.projectId);
      }
      const listFailure = (error: unknown) =>
        failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`);
      const projectThreads = yield* threadManagement
        .listProjectThreads({
          projectId: projectId ?? undefined,
          includeSubagents: input.includeSubagents === true,
        })
        .pipe(Effect.mapError(listFailure));
      // An empty list is no filter: clients that fill every optional field send `[]`.
      const statuses =
        input.statuses === undefined || input.statuses.length === 0
          ? null
          : new Set(input.statuses);
      const titleContains = input.titleContains?.toLocaleLowerCase();
      // A live status needs a source the index's mayBeLive covers, so a live-only filter
      // skips building shells for every thread that cannot match.
      const mayBeLiveIds =
        statuses !== null &&
        [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status))
          ? new Set(
              (yield* threadManagement
                .listActiveShellIndex()
                .pipe(Effect.mapError(listFailure))).flatMap((entry) =>
                entry.mayBeLive ? [entry.id] : [],
              ),
            )
          : null;
      const candidates = projectThreads
        .filter((thread) => mayBeLiveIds === null || mayBeLiveIds.has(thread.id))
        .filter(
          (thread) =>
            input.settled === undefined || threadSettlement(thread).settled === input.settled,
        )
        .filter(
          (thread) =>
            titleContains === undefined || thread.title.toLocaleLowerCase().includes(titleContains),
        );
      // Shells are the costly part, so build them only for the threads the page needs.
      const shellsOf = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
        threads.length === 0
          ? Effect.succeed([])
          : threadManagement
              .getShellSnapshot({ location: "active", threadIds: threads.map(({ id }) => id) })
              .pipe(
                Effect.map((snapshot) => {
                  const shellsById = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
                  return threads.flatMap(({ id }) => shellsById.get(id) ?? []);
                }),
                Effect.mapError(listFailure),
              );
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
      let page: ReadonlyArray<OrchestrationV2ThreadShell>;
      let total: number;
      if (statuses === null) {
        total = candidates.length;
        page = yield* shellsOf(candidates.slice(cursor, cursor + limit));
      } else {
        // Status is derived from the shell.
        const filtered = (yield* shellsOf(candidates)).filter((thread) =>
          statuses.has(listedThreadStatus(thread)),
        );
        total = filtered.length;
        page = filtered.slice(cursor, cursor + limit);
      }
      const nextCursor = cursor + limit < total ? cursor + limit : null;
      return {
        projectId,
        currentThreadId: parent?.thread.id ?? null,
        threads: page.map((shell) => listItemFromShell(scope, shell)),
        nextCursor,
        total,
      } satisfies OrchestratorMcpThreadListResult;
    }),
    readThread: Effect.fn("OrchestratorMcpService.readThread")(function* (scope, input) {
      const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
      const { parent, target, shell, threadId, runCount } = yield* loadReadableThread(
        scope,
        input.threadId,
        runLimit,
      );
      const view = input.view ?? "messages";
      const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
      const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
      const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;
      const timeline = yield* threadManagement
        .getTimelinePage(threadId, {
          ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
          ...(newestFirst
            ? { beforePosition: input.beforePosition ?? Number.POSITIVE_INFINITY }
            : {}),
          limit,
          view,
          ...(input.itemTypes === undefined ? {} : { itemTypes: input.itemTypes }),
          ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
      for (const row of timeline.items) {
        if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
        const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
        ids.push(row.item.messageId);
        messageIdsByThread.set(row.sourceThreadId, ids);
      }
      const sourceMessages = yield* Effect.forEach(
        [...messageIdsByThread],
        ([threadId, messageIds]) =>
          threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
            Effect.map((records) => [threadId, records.messages] as const),
            Effect.mapError(threadManagementFailure),
          ),
        { concurrency: 1 },
      );
      const messagesByThreadId = new Map(sourceMessages);
      const thread = threadDetail(
        scope,
        target,
        runCount,
        timeline.totalItems,
        shell,
        input.afterPosition === undefined &&
          input.itemId === undefined &&
          (input.beforePosition === undefined || input.beforePosition >= timeline.totalItems),
      );
      const recentRuns = target.runs
        .toSorted((left, right) => right.ordinal - left.ordinal)
        .slice(0, runLimit)
        .map((run) => threadRun(target, run));
      const waveRunLedgers = Object.fromEntries(
        Object.entries(target.waveRunLedgers ?? {})
          .slice(0, THREAD_READ_WAVE_LEDGER_LIMIT)
          .filter(
            ([id, rollup]) =>
              jsonBytes({ [id]: rollup }) <=
              THREAD_READ_WAVE_LEDGER_MAX_BYTES / THREAD_READ_WAVE_LEDGER_LIMIT,
          ),
      );
      const ledger = {
        ...(target.runLedger === undefined ? {} : { runLedger: target.runLedger }),
        ...(target.waveRunLedgers === undefined ? {} : { waveRunLedgers }),
      };
      const find =
        input.query === undefined
          ? undefined
          : yield* threadManagement
              .searchThread({ threadId, query: input.query, includeMessageTools: true })
              .pipe(Effect.mapError(threadManagementFailure));
      const header = input.omitHeader ? {} : { thread, recentRuns, ...ledger };
      const { items, start } = timelineItemsWithinBudget(
        {
          ...header,
          ...(find === undefined ? {} : { find }),
          nextPosition: null,
          hasMore: false,
          earlierPosition: null,
        },
        timeline.items.map((row) => ({
          row,
          maxChars,
          messagesOnly: view === "messages",
          messagesByThreadId,
          ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
        })),
        newestFirst,
      );
      const page = timeline.items.slice(start, start + items.length);
      const returnedRunIds = new Set(
        page.filter((row) => row.sourceThreadId === threadId).map((row) => row.item.runId),
      );
      const tasks =
        parent === undefined
          ? []
          : directAppOwnedChildTasks(
              {
                thread: parent.thread,
                subagents: yield* loadTasks(
                  parent.thread.id,
                  directChildTaskIds(target, returnedRunIds),
                ),
              },
              target,
              returnedRunIds,
            );
      // A read past the end of an item's text shows the agent nothing to acknowledge.
      const readPastEnd = (input.textOffset ?? 0) > 0 && items.every((item) => !item.text);
      if (parent !== undefined && scope.thread !== undefined && tasks.length > 0 && !readPastEnd) {
        for (const task of tasks) {
          const transfer = taskResultTransfer(parent.thread.id, target, task);
          const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
          const resultRunIds = resultRunId === undefined ? [] : [resultRunId];
          const resultRecords = yield* threadManagement
            .getThreadRecords(threadId, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            pageIncludesTerminalTaskResult({
              parentThreadId: parent.thread.id,
              items,
              task,
              target: { ...target, ...resultRecords },
            })
          ) {
            yield* readTask(
              scope as McpThreadInvocationScope,
              task.id,
              false,
              true,
              "thread-read-acknowledge",
            );
          }
        }
      }
      return {
        ...header,
        ...(find === undefined ? {} : { find }),
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
        earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
      } satisfies OrchestratorMcpThreadReadResult;
    }),
    sendToThread: Effect.fn("OrchestratorMcpService.sendToThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);

      const mode = input.mode ?? "auto";
      const key = yield* requestKey(input.clientRequestId);
      const messageId = stableOperationMessageId({
        scope,
        requestKey: key,
        operation: "thread-send",
      });
      const result = yield* threadManagement
        .sendToThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-send",
          }),
          threadId: input.threadId,
          ...(parent === undefined ? {} : { senderThreadId: parent.thread.id }),
          // A linked environment's agent has no thread here; the link names it.
          ...(parent === undefined && scope.client?.senderThread !== undefined
            ? { linkedSender: scope.client.senderThread }
            : {}),
          messageId,
          text: input.message,
          attachments: [],
          mode,
          ...(input.freshContext ? { freshContext: true } : {}),
          ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to send to thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      return {
        threadId: input.threadId,
        link: threadLinkFor(scope, input.threadId, target.thread.title),
        messageId,
        runId: result.run.id,
        ...(result.run.delegatedTaskId === undefined ? {} : { taskId: result.run.delegatedTaskId }),
        status: result.run.status,
        delivery: result.delivery,
      } satisfies OrchestratorMcpThreadSendResult;
    }),
    waitForThread: Effect.fn("OrchestratorMcpService.waitForThread")(function* (scope, input) {
      const { parent, target } = yield* loadScopedThread(scope, input.threadId, []);
      const result = yield* threadManagement
        .waitForThread({
          projectId: target.thread.projectId,
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          timeoutMs: Math.min(
            MAX_WAIT_TIMEOUT_MS,
            Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
          ),
          ...(input.untilDelegatedWorkSettled === true ? { untilDelegatedWorkSettled: true } : {}),
          ...(input.untilOutput === true ? { untilOutput: true } : {}),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const status = result.run === null ? "idle" : runOutcome(result.run);
      // A task's first run carries no task id; the child's untagged runs continue that task
      // until it has a result.
      const taskId =
        result.run?.delegatedTaskId ??
        (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
      const ownedTask =
        result.timedOut &&
        status !== "waiting" &&
        parent !== undefined &&
        taskId !== undefined &&
        (yield* loadTasks(parent.thread.id, [taskId])).some(
          (task) =>
            task.id === taskId &&
            task.origin === "app_owned" &&
            task.threadId === parent.thread.id &&
            task.childThreadId === input.threadId &&
            task.completionDelivery?.state !== "disposed" &&
            (result.run?.delegatedTaskId !== undefined || task.result === null),
        );
      // A child waiting on a question or approval needs an answer, not a wake.
      const childRequests = ownedTask
        ? (yield* threadManagement
            .getThreadRecords(input.threadId, ["runtimeRequests"])
            .pipe(Effect.mapError(threadManagementFailure))).runtimeRequests
        : [];
      const wakesCaller =
        ownedTask &&
        !childRequests.some(
          (request) => request.status === "pending" && request.responseCapability.type === "live",
        );
      return {
        threadId: input.threadId,
        runId: result.run?.id ?? null,
        status,
        timedOut: result.timedOut,
        ...(wakesCaller ? { next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT } : {}),
        ...(result.resultRun === undefined
          ? {}
          : {
              resultRun: { runId: result.resultRun.id, status: runOutcome(result.resultRun) },
            }),
        ...(result.run?.output === undefined ? {} : { output: result.run.output.value }),
      } satisfies OrchestratorMcpThreadWaitResult;
    }),
    interruptThread: Effect.fn("OrchestratorMcpService.interruptThread")(function* (scope, input) {
      const { parent, limits, target } = yield* loadScopedThread(scope, input.threadId, ["runs"]);
      if (target.thread.lineage?.relationshipToParent === "subagent") {
        return yield* failure(
          "invalid_request",
          "Cancel a delegated child with task_cancel({ taskId }).",
        );
      }
      yield* assertLiveCallerForOtherThread(scope, parent, target);
      yield* assertTargetWithinLimits(limits, target.thread);
      const key = yield* requestKey(input.clientRequestId);
      // A peer from before `stop` drops it when decoding, so it interrupts
      // the run instead, as this call did then.
      if (input.stop === true) {
        const commandId = stableCommandId({ scope, requestKey: key, operation: "thread-stop" });
        const reason = agentStopReason(input.reason);
        // The cause goes to the log; the caller learns only that the stop failed.
        const stopFailed = (error: unknown) =>
          Effect.logWarning("orchestrator-mcp.thread-stop-failed", {
            threadId: input.threadId,
            error,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                failure("orchestration_error", `Unable to stop thread ${input.threadId}.`),
              ),
            ),
          );
        const stopped = yield* threadManagement
          .dispatch({
            type: "thread.stop",
            commandId,
            threadId: input.threadId,
            reason,
          })
          .pipe(Effect.catch(stopFailed));
        // A retry with the same clientRequestId repeats only the stops that failed.
        yield* threadManagement
          .stopDelegatedTasks({ threadId: input.threadId, commandId, reason })
          .pipe(Effect.catch(stopFailed));
        // The run this stop interrupted, from its own events, so a retry
        // reports the same run even if another has started since. Stop also
        // holds queued runs and marks runs it could not interrupt, with no
        // provider turn; neither is the run it interrupted.
        const interrupted = stopped.storedEvents.find(
          ({ event }) =>
            (event.type === "run.updated" && event.payload.status === "interrupted") ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "run_interrupt_request" &&
              event.payload.providerTurnId !== null),
        )?.event.runId;
        return {
          threadId: input.threadId,
          runId: interrupted ?? null,
          status: interrupted === undefined ? "no_active_run" : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      const result = yield* threadManagement
        .interruptThread({
          projectId: target.thread.projectId,
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-interrupt",
          }),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          reason: agentStopReason(input.reason),
        })
        .pipe(
          Effect.mapError((error) =>
            isThreadManagementError(error)
              ? threadManagementFailure(error)
              : failure(
                  "orchestration_error",
                  `Unable to interrupt thread ${input.threadId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                ),
          ),
        );
      if (result.type === "no_active_run") {
        return {
          threadId: input.threadId,
          runId: null,
          status: "no_active_run",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
      } satisfies OrchestratorMcpThreadInterruptResult;
    }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | SecureRandom.SecureRandom
  | SubagentActivityHub
  | ThreadManagementService.ThreadManagementService
  | ThreadLaunchService.ThreadLaunchService
  | GitVcsDriver.GitVcsDriver
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProjectService.ProjectService
  | SecretRequests.SecretRequests
  | ServerSettings.ServerSettingsService
> = Layer.effect(OrchestratorMcpService, make);

import { isDelegatedTaskLifecyclePaused } from "@hobotnica/shared/delegatedTaskLifecycle";
import { delegatedChildStopCommandId, delegatedTasksOwnedRunIds } from "./orchestrator/helpers.ts";
import {
  decodeDelegatedTaskRow,
  lifecycleHasActiveWork,
} from "./orchestrator/delegatedTaskReducer.ts";
import type {
  ActiveThreadListEntry,
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRuntimeResponseContext,
  ProjectionRecords,
  ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import {
  type ChatAttachment,
  CommandId,
  isDelegatedAppThread,
  isListedThreadLineage,
  MessageId,
  OrchestrationV2ForceStopThreadError,
  type OrchestrationV2ForceStopThreadInput,
  type OrchestrationV2ForceStopThreadResult,
  type ModelSelection,
  type OrchestrationV2Actor,
  type OrchestrationV2Command,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2CreationSource,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  type ProviderSessionId,
  resolveProjectProviderInstanceEnabled,
  RunId,
  type RuntimeRequestId,
  type ScheduledTaskId,
  ThreadId,
  type TurnItemId,
} from "@hobotnica/contracts";
import { delegatedTaskProgress } from "@hobotnica/provider-core/server/subagentProjection";
import { derivePendingBackgroundWork } from "@hobotnica/shared/orchestrationV2PendingBackgroundWork";
import { AgentScope } from "@hobotnica/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import { makeReadSupport } from "./projection/readSupport.ts";
import { makeWindowReads } from "./projection/windowReads.ts";
import {
  decodeTurnItemPayload,
  encodeIdList,
  shellStatusFromStoredRunStatus,
} from "./projection/helpers.ts";

import { ACTIVE_RUN_STATUSES, isActiveRun } from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { DispatchModeLimit, exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import { projectTurnItemForDetail } from "./WireProjection.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import {
  checkOutput,
  delegatedOutputTooLarge,
  MAX_DELEGATED_RESULT_BYTES,
  outputRequestProblem,
} from "./runOutput.ts";

export type ThreadManagementSendMode = "auto" | "queue" | "steer" | "restart";

export interface ThreadManagementProvenance {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export function withCreationProvenance(
  command: OrchestrationV2Command,
  provenance: ThreadManagementProvenance,
): OrchestrationV2Command {
  switch (command.type) {
    case "thread.create": {
      // Only the server stamps a link's origin or folds in a first message, so a client cannot.
      const {
        linkOrigin: _linkOrigin,
        delegatedFrom: _delegatedFrom,
        initialMessage: _initialMessage,
        workflowRun: _workflowRun,
        ...rest
      } = command;
      return { ...rest, ...provenance };
    }
    case "message.dispatch":
    case "thread.fork":
    case "delegated_task.request":
      return { ...command, ...provenance };
    default:
      return command;
  }
}

export type ThreadManagementTerminalRunStatus = Extract<
  OrchestrationV2Run["status"],
  "completed" | "failed" | "cancelled" | "interrupted" | "rolled_back"
>;

export interface ThreadManagementSendInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: OrchestrationV2LinkedSender;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly modelSelection?: ModelSelection;
  readonly mode: ThreadManagementSendMode;
  /** Start a new provider session; the orchestrator queues it instead of steering. */
  readonly freshContext?: boolean;
  /** Ask the run for a result as data matching this JSON Schema; it is queued, never steered. */
  readonly outputSchema?: Readonly<Record<string, Schema.Json>>;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}

export interface ThreadManagementSendResult {
  readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "turnItems"
  >;
  readonly message: OrchestrationV2ConversationMessage;
  readonly run: OrchestrationV2Run;
  readonly turnItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> | null;
  readonly delivery: "started" | "queued" | "steered" | "restarted";
  /** With `steered`: whether the provider has read the message yet. */
  readonly read?: boolean;
}

export interface ThreadManagementWaitInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly timeoutMs: number;
  /**
   * Also wait until the thread's own delegated work settles: an ended run
   * still owes the thread's answer while a child, a background task or a
   * completion delivery will wake it again, as a delegated task's result does.
   */
  readonly untilDelegatedWorkSettled?: boolean;
  /**
   * Also wait until the run has the result it was asked for. A turn may end without one while
   * its agent waits to be woken, and submit it from a later turn.
   */
  readonly untilOutput?: boolean;
}

export interface ThreadManagementWaitResult {
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run | null;
  readonly timedOut: boolean;
  /** With `untilDelegatedWorkSettled`, once settled: the run with the thread's final answer. */
  readonly resultRun?: OrchestrationV2Run;
}

export interface ThreadManagementInterruptInput {
  readonly projectId: ProjectId;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly reason?: string;
}

export type ThreadManagementInterruptResult =
  | {
      readonly type: "interrupt_requested";
      readonly run: OrchestrationV2Run;
      readonly dispatch: Orchestrator.OrchestratorV2DispatchResult;
    }
  | { readonly type: "no_active_run" }
  | {
      readonly type: "already_terminal";
      readonly run: OrchestrationV2Run & { readonly status: ThreadManagementTerminalRunStatus };
    };

export class ThreadManagementThreadNotFoundError extends Schema.TaggedError<ThreadManagementThreadNotFoundError>()(
  "ThreadManagementThreadNotFoundError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found in project ${this.projectId}.`;
  }
}

export class ThreadManagementRunNotFoundError extends Schema.TaggedError<ThreadManagementRunNotFoundError>()(
  "ThreadManagementRunNotFoundError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} does not belong to thread ${this.threadId}.`;
  }
}

export class ThreadManagementThreadArchivedError extends Schema.TaggedError<ThreadManagementThreadArchivedError>()(
  "ThreadManagementThreadArchivedError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread ${this.threadId} is archived and cannot receive messages.`;
  }
}

export class ThreadManagementNoSteerableRunError extends Schema.TaggedError<ThreadManagementNoSteerableRunError>()(
  "ThreadManagementNoSteerableRunError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} has no running turn that can be restarted.`;
  }
}

export class ThreadManagementRunOutputRejectedError extends Schema.TaggedError<ThreadManagementRunOutputRejectedError>()(
  "ThreadManagementRunOutputRejectedError",
  {
    threadId: ThreadId,
    /** One of a few fixed sentences. What a submission got wrong is in `cause`. */
    problem: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.problem;
  }
}

export class ThreadManagementThreadNotInterruptibleError extends Schema.TaggedError<ThreadManagementThreadNotInterruptibleError>()(
  "ThreadManagementThreadNotInterruptibleError",
  {
    threadId: ThreadId,
    runId: RunId,
  },
) {
  override get message(): string {
    return `Run ${this.runId} is not currently interruptible.`;
  }
}

export class ThreadManagementProjectionLoadError extends Schema.TaggedError<ThreadManagementProjectionLoadError>()(
  "ThreadManagementProjectionLoadError",
  {
    projectId: ProjectId,
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Unable to load thread ${this.threadId} in project ${this.projectId}.`;
  }
}

export class ThreadManagementProjectThreadsListError extends Schema.TaggedError<ThreadManagementProjectThreadsListError>()(
  "ThreadManagementProjectThreadsListError",
  {
    projectId: Schema.optional(ProjectId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.projectId === undefined
      ? "Unable to list threads."
      : `Unable to list threads in project ${this.projectId}.`;
  }
}

export class ThreadManagementDurableRunProjectionError extends Schema.TaggedError<ThreadManagementDurableRunProjectionError>()(
  "ThreadManagementDurableRunProjectionError",
  {
    threadId: ThreadId,
    messageId: MessageId,
  },
) {
  override get message(): string {
    return `Message ${this.messageId} was accepted on thread ${this.threadId} without a durable run projection.`;
  }
}

export class ThreadManagementWorktreeRestoreError extends Schema.TaggedError<ThreadManagementWorktreeRestoreError>()(
  "ThreadManagementWorktreeRestoreError",
  {
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const detail = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Couldn't recreate the missing workspace of thread ${this.threadId}, so the message was not sent.${detail}`;
  }
}

export class ThreadManagementProviderInstanceDisabledError extends Schema.TaggedError<ThreadManagementProviderInstanceDisabledError>()(
  "ThreadManagementProviderInstanceDisabledError",
  {
    projectId: ProjectId,
    instanceId: ProviderInstanceId,
  },
) {
  override get message(): string {
    return `Provider instance "${this.instanceId}" is disabled for project ${this.projectId}.`;
  }
}

export class ThreadManagementBackgroundWaitError extends Schema.TaggedError<ThreadManagementBackgroundWaitError>()(
  "ThreadManagementBackgroundWaitError",
  {
    threadId: ThreadId,
    reason: Schema.Literals([
      "unsupported",
      "user_action_unsupported",
      "unavailable",
      "failed",
      "unmatched",
    ]),
    unmatchedKind: Schema.optional(Schema.Literal("foreground_subagent")),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported":
        return "This provider cannot mark background work as awaited.";
      case "user_action_unsupported":
        return "This provider keeps the turn running during background waits. Omit needsUserAction and tell the user what to do.";
      case "unavailable":
        return "This thread has no live provider session.";
      case "failed":
        return "Hobotnica recorded nothing: the session was too busy to answer. Call `hobotnica_background_wait` again with the same input before you end your turn, more than once if needed.";
      case "unmatched":
        if (this.unmatchedKind === "foreground_subagent") {
          return "This wait cannot wake you: Claude Code stops these tasks as soon as the subagent that started them ends its turn. If you are that subagent, do not end your turn yet. Wait for them within this turn, read their output, then report.";
        }
        return "None of these IDs is running background work on this thread, so this request registers no wait for them. If the task already finished, read its output now. Otherwise pass the task ID of a background command or Monitor you started. Subagent, Agent tool, and Workflow runs already keep the thread working until they finish, and delegate_task IDs don't go here either.";
    }
  }
}

export const ThreadManagementError = Schema.Union([
  ThreadManagementThreadNotFoundError,
  ThreadManagementRunNotFoundError,
  ThreadManagementThreadArchivedError,
  ThreadManagementNoSteerableRunError,
  ThreadManagementRunOutputRejectedError,
  ThreadManagementThreadNotInterruptibleError,
  ThreadManagementProjectionLoadError,
  ThreadManagementProjectThreadsListError,
  ThreadManagementDurableRunProjectionError,
  ThreadManagementProviderInstanceDisabledError,
  ThreadManagementWorktreeRestoreError,
]);
export type ThreadManagementError = typeof ThreadManagementError.Type;

type ThreadManagementFailure = ThreadManagementError | Orchestrator.OrchestratorV2Error;

const orchestratorReads = [
  "searchThreadStream",
  "searchThread",
  "getThreadHistoryPage",
  "getTimelinePage",
  "getMessageCount",
  "getRunCount",
  "getMessagesById",
  "getThreadRecords",
  "getThreadProjection",
  "getThreadSnapshot",
  "getThreadSnapshotWindow",
  "listActiveSubagentThreadIds",
  "listActiveShellIndex",
  "listOlderSettledThreads",
  "getThreadShell",
  "getWave",
  "listAppOwnedChildThreadIds",
  "getQuotaSwitchOffer",
  "getUsageLimitObservations",
  "getThreadEventSequence",
  "isTaskTimeoutClaimed",
  "delegatedTaskResultPending",
  "streamRunLedgerChanges",
  "streamStoredEventsFrom",
  "streamDomainEvents",
  "streamReactorEvents",
] as const;

export interface ThreadManagementServiceShape extends Pick<
  Orchestrator.OrchestratorV2["Service"],
  (typeof orchestratorReads)[number]
> {
  readonly dispatch: (
    command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
  ) => Effect.Effect<
    Orchestrator.OrchestratorV2DispatchResult,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2GetTurnItemResult, Orchestrator.OrchestratorV2Error>;
  readonly getRuntimeResponseContext: (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
  }) => Effect.Effect<
    ProjectionRuntimeResponseContext,
    ThreadManagementProjectionLoadError | ThreadManagementThreadNotFoundError
  >;
  readonly getProjectThreadRecords: <K extends ProjectionRecordField>(
    input: { readonly projectId: ProjectId; readonly threadId: ThreadId },
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<
    ProjectionRecords<K>,
    ThreadManagementProjectionLoadError | ThreadManagementThreadNotFoundError
  >;
  readonly getShellSnapshot: (
    options?: Pick<
      ShellSnapshotOptions,
      "location" | "projectId" | "unsettledOnly" | "worktreePath" | "threadIds"
    >,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>;
  readonly readShellSnapshot: (
    options?: Pick<ShellSnapshotOptions, "location" | "worktreePath" | "threadIds">,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, Orchestrator.OrchestratorV2Error>,
    Orchestrator.OrchestratorV2Error
  >;
  /** Omit `projectId` to list every project's threads. Side chats are never listed. */
  readonly listProjectThreads: (input: {
    readonly projectId?: ProjectId | undefined;
    readonly includeSubagents: boolean;
  }) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, ThreadManagementError>;
  readonly getInactiveThreadStatuses: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<
    ReadonlyMap<ThreadId, OrchestrationV2ShellThreadStatus>,
    ThreadManagementProjectThreadsListError
  >;
  readonly sendToThread: (
    input: ThreadManagementSendInput,
  ) => Effect.Effect<ThreadManagementSendResult, ThreadManagementFailure>;
  /** Stores what the thread's running turn returns, once it fits the schema that turn declared. */
  readonly submitRunOutput: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly json: string;
  }) => Effect.Effect<{ readonly runId: RunId }, ThreadManagementFailure>;
  readonly assertProviderInstanceEnabled: (input: {
    readonly projectId: ProjectId;
    readonly commandId: CommandId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<void, ThreadManagementProviderInstanceDisabledError>;
  readonly isProviderInstanceEnabledForProject: (input: {
    readonly projectId: ProjectId;
    readonly instanceId: ProviderInstanceId;
  }) => Effect.Effect<boolean>;
  /** Receipt replays start no work; skip enablement checks with the same command id so settings cannot reject accepted retries. */
  readonly replayDelegatedTaskRequest: Orchestrator.OrchestratorV2Shape["replayDelegatedTaskRequest"];
  readonly preflightQuestionAttachments: Orchestrator.OrchestratorV2Shape["preflightQuestionAttachments"];
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  readonly hasAcceptedReceipt: (commandId: CommandId) => Effect.Effect<boolean>;
  readonly waitForThread: (
    input: ThreadManagementWaitInput,
  ) => Effect.Effect<ThreadManagementWaitResult, ThreadManagementError>;
  /** Waits for the agent's run and automatic follow-ups before settling.
   * A new user turn or an unsuccessful ending leaves the thread active. */
  readonly settleAfterRun: (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, ThreadManagementFailure>;
  readonly settleThread: (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly byOwnAgent: boolean;
  }) => Effect.Effect<
    { readonly sequence: number } | { readonly settlesWhenTurnEnds: true },
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly interruptThread: (
    input: ThreadManagementInterruptInput,
  ) => Effect.Effect<ThreadManagementInterruptResult, ThreadManagementFailure>;
  readonly switchQuotaAndContinue: Orchestrator.OrchestratorV2Shape["switchQuotaAndContinue"];
  /**
   * Kills the thread's agent for a provider that no longer responds, then ends
   * its turn as interrupted. Never kills a process other working threads share.
   */
  readonly forceStopThread: (
    input: OrchestrationV2ForceStopThreadInput,
  ) => Effect.Effect<OrchestrationV2ForceStopThreadResult, OrchestrationV2ForceStopThreadError>;
  readonly awaitBackgroundTasks: (input: {
    readonly threadId: ThreadId;
    readonly taskIds: ReadonlyArray<string>;
    readonly awaited: boolean;
    readonly needsUserAction?: boolean;
  }) => Effect.Effect<
    { readonly matched: ReadonlyArray<string>; readonly unmatched: ReadonlyArray<string> },
    ThreadManagementBackgroundWaitError
  >;
  readonly stopDelegatedTasks: (input: {
    readonly remoteDispatch?: Orchestrator.OrchestratorV2["Service"]["dispatch"];
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly reason?: string | undefined;
    readonly waveId?: string | undefined;
    readonly waveSubtree?: true;
    readonly ownerRunIds?: ReadonlyArray<RunId> | undefined;
  }) => Effect.Effect<
    void,
    Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
  >;
  readonly recoverDelegatedTask: Orchestrator.OrchestratorV2["Service"]["recoverDelegatedTask"];
  readonly cancelDelegatedTask: Orchestrator.OrchestratorV2["Service"]["cancelDelegatedTask"];
  readonly disposeDelegatedNotice: Orchestrator.OrchestratorV2["Service"]["disposeDelegatedNotice"];
}

export class ThreadManagementService extends Context.Service<
  ThreadManagementService,
  ThreadManagementServiceShape
>()("hobotnica/orchestration-v2/ThreadManagementService") {}

export { ACTIVE_RUN_STATUSES } from "./CommandPolicy.ts";

export function isTerminalRunStatus(
  status: OrchestrationV2Run["status"],
): status is ThreadManagementTerminalRunStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "rolled_back"
  );
}

export function latestRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

function latestRestartContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  let current = run;
  for (let hops = 0; hops < runs.length; hops++) {
    const next = runs.find((candidate) => candidate.restartContinuationOfRunId === current.id);
    if (next === undefined) break;
    current = next;
  }
  return current;
}

export function latestActiveRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(isActiveRun)
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

function latestSteerableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
): OrchestrationV2Run | undefined {
  return projection.runs
    .filter(
      (run) =>
        run.status === "running" &&
        run.activeAttemptId !== null &&
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && turn.status === "running",
        ),
    )
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

const SETTLE_AFTER_RUN_WAIT_MS = 24 * 60 * 60 * 1_000;
const FORCE_STOP_REASON = "Force stopped by user";
const FORCE_STOP_RELEASE_WAIT = "10 seconds";
const isForceStopThreadError = Schema.is(OrchestrationV2ForceStopThreadError);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const readSupport = makeReadSupport({ sql });
  const { presentedShellRunId } = makeWindowReads({ sql, ...readSupport });
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const layerScope = yield* Effect.scope;
  const agentScope = yield* AgentScope;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const worktreeRestore = yield* ThreadWorktreeRestore;

  const assertProviderInstanceEnabled: ThreadManagementServiceShape["assertProviderInstanceEnabled"] =
    (input) =>
      receipts.getByCommandId(input.commandId).pipe(
        Effect.orElseSucceed(() => Option.none()),
        Effect.flatMap((receipt) =>
          Option.isSome(receipt)
            ? Effect.void
            : serverSettings.getSettings.pipe(
                Effect.orDie,
                Effect.flatMap((current) =>
                  resolveProjectProviderInstanceEnabled(current, input.projectId, input.instanceId)
                    ? Effect.void
                    : new ThreadManagementProviderInstanceDisabledError({
                        projectId: input.projectId,
                        instanceId: input.instanceId,
                      }),
                ),
              ),
        ),
      );

  const isProviderInstanceEnabledForProject: ThreadManagementServiceShape["isProviderInstanceEnabledForProject"] =
    (input) =>
      serverSettings.getSettings.pipe(
        Effect.orDie,
        Effect.map((current) =>
          resolveProjectProviderInstanceEnabled(current, input.projectId, input.instanceId),
        ),
      );

  const hasReceipt: ThreadManagementServiceShape["hasReceipt"] = (commandId) =>
    receipts.getByCommandId(commandId).pipe(
      Effect.orElseSucceed(() => Option.none()),
      Effect.map(Option.isSome),
    );

  const hasAcceptedReceipt: ThreadManagementServiceShape["hasAcceptedReceipt"] = (commandId) =>
    receipts.getByCommandId(commandId).pipe(
      Effect.orElseSucceed(() => Option.none()),
      Effect.map((receipt) => Option.isSome(receipt) && receipt.value.status === "accepted"),
    );

  const assertDispatchTargetEnabled = (command: OrchestrationV2ServerCommand) => {
    switch (command.type) {
      case "thread.metadata.update":
        return command.continuation === undefined
          ? Effect.void
          : orchestrator.getThreadRecords(command.threadId, []).pipe(
              Effect.flatMap((projection) =>
                assertProviderInstanceEnabled({
                  projectId: projection.thread.projectId,
                  commandId: command.commandId,
                  instanceId: projection.thread.modelSelection.instanceId,
                }),
              ),
            );
      case "message.dispatch":
        return orchestrator.getThreadRecords(command.threadId, []).pipe(
          Effect.flatMap((projection) =>
            assertProviderInstanceEnabled({
              projectId: projection.thread.projectId,
              commandId: command.commandId,
              instanceId: (command.modelSelection ?? projection.thread.modelSelection).instanceId,
            }),
          ),
        );
      case "delegated_task.request":
        return orchestrator.getThreadRecords(command.parentThreadId, []).pipe(
          Effect.flatMap((parent) =>
            assertProviderInstanceEnabled({
              projectId: parent.thread.projectId,
              commandId: command.commandId,
              instanceId: command.modelSelection.instanceId,
            }),
          ),
        );
      case "prepared-run.release":
      case "prepared-run.retry":
        return orchestrator
          .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
          .pipe(
            Effect.flatMap((projection) => {
              const run = projection.runs.find((candidate) => candidate.id === command.runId);
              return run === undefined
                ? Effect.void
                : assertProviderInstanceEnabled({
                    projectId: projection.thread.projectId,
                    commandId: command.commandId,
                    instanceId: run.providerInstanceId,
                  });
            }),
          );
      default:
        return Effect.void;
    }
  };

  const dispatch: ThreadManagementServiceShape["dispatch"] = (command) =>
    assertDispatchTargetEnabled(command).pipe(Effect.andThen(orchestrator.dispatch(command)));

  const getProjectThreadRecords: ThreadManagementServiceShape["getProjectThreadRecords"] = (
    input,
    fields,
    filter,
  ) =>
    orchestrator.getThreadRecords(input.threadId, fields, filter).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadManagementProjectionLoadError({
            projectId: input.projectId,
            threadId: input.threadId,
            cause,
          }),
      ),
      Effect.filterOrFail(
        (projection) =>
          projection.thread.projectId === input.projectId && projection.thread.deletedAt === null,
        (_projection) =>
          new ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );

  const listProjectThreads: ThreadManagementServiceShape["listProjectThreads"] = (input) =>
    orchestrator.listActiveThreads(input.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadManagementProjectThreadsListError({
            projectId: input.projectId,
            cause,
          }),
      ),
      Effect.map((threads) =>
        threads
          .filter((thread) =>
            input.includeSubagents
              ? thread.lineage.sideChat !== true
              : isListedThreadLineage(thread.lineage) && !isDelegatedAppThread(thread),
          )
          .toSorted(
            (left, right) =>
              DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
              right.id.localeCompare(left.id),
          ),
      ),
    );

  const sendToThread: ThreadManagementServiceShape["sendToThread"] = Effect.fn(
    "ThreadManagementService.sendToThread",
  )(function* (input) {
    const target = yield* getProjectThreadRecords(input, ["runs"], { runStatuses: ["running"] });
    if (target.thread.archivedAt !== null) {
      return yield* new ThreadManagementThreadArchivedError({
        threadId: input.threadId,
      });
    }
    const schemaProblem =
      input.outputSchema === undefined ? null : outputRequestProblem(input.outputSchema, input);
    if (schemaProblem !== null) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: schemaProblem,
      });
    }
    const providerTurnAttemptIds = target.runs.flatMap((run) => run.activeAttemptId ?? []);
    const steerableRun =
      providerTurnAttemptIds.length === 0
        ? undefined
        : latestSteerableRun({
            runs: target.runs,
            providerTurns: (yield* getProjectThreadRecords(input, ["providerTurns"], {
              providerTurnAttemptIds,
            })).providerTurns,
          });
    // A fresh send, or one that asks for a result, never joins a running turn.
    const mode =
      (input.freshContext || input.outputSchema !== undefined) &&
      (input.mode === "steer" || input.mode === "restart")
        ? "queue"
        : input.mode;
    const explicitSteer = mode === "steer" || mode === "restart";
    // A command receipt outlives its target turn. Dispatch validates and replays it.
    const replaysWithoutTarget =
      explicitSteer && steerableRun === undefined && (yield* hasReceipt(input.commandId));
    if (mode === "restart" && steerableRun === undefined && !replaysWithoutTarget) {
      return yield* new ThreadManagementNoSteerableRunError({ threadId: input.threadId });
    }
    // With nothing to steer, a steer starts or queues a turn as `auto` does. The intent lets
    // dispatch do the same under the thread lock when the turn ends after this check.
    const deliveryIntent = mode === "steer" && steerableRun === undefined ? "auto" : mode;

    let dispatchMode: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["dispatchMode"];
    if ((explicitSteer || mode === "auto") && steerableRun !== undefined) {
      dispatchMode = {
        type: mode === "restart" ? "restart_active" : "steer_active",
        targetRunId: steerableRun.id,
      };
    } else {
      dispatchMode = {
        type: mode === "queue" ? "queue_after_active" : "start_immediately",
      };
    }

    // Turn start would fail on its own after the send reported success; a replay keeps its answer.
    // A live steer and a receipt replay without a target turn need no workspace.
    if (!replaysWithoutTarget && dispatchMode.type !== "steer_active") {
      yield* worktreeRestore
        .restore(
          target.thread,
          orchestrator.getThreadShell(input.threadId).pipe(
            Effect.mapError(
              (cause) =>
                new WorktreeRecreateError({
                  worktreePath: target.thread.worktreePath ?? "",
                  branch: target.thread.branch ?? "",
                  cause,
                }),
            ),
          ),
        )
        .pipe(
          Effect.catch((cause) =>
            hasReceipt(input.commandId).pipe(
              Effect.flatMap((replay) =>
                replay
                  ? Effect.void
                  : Effect.fail(
                      new ThreadManagementWorktreeRestoreError({ threadId: input.threadId, cause }),
                    ),
              ),
            ),
          ),
        );
    }

    const dispatched = yield* dispatch({
      type: "message.dispatch",
      commandId: input.commandId,
      threadId: input.threadId,
      messageId: input.messageId,
      ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
      ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      ...(input.linkedSender === undefined ? {} : { linkedSender: input.linkedSender }),
      text: input.text,
      attachments: input.attachments,
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
      dispatchMode,
      ...(deliveryIntent === "auto" || deliveryIntent === "steer" ? { deliveryIntent } : {}),
      ...(mode === "queue" ? { explicitQueue: true as const } : {}),
      createdBy: input.createdBy,
      creationSource: input.creationSource,
    });
    const { messages } = yield* getProjectThreadRecords(input, ["messages"], {
      messageIds: [input.messageId],
    });
    const message = messages.find((candidate) => candidate.id === input.messageId);
    const records = yield* getProjectThreadRecords(input, ["runs"], {
      runIds: message?.runId == null ? [] : [message.runId],
    });
    const run = records.runs.find((candidate) => candidate.id === message?.runId);
    const item =
      run === undefined
        ? null
        : // Migration 94's partial index requires this exact type list and json_valid predicate.
          yield* sql<{ payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_turn_items
              INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
            WHERE thread_id = ${input.threadId} AND type IN ('user_message', 'assistant_message')
              AND json_valid(payload_json) AND json_extract(payload_json, '$.messageId') = ${input.messageId}
            ORDER BY ordinal LIMIT 1
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.succeed(null) : decodeTurnItemPayload(row.payload_json),
            ),
            Effect.mapError(
              (cause) =>
                new ThreadManagementProjectionLoadError({
                  threadId: input.threadId,
                  projectId: input.projectId,
                  cause,
                }),
            ),
          );
    const turnItem =
      item?.type === "user_message" && item.messageId === input.messageId ? item : null;
    const projection = { ...records, messages, turnItems: turnItem === null ? [] : [turnItem] };
    if (
      message === undefined ||
      run === undefined ||
      (turnItem === null && run.status !== "queued")
    ) {
      return yield* new ThreadManagementDurableRunProjectionError({
        threadId: input.threadId,
        messageId: input.messageId,
      });
    }
    // A provider without interrupt-and-restart stops the turn and runs the
    // restart as the next turn. Read from this command's own events, so a replay agrees.
    const restartedAsNextTurn =
      mode === "restart" &&
      dispatched.storedEvents.some(
        ({ event }) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "run_interrupt_request" &&
          event.payload.runId !== run.id,
      );
    const delivery: ThreadManagementSendResult["delivery"] = restartedAsNextTurn
      ? "restarted"
      : turnItem === null || turnItem.inputIntent === "queued_turn"
        ? "queued"
        : turnItem.inputIntent === "turn_start"
          ? "started"
          : mode === "restart"
            ? "restarted"
            : "steered";
    // Dispatch writes a steer as completed at once; only a provider's later completion is a read.
    const read =
      delivery !== "steered" || turnItem === null
        ? undefined
        : turnItem.status === "completed" &&
          turnItem.startedAt !== null &&
          turnItem.completedAt !== null &&
          DateTime.toEpochMillis(turnItem.completedAt) > DateTime.toEpochMillis(turnItem.startedAt);
    return {
      dispatch: dispatched,
      projection,
      message,
      run,
      turnItem,
      delivery,
      ...(read === undefined ? {} : { read }),
    };
  });

  const owedOutputRun = Effect.fn("ThreadManagementService.owedOutputRun")(function* (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    // A turn that ended without its result still owes it: the agent may have ended it to wait
    // for something, and answer from the turn that woke it. Only the newest started run asked for
    // one can owe it, and only while the agent's conversation still reaches it.
    const asked = runs
      .filter(
        (candidate) =>
          candidate.delegatedTaskId === undefined &&
          candidate.outputSchema !== undefined &&
          candidate.status !== "queued" &&
          !cancelledBeforeStart(candidate),
      )
      .toSorted((left, right) => right.ordinal - left.ordinal)[0];
    const owing = asked?.status === "completed" && asked.output === undefined ? asked : undefined;
    const forgotten =
      owing !== undefined &&
      runs.some((later) => later.freshContext === true && later.ordinal > owing.ordinal) &&
      contextBoundaryOrdinal({
        runs,
        turnItems: (yield* orchestrator.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
          turnItemRunIds: runs
            .filter((run) => run.freshContext && run.ordinal > owing.ordinal)
            .map((run) => run.id),
        })).turnItems,
      }) > owing.ordinal;
    return forgotten ? undefined : owing;
  });

  const submitRunOutput: ThreadManagementServiceShape["submitRunOutput"] = Effect.fn(
    "ThreadManagementService.submitRunOutput",
  )(function* (input) {
    const records = yield* orchestrator.getThreadRecords(input.threadId, ["runs"]);
    // A retry of a submission already taken answers for the run it went to, which a run asked for
    // a result since may have followed. Replaying the receipt ignores the command's run and value.
    const receipt = yield* receipts
      .getByCommandId(input.commandId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const anyRun = records.runs[0];
    if (Option.isSome(receipt) && receipt.value.status === "accepted" && anyRun !== undefined) {
      const replayed = yield* orchestrator.dispatch({
        type: "run.output.submit",
        commandId: input.commandId,
        threadId: input.threadId,
        runId: anyRun.id,
        value: null,
      });
      const runId = replayed.storedEvents.find(({ event }) => event.type === "run.output-submitted")
        ?.event.runId;
      if (runId !== undefined) return { runId };
    }
    const active = latestActiveRun(records);
    const owed = yield* owedOutputRun(input.threadId, records.runs);
    const run = active?.outputSchema !== undefined ? active : owed;
    if (active === undefined || run?.outputSchema === undefined) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: "This turn was not asked for a result. Reply in your message instead.",
      });
    }
    const checked = yield* checkOutput(run.outputSchema, input.json);
    if (Result.isFailure(checked)) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: checked.failure.problem,
        ...(checked.failure.cause === undefined ? {} : { cause: checked.failure.cause }),
      });
    }
    if (run.delegatedTaskId !== undefined && delegatedOutputTooLarge(checked.success)) {
      return yield* new ThreadManagementRunOutputRejectedError({
        threadId: input.threadId,
        problem: `The delegated result exceeds ${MAX_DELEGATED_RESULT_BYTES} UTF-8 bytes.`,
      });
    }
    yield* dispatch({
      type: "run.output.submit",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: run.id,
      value: checked.success,
    });
    return { runId: run.id };
  });

  const readDelegatedWorkRecords = (
    input: Pick<ThreadManagementWaitInput, "projectId" | "threadId">,
  ) =>
    getProjectThreadRecords(input, ["runs", "messages", "subagents", "providerThreads"], {
      messageRoles: ["user"],
      monitorNotificationsOnly: true,
    });
  // One update rechecks every wait on a thread. Checks that queue behind a read share the next
  // one. It starts after each of them asked, so it is as fresh as a read of their own.
  const delegatedWorkReads = yield* RcMap.make({
    lookup: (_thread: Pick<ThreadManagementWaitInput, "projectId" | "threadId">) =>
      Effect.sync(() => ({
        lock: Semaphore.makeUnsafe(1),
        started: 0,
        latest: undefined as
          | {
              readonly read: number;
              readonly records: Effect.Success<ReturnType<typeof readDelegatedWorkRecords>>;
            }
          | undefined,
      })),
  });
  // Runs per matching event and is already covered by the waitForThread span.
  const readDelegatedWork = Effect.fnUntraced(function* (input: ThreadManagementWaitInput) {
    const shared = yield* RcMap.get(delegatedWorkReads, {
      projectId: input.projectId,
      threadId: input.threadId,
    });
    const startedBefore = shared.started;
    return yield* shared.lock.withPermit(
      Effect.gen(function* () {
        if (shared.latest === undefined || shared.latest.read <= startedBefore) {
          // Lets the other checks that the same update woke queue behind this one.
          yield* Effect.yieldNow;
          const read = ++shared.started;
          shared.latest = { read, records: yield* readDelegatedWorkRecords(input) };
        }
        return shared.latest.records;
      }),
    );
  }, Effect.scoped);

  const waitForThread: ThreadManagementServiceShape["waitForThread"] = Effect.fn(
    "ThreadManagementService.waitForThread",
  )(function* (input) {
    const loadError = (cause: unknown) =>
      new ThreadManagementProjectionLoadError({
        projectId: input.projectId,
        threadId: input.threadId,
        cause,
      });
    // Taken before the first read, so a run update between that read and
    // the subscription below still replays.
    const afterSequence = yield* orchestrator
      .getThreadEventSequence(input.threadId)
      .pipe(Effect.mapError(loadError));
    // Output and delegated waits can be satisfied by an unrelated later run.
    const readRuns = getProjectThreadRecords(
      input,
      ["runs"],
      input.runId === undefined ||
        input.untilOutput === true ||
        input.untilDelegatedWorkSettled === true
        ? undefined
        : { runIds: [input.runId], includeRestartContinuations: true },
    );
    const target = yield* readRuns;
    const selectedRun =
      input.runId === undefined
        ? latestRun(target)
        : target.runs.find((candidate) => candidate.id === input.runId);
    if (input.runId !== undefined && selectedRun === undefined) {
      return yield* new ThreadManagementRunNotFoundError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (selectedRun === undefined) {
      return { threadId: input.threadId, run: null, timedOut: false };
    }
    // A declined continuation emits no event. When one blocker settles, recheck
    // all the work and subscribe to the next one.
    const continuations = yield* Queue.sliding<OrchestrationV2Run>(1);
    const watchContinuation = (run: OrchestrationV2Run) => {
      Queue.offerUnsafe(continuations, run);
    };
    // A restart cuts a run and continues it as a new run. Follow that chain,
    // so a cut run is not the answer while its continuation is pending.
    // Runs per matching event and is already covered by the waitForThread span.
    const outcome = Effect.fnUntraced(function* (read: ReadonlyArray<OrchestrationV2Run>) {
      let runs = read;
      const continuedRun = Effect.suspend(() => {
        const current = runs.find((candidate) => candidate.id === selectedRun.id);
        return current === undefined
          ? Effect.fail(
              new ThreadManagementRunNotFoundError({
                threadId: input.threadId,
                runId: selectedRun.id,
              }),
            )
          : Effect.succeed(latestRestartContinuation(runs, current));
      });
      let run = yield* continuedRun;
      let pending = false;
      while (isTerminalRunStatus(run.status)) {
        pending = yield* orchestrator
          .restartContinuationPending(run)
          .pipe(Effect.mapError(loadError));
        if (pending) break;
        // A continuation commits its run before its effect settles, so a settled effect
        // may have started one after these runs were read.
        const checkedRunId = run.id;
        runs = (yield* readRuns).runs;
        run = yield* continuedRun;
        if (run.id === checkedRunId) break;
      }
      if (pending) watchContinuation(run);
      const owesOutput =
        input.untilOutput === true &&
        run.status === "completed" &&
        run.outputSchema !== undefined &&
        (yield* owedOutputRun(input.threadId, runs).pipe(Effect.mapError(loadError)))?.id ===
          run.id;
      return { run, settled: isTerminalRunStatus(run.status) && !pending && !owesOutput };
    });
    const untilDelegatedWorkSettled = input.untilDelegatedWorkSettled === true;
    const delegatedWorkResult = Effect.gen(function* () {
      const records = yield* readDelegatedWork(input);
      const progress = delegatedTaskProgress(records);
      const rolledBack =
        progress.resultRun === undefined &&
        records.runs.every((run) => isTerminalRunStatus(run.status));
      if (!rolledBack && progress.state !== "result_available") return undefined;
      const pending = yield* orchestrator
        .delegatedTaskResultPending(input.threadId, undefined, watchContinuation)
        .pipe(Effect.mapError(loadError));
      return pending ? undefined : (progress.resultRun ?? latestRun(records));
    });
    const evaluate = Effect.fn("orchestrationV2.threadManagement.evaluate")(function* (
      runs: ReadonlyArray<OrchestrationV2Run>,
    ) {
      const current = yield* outcome(runs);
      if (!current.settled || !untilDelegatedWorkSettled) {
        return { ...current, resultRun: undefined };
      }
      const resultRun = yield* delegatedWorkResult;
      return { ...current, settled: resultRun !== undefined, resultRun };
    });
    const settledResult = (current: Effect.Success<ReturnType<typeof evaluate>>) => ({
      threadId: input.threadId,
      run: current.run,
      timedOut: !current.settled,
      ...(current.resultRun === undefined ? {} : { resultRun: current.resultRun }),
    });
    const recheck = readRuns.pipe(Effect.flatMap(({ runs }) => evaluate(runs)));
    const initial = yield* evaluate(target.runs);
    if (initial.settled) return settledResult(initial);

    const wait = Stream.merge(
      Stream.mergeAll(
        (
          [
            "run.updated",
            "thread.deleted",
            ...(input.untilOutput === true
              ? (["run.output-submitted", "run.created"] as const)
              : []),
            // What delegated work reads besides runs: tasks and their
            // deliveries, and a provider thread's background tasks.
            ...(untilDelegatedWorkSettled
              ? ([
                  "subagent.updated",
                  "provider-thread.updated",
                  "wave.created",
                  "wave.settled",
                ] as const)
              : []),
          ] as const
        ).map((eventType) =>
          orchestrator.streamStoredEventsFrom({
            threadId: input.threadId,
            afterSequence,
            eventType,
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(
        Stream.mapError(loadError),
        Stream.filter(
          (stored) =>
            untilDelegatedWorkSettled ||
            input.untilOutput === true ||
            stored.event.type !== "run.updated" ||
            stored.event.payload.id === selectedRun.id ||
            stored.event.payload.restartContinuationOfRunId !== undefined,
        ),
      ),
      Stream.fromQueue(continuations).pipe(
        Stream.switchMap((run) => Stream.fromEffect(orchestrator.awaitRestartContinuation(run))),
      ),
    ).pipe(
      Stream.mapEffect(() => recheck),
      Stream.filter((current) => current.settled),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(Math.max(1, input.timeoutMs))),
    );
    const waited = Option.flatten(yield* wait);
    if (Option.isSome(waited)) return settledResult(waited.value);
    // The run may have reached a terminal status while the timeout was
    // winning the race; the final projection read decides what actually
    // happened, so only a still-active run counts as timed out.
    return settledResult(yield* recheck);
  });

  const settleAfterRun: ThreadManagementServiceShape["settleAfterRun"] = Effect.fn(
    "orchestrationV2.threadManagement.settleAfterRun",
  )(function* (input) {
    const requestedAt = yield* DateTime.now;
    const { run } = yield* waitForThread({ ...input, timeoutMs: SETTLE_AFTER_RUN_WAIT_MS });
    if (run?.status !== "completed") return;
    // A message steered into this run and read after the request supersedes it.
    const { turnItems } = yield* getProjectThreadRecords(input, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["user_message"],
    });
    if (
      turnItems.some(
        (item) =>
          item.type === "user_message" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
          item.completedAt !== null &&
          !DateTime.isLessThan(DateTime.makeUnsafe(item.completedAt), requestedAt),
      )
    )
      return;
    const afterSequence = yield* orchestrator.getThreadEventSequence(input.threadId);
    const trySettle = Effect.gen(function* () {
      const sequence = yield* orchestrator.getThreadEventSequence(input.threadId);
      const records = yield* getProjectThreadRecords(input, ["runs"]).pipe(
        Effect.catchTags({ ThreadManagementThreadNotFoundError: () => Effect.succeed(null) }),
      );
      if (records === null) return true;
      // Settling ends every watch; one the agent started after asking to settle must outlive it.
      if (
        threadPullRequestsOf(records.thread).some(
          (link) =>
            link.watch !== undefined &&
            !DateTime.isLessThan(DateTime.makeUnsafe(link.watch.startedAt), requestedAt),
        )
      )
        return true;
      const later = records.runs.filter((candidate) => candidate.ordinal > run.ordinal);
      const cancelledMessageIds = later
        .filter((candidate) => candidate.status === "cancelled")
        .map((candidate) => candidate.userMessageId);
      // Send now cancels a queued run and moves its message into the running turn.
      const steeredMessageIds =
        cancelledMessageIds.length === 0
          ? new Set()
          : new Set(
              (yield* getProjectThreadRecords(input, ["messages"], {
                messageIds: cancelledMessageIds,
              })).messages
                .filter((message) => message.runId === run.id)
                .map((message) => message.id),
            );
      const following = later.filter(
        (candidate) =>
          candidate.status !== "cancelled" || !steeredMessageIds.has(candidate.userMessageId),
      );
      if (following.length > 0) {
        const { messages } = yield* getProjectThreadRecords(input, ["messages"], {
          messageRunIds: following.map((candidate) => candidate.id),
          messageRoles: ["user"],
        });
        const automaticMessageIds = new Set(
          messages
            .filter(
              (message) =>
                message.role === "user" &&
                (message.notification !== undefined || message.delegatedCompletion !== undefined),
            )
            .map((message) => message.id),
        );
        if (
          messages.some((message) => !automaticMessageIds.has(message.id)) ||
          following.some((candidate) => !automaticMessageIds.has(candidate.userMessageId))
        ) {
          return true;
        }
        if (
          following.some(
            (candidate) => candidate.status !== "queued" && !isTerminalRunStatus(candidate.status),
          )
        )
          return false;
        // A wake cancelled before it started (its result was already read in-turn) did nothing.
        if (
          following.some(
            (candidate) =>
              candidate.status !== "queued" &&
              candidate.status !== "completed" &&
              !cancelledBeforeStart(candidate),
          )
        )
          return true;
      }
      const latest = latestRun(records);
      if (latest === undefined) return true;
      return yield* dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`server:settle-after-run:${input.runId}:${sequence}`),
        threadId: input.threadId,
        expectedLatestRunId: latest.id,
      }).pipe(
        Effect.as(true),
        // A notification can start between the projection read and the guarded dispatch.
        Effect.catchTags({
          OrchestratorDispatchError: () => Effect.succeed(false),
          OrchestratorCommandPreviouslyRejectedError: () => Effect.succeed(false),
        }),
      );
    });
    // Background work, open requests and delegated tasks each refuse a settle, and clearing one
    // writes no run update. The slot keeps one recheck owed however many events arrive meanwhile.
    const unblocked = Stream.mergeAll(
      (
        [
          "run.updated",
          "provider-thread.updated",
          "turn-item.updated",
          "runtime-request.updated",
          "subagent.updated",
          "wave.settled",
          "thread.deleted",
        ] as const
      ).map((eventType) =>
        orchestrator.streamStoredEventsFrom({ threadId: input.threadId, afterSequence, eventType }),
      ),
      { concurrency: "unbounded" },
    ).pipe(
      Stream.filter(({ event }) =>
        event.type === "turn-item.updated"
          ? !["pending", "running", "waiting"].includes(event.payload.status)
          : event.type !== "runtime-request.updated" || event.payload.status !== "pending",
      ),
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
    );
    yield* Stream.fromEffect(trySettle).pipe(
      Stream.concat(unblocked.pipe(Stream.mapEffect(() => trySettle))),
      Stream.filter((done) => done),
      Stream.runHead,
      Effect.timeoutOption(Duration.millis(SETTLE_AFTER_RUN_WAIT_MS)),
    );
  });

  const settleThread: ThreadManagementServiceShape["settleThread"] = Effect.fn(
    "orchestrationV2.threadManagement.settleThread",
  )(function* (input) {
    const shell = input.byOwnAgent ? yield* orchestrator.getThreadShell(input.threadId) : null;
    if (shell != null && shell.activeRunId !== null) {
      yield* settleAfterRun({
        projectId: shell.projectId,
        threadId: shell.id,
        runId: shell.activeRunId,
      }).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(layerScope));
      return { settlesWhenTurnEnds: true } as const;
    }
    const result = yield* dispatch({
      type: "thread.settle",
      commandId: input.commandId,
      threadId: input.threadId,
    });
    return { sequence: result.sequence };
  });

  const interruptThread: ThreadManagementServiceShape["interruptThread"] = Effect.fn(
    "ThreadManagementService.interruptThread",
  )(function* (input) {
    const target = yield* getProjectThreadRecords(
      input,
      ["runs"],
      input.runId === undefined ? { runStatuses: ACTIVE_RUN_STATUSES } : { runIds: [input.runId] },
    );
    const explicitRun =
      input.runId === undefined
        ? undefined
        : target.runs.find((candidate) => candidate.id === input.runId);
    if (input.runId !== undefined && explicitRun === undefined) {
      return yield* new ThreadManagementRunNotFoundError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (explicitRun !== undefined && isTerminalRunStatus(explicitRun.status)) {
      return {
        type: "already_terminal",
        run: explicitRun as OrchestrationV2Run & {
          readonly status: ThreadManagementTerminalRunStatus;
        },
      } as const;
    }
    if (explicitRun?.status === "queued") {
      const dispatch = yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: input.commandId,
        threadId: input.threadId,
        runId: explicitRun.id,
      });
      return { type: "interrupt_requested", run: explicitRun, dispatch } as const;
    }
    const interruptibleRun = latestActiveRun(target);
    if (interruptibleRun === undefined) {
      if (input.runId === undefined) {
        return { type: "no_active_run" } as const;
      }
      return yield* new ThreadManagementThreadNotInterruptibleError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    if (input.runId !== undefined && interruptibleRun.id !== input.runId) {
      return yield* new ThreadManagementThreadNotInterruptibleError({
        threadId: input.threadId,
        runId: input.runId,
      });
    }
    const dispatch = yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: input.commandId,
      threadId: input.threadId,
      runId: interruptibleRun.id,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
    return { type: "interrupt_requested", run: interruptibleRun, dispatch } as const;
  });

  const forceStopThread: ThreadManagementServiceShape["forceStopThread"] = Effect.fn(
    "ThreadManagementService.forceStopThread",
  )(
    function* (input) {
      // Under the thread lock no new run can be created between the check and the kill. The
      // settlement below dispatches, which takes that lock itself, so it runs after release.
      const { records, target, killed, restart } = yield* threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const records = yield* orchestrator.getThreadRecords(input.threadId, [
            "runs",
            "providerThreads",
            "providerTurns",
          ]);
          // The run Force stop acts on: the active one, else the latest that started. Queued
          // follow-ups never ran, so they neither count as targets nor supersede the request.
          const target =
            latestActiveRun(records) ??
            records.runs
              .filter((run) => run.status !== "queued")
              .reduce<OrchestrationV2Run | undefined>(
                (current, run) =>
                  current === undefined || run.ordinal > current.ordinal ? run : current,
                undefined,
              );
          if (input.runId !== undefined && input.runId !== target?.id) {
            return yield* new OrchestrationV2ForceStopThreadError({
              threadId: input.threadId,
              reason: "superseded",
            });
          }
          const restart =
            target?.status === "starting"
              ? yield* orchestrator.getStoppingRestart(target)
              : undefined;
          // Shared scopes are never tracked per thread, so this only kills the thread's own agent.
          const killed = yield* agentScope.kill(input.threadId);
          return { records, target, killed, restart };
        }),
      );
      const sessionIds = new Set(
        records.providerThreads.flatMap((providerThread) =>
          providerThread.appThreadId === input.threadId && providerThread.providerSessionId !== null
            ? [providerThread.providerSessionId]
            : [],
        ),
      );
      if (restart !== undefined) sessionIds.add(restart.providerSessionId);
      // Settling ends the rows as stored. A killed process has already closed its own output.
      if (!killed) {
        yield* Effect.forEach(sessionIds, sessions.flushOutput, {
          concurrency: "unbounded",
          discard: true,
        });
      }
      // A run that already ended may still hold background work; settling it is a no-op otherwise.
      const run = target;
      if (run !== undefined) {
        const active = isActiveRun(run);
        const providerTurn =
          restart !== undefined
            ? { id: restart.providerTurnId, providerThreadId: restart.providerThreadId }
            : records.providerTurns.findLast(
                (turn) =>
                  turn.runAttemptId === run.activeAttemptId &&
                  (!active || turn.status === "running"),
              );
        const commandId = CommandId.make(
          `server:force-stop:${run.id}:${yield* Clock.currentTimeMillis}`,
        );
        yield* providerTurn === undefined && !active
          ? Effect.void
          : providerTurn === undefined
            ? orchestrator.dispatch({
                type: "run.interrupt",
                commandId,
                threadId: input.threadId,
                runId: run.id,
                reason: FORCE_STOP_REASON,
              })
            : orchestrator.dispatch({
                type: "thread.background-work.settle",
                commandId,
                threadId: input.threadId,
                providerThreadId: providerTurn.providerThreadId,
                providerTurnId: providerTurn.id,
                reason: FORCE_STOP_REASON,
              });
        // Queue promotion also runs in the event reactor and can lag behind session teardown.
        if (active) yield* orchestrator.resumeQueuedRun(input.threadId);
      }
      const ownProviderThreadIds = records.providerThreads.flatMap((providerThread) =>
        providerThread.appThreadId === input.threadId ? [providerThread.id] : [],
      );
      // Settling the target can promote a queued follow-up onto the same session; that run is
      // not Force stop's to end. Only a newer run bound to a provider thread on this session
      // counts. An unreadable thread counts as one, so its sessions are kept.
      const throughRunOrdinal = target?.ordinal ?? 0;
      const laterRunActive = (providerSessionId: ProviderSessionId) =>
        orchestrator.getThreadRecords(input.threadId, ["runs", "providerThreads"]).pipe(
          Effect.map(({ runs, providerThreads }) => {
            const onSession = new Set(
              providerThreads.flatMap((providerThread) =>
                providerThread.providerSessionId === providerSessionId ? [providerThread.id] : [],
              ),
            );
            return runs.some(
              (run) =>
                run.ordinal > throughRunOrdinal &&
                isActiveRun(run) &&
                run.providerThreadId !== null &&
                onSession.has(run.providerThreadId),
            );
          }),
          Effect.orElseSucceed(() => true),
        );
      const detach = (providerSessionId: ProviderSessionId) =>
        sessions
          .detach({ providerSessionId, threadId: input.threadId, detail: FORCE_STOP_REASON })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.force-stop-detach-failed", {
                threadId: input.threadId,
                cause,
              }),
            ),
            Effect.forkIn(layerScope),
          );
      let shared = false;
      const sharedWith = new Set<ThreadId>();
      const releases: Array<{
        readonly providerSessionId: ProviderSessionId;
        readonly fiber: Fiber.Fiber<boolean, ProviderSessionManager.ProviderSessionManagerV2Error>;
      }> = [];
      for (const providerSessionId of sessionIds) {
        if (!(yield* sessions.isLive(providerSessionId))) continue;
        // Decided just before teardown, so the reply matches what happens to the process.
        const others = yield* sessions.otherWorkingThreads({
          providerSessionId,
          threadId: input.threadId,
        });
        for (const threadId of others) sharedWith.add(threadId);
        if (others.length > 0) {
          shared = true;
          yield* detach(providerSessionId);
          continue;
        }
        // The session manager re-checks atomically with turn starts and keeps a session a
        // sibling began using in the meantime.
        const fiber = yield* sessions
          .releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds,
            throughRunOrdinal,
            // A promoted follow-up may not have marked its turn busy yet.
            keepIf: laterRunActive(providerSessionId),
            reason: "manual_shutdown",
            detail: FORCE_STOP_REASON,
          })
          .pipe(Effect.forkIn(layerScope));
        releases.push({ providerSessionId, fiber });
      }
      // Teardown waits on the provider's own exit paths; past this bound it keeps going on its own.
      let releasing = false;
      for (const release of releases) {
        const released = yield* Fiber.join(release.fiber).pipe(
          Effect.timeoutOption(FORCE_STOP_RELEASE_WAIT),
        );
        if (Option.isNone(released)) {
          releasing = true;
        } else if (!released.value && !(yield* laterRunActive(release.providerSessionId))) {
          shared = true;
          yield* detach(release.providerSessionId);
        }
      }
      return {
        outcome: killed ? "killed" : shared ? "shared" : releasing ? "releasing" : "released",
        sharedWithThreadIds: [...sharedWith],
      } as const;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isForceStopThreadError(cause)
            ? cause
            : new OrchestrationV2ForceStopThreadError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const awaitBackgroundTasks: ThreadManagementServiceShape["awaitBackgroundTasks"] = Effect.fn(
    "ThreadManagementService.awaitBackgroundTasks",
  )(function* (input) {
    const unavailable = (cause?: unknown) =>
      new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unavailable",
        ...(cause === undefined ? {} : { cause }),
      });
    const { thread } = yield* orchestrator
      .getThreadRecords(input.threadId, [])
      .pipe(Effect.mapError(unavailable));
    if (thread.activeProviderThreadId === null || thread.deletedAt !== null)
      return yield* unavailable();
    const records = yield* orchestrator
      .getThreadRecords(input.threadId, ["providerThreads"], {
        providerThreadIds: [thread.activeProviderThreadId],
      })
      .pipe(Effect.mapError(unavailable));
    const providerThread = records.providerThreads.find(
      (candidate) =>
        candidate.id === records.thread.activeProviderThreadId &&
        candidate.appThreadId === input.threadId,
    );
    if (records.thread.deletedAt !== null || providerThread?.providerSessionId == null) {
      return yield* unavailable();
    }
    const runtime = yield* sessions
      .get(providerThread.providerSessionId)
      .pipe(Effect.mapError(unavailable));
    if (Option.isNone(runtime)) {
      return yield* unavailable();
    }
    if (runtime.value.awaitBackgroundTasks === undefined) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unsupported",
      });
    }
    const needsUserAction = input.awaited && input.needsUserAction === true;
    if (needsUserAction && runtime.value.holdsTurnForBackgroundWait === true) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "user_action_unsupported",
      });
    }
    const { matched, unmatchedKind } = yield* runtime.value
      .awaitBackgroundTasks({
        providerThread,
        taskIds: input.taskIds,
        awaited: input.awaited,
        needsUserAction,
      })
      .pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (cause) =>
            new ThreadManagementBackgroundWaitError({
              threadId: input.threadId,
              reason: "failed",
              cause,
            }),
        ),
      );
    if (input.awaited && matched.length === 0) {
      return yield* new ThreadManagementBackgroundWaitError({
        threadId: input.threadId,
        reason: "unmatched",
        ...(unmatchedKind === undefined ? {} : { unmatchedKind }),
      });
    }
    const matchedIds = new Set(matched);
    return { matched, unmatched: input.taskIds.filter((taskId) => !matchedIds.has(taskId)) };
  });

  // Mirrors what Orchestrator's thread.stop would change; a clause missing here leaves that work running.
  const childNeedsStop = (
    child: ProjectionRecords<"runs" | "providerThreads" | "turnItems" | "subagents">,
  ): boolean => {
    if (child.thread.deletedAt !== null) return false;
    const latestRun = child.runs.findLast((run) => run.status !== "queued");
    const hasStoppableRun = child.runs.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "queued" ||
        run.delegatedCompletion?.delivery != null,
    );
    const hasPendingRecovery =
      latestRun !== undefined &&
      (latestRun.status === "cancelled" ||
        (latestRun.status === "failed" &&
          (latestRun.restartContinuationOfRunId !== undefined ||
            child.thread.limitRecovery?.runId !== latestRun.id ||
            child.thread.limitRecovery.autoResume !== false)));
    const hasPendingSubagent = child.subagents.some((task) => {
      const lifecycle = decodeDelegatedTaskRow(task);
      if (task.origin === "provider_native")
        return task.runId !== null && lifecycleHasActiveWork(lifecycle);
      return (
        task.origin === "app_owned" &&
        (lifecycleHasActiveWork(lifecycle) ||
          (task.runId !== null &&
            (lifecycle.delivery._tag === "Unset" || lifecycle.delivery._tag === "Owed")))
      );
    });
    return (
      hasStoppableRun ||
      hasPendingRecovery ||
      child.thread.limitRecovery?.autoResume === true ||
      (child.thread.pullRequests ?? []).some((link) => link.watch !== undefined) ||
      derivePendingBackgroundWork({
        latestRun,
        providerThreads: child.providerThreads,
        turnItems: child.turnItems,
        activeProviderThreadId: child.thread.activeProviderThreadId,
        runs: child.runs,
      }).length > 0 ||
      child.turnItems.some(
        (item) => item.type === "link_request" && item.linkStatus === "pending",
      ) ||
      hasPendingSubagent
    );
  };

  const stopDelegatedTasks: ThreadManagementServiceShape["stopDelegatedTasks"] = Effect.fn(
    "ThreadManagementService.stopDelegatedTasks",
  )(function* (input) {
    const { subagents: allTasks } = yield* orchestrator.getThreadRecords(input.threadId, [
      "subagents",
    ]);
    const ownerRunIds = input.ownerRunIds === undefined ? null : new Set(input.ownerRunIds);
    const otherActiveChildren = new Set(
      allTasks.flatMap((task) =>
        task.childThreadId !== null &&
        (task.runId === null || !ownerRunIds?.has(task.runId)) &&
        lifecycleHasActiveWork(decodeDelegatedTaskRow(task))
          ? [task.childThreadId]
          : [],
      ),
    );
    const subagents = allTasks.filter(
      (task) =>
        (input.waveId === undefined || task.waveId === input.waveId) &&
        (ownerRunIds === null ||
          (task.runId !== null &&
            ownerRunIds.has(task.runId) &&
            (task.childThreadId === null || !otherActiveChildren.has(task.childThreadId)))),
    );
    const failures: Array<
      Orchestrator.OrchestratorV2Error | ThreadManagementProviderInstanceDisabledError
    > = [];
    const waveStop = input.waveId !== undefined || input.waveSubtree === true;
    const limit = yield* DispatchModeLimit;
    // A linked environment's modes are unknown here, so its tasks count as unrestricted.
    const refuseRemoteChildren =
      limit !== undefined &&
      exceededDispatchModeLimit(limit, {
        runtimeMode: "full-access",
        interactionMode: "default",
      }) !== undefined;
    const localChildren = new Map<ThreadId, Array<(typeof subagents)[number]>>();
    for (const task of subagents) {
      if (task.origin !== "app_owned") continue;
      if (task.remoteChild !== undefined) {
        if (refuseRemoteChildren) {
          failures.push(
            new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: waveStop ? "wave.stop" : "thread.stop",
              reason: "invalid",
              cause: "Cannot verify stop authority over a delegated task in a linked environment.",
            }),
          );
          continue;
        }
        const commandId = CommandId.make(`${input.commandId}:stop:${task.id}`);
        yield* (input.remoteDispatch ?? dispatch)(
          task.result === null
            ? {
                type: "delegated_task.remote.complete",
                commandId,
                parentThreadId: input.threadId,
                taskId: task.id,
                status: "interrupted",
                result:
                  input.reason === undefined
                    ? "Stopped with its parent."
                    : `Stopped with its parent: ${input.reason}`,
              }
            : {
                type: "delegated_task.remote.stop",
                commandId,
                parentThreadId: input.threadId,
                taskId: task.id,
              },
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Unable to stop a delegated task", {
              parentThreadId: input.threadId,
              taskId: task.id,
              error,
            }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
          ),
        );
        continue;
      }
      if (task.childThreadId === null) continue;
      const tasks = localChildren.get(task.childThreadId);
      if (tasks === undefined) localChildren.set(task.childThreadId, [task]);
      else tasks.push(task);
    }
    for (const [threadId, tasks] of localChildren) {
      yield* Effect.gen(function* () {
        let shouldStop = tasks.some((task) => lifecycleHasActiveWork(decodeDelegatedTaskRow(task)));
        let hasAppOwnedChildren = true;
        if (!shouldStop && !waveStop) {
          const child = yield* orchestrator.getThreadRecords(
            threadId,
            ["runs", "providerThreads", "turnItems", "subagents"],
            {
              turnItemTypes: ["command_execution", "dynamic_tool", "subagent", "link_request"],
              turnItemStatuses: ["pending", "running", "waiting"],
            },
          );
          shouldStop = childNeedsStop(child);
          hasAppOwnedChildren = child.subagents.some(
            (childTask) => childTask.origin === "app_owned",
          );
        }
        if (shouldStop) {
          const taskIds = tasks.map((task) => task.id);
          yield* dispatch({
            type: "thread.stop",
            commandId: delegatedChildStopCommandId(input.commandId, threadId),
            threadId,
            stopDelegatedTasks: false,
            ...(waveStop ? { cancelQueuedTaskIds: taskIds, onlyIfOwnedByTaskIds: taskIds } : {}),
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          });
        }
        // The child can pause or settle while its Stop waits on the locks.
        const { subagents: currentTasks } = yield* orchestrator.getThreadRecords(
          input.threadId,
          ["subagents"],
          { subagentIds: tasks.map((task) => task.id) },
        );
        const stoppedTaskIds = new Set(tasks.map((task) => task.id));
        for (const task of currentTasks) {
          if (
            !stoppedTaskIds.has(task.id) ||
            task.runId === null ||
            !isDelegatedTaskLifecyclePaused(decodeDelegatedTaskRow(task))
          )
            continue;
          yield* (input.remoteDispatch ?? dispatch)({
            type: "subagent.stop",
            commandId: CommandId.make(`${input.commandId}:stop:${task.id}`),
            threadId: input.threadId,
            runId: task.runId,
            subagentId: task.id,
          });
        }
        if (waveStop) {
          // A settled seat can host later direct user work, which outlives the wave.
          const child = yield* orchestrator.getThreadRecords(
            threadId,
            ["runs", "messages", "subagents"],
            { messageRoles: ["user"] },
          );
          const childOwnerRunIds = delegatedTasksOwnedRunIds(
            currentTasks.filter((task) => stoppedTaskIds.has(task.id)),
            child,
          );
          if (
            child.subagents.some(
              (childTask) =>
                childTask.origin === "app_owned" &&
                childTask.runId !== null &&
                childOwnerRunIds.has(childTask.runId),
            )
          ) {
            yield* stopDelegatedTasks({
              threadId,
              commandId: input.commandId,
              reason: input.reason,
              waveSubtree: true,
              ownerRunIds: [...childOwnerRunIds],
            });
          }
        } else if (hasAppOwnedChildren) {
          yield* stopDelegatedTasks({
            threadId,
            commandId: input.commandId,
            reason: input.reason,
          });
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Unable to stop a delegated task", {
            parentThreadId: input.threadId,
            threadId,
            error,
          }).pipe(Effect.andThen(Effect.sync(() => failures.push(error)))),
        ),
      );
    }
    if (failures[0] !== undefined) return yield* failures[0];
  });

  return ThreadManagementService.of({
    ...Struct.pick(orchestrator, orchestratorReads),
    dispatch,
    getTurnItem: Effect.fn("ThreadManagementService.getTurnItem")(function* (input) {
      const item = yield* orchestrator.getTurnItem(input);
      if (item === null) return { item };
      const detail = projectTurnItemForDetail(item);
      if (item.type !== "subagent" || item.origin !== "app_owned") return { item: detail };
      const { subagents } = yield* orchestrator.getThreadRecords(input.threadId, ["subagents"], {
        subagentIds: [item.subagentId],
      });
      const structuredResult = subagents.find(({ id }) => id === item.subagentId)?.structuredResult;
      return structuredResult === undefined ? { item: detail } : { item: detail, structuredResult };
    }),
    getProjectThreadRecords,
    getRuntimeResponseContext: Effect.fn("ThreadManagementService.getRuntimeResponseContext")(
      function* (input) {
        yield* getProjectThreadRecords(input, []);
        return yield* orchestrator.getRuntimeResponseContext(input.threadId, input.requestId).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadManagementProjectionLoadError({
                threadId: input.threadId,
                projectId: input.projectId,
                cause,
              }),
          ),
        );
      },
    ),
    getShellSnapshot: orchestrator.getShellSnapshot,
    readShellSnapshot: orchestrator.readShellSnapshot,
    listProjectThreads,
    getInactiveThreadStatuses: Effect.fn("ThreadManagementService.getInactiveThreadStatuses")(
      function* (threadIds) {
        // The active index has ruled out activity and background work. Use the shell's run
        // selection to skip hidden compactions, rolled-back turns and held queues.
        const listError = (cause: unknown) =>
          new ThreadManagementProjectThreadsListError({ cause });
        const rows = yield* sql<{
          id: string;
          status: string | null;
          presented_id: string | null;
          failed_id: string | null;
        }>`
          SELECT requested.value AS id, presented.status, presented.run_id AS presented_id,
            (
              SELECT CASE WHEN candidate.status = 'failed' THEN candidate.run_id END
              FROM orchestration_v2_projection_runs candidate
                INDEXED BY orchestration_v2_projection_runs_last_executed_idx
              WHERE candidate.thread_id = requested.value
                AND candidate.status <> 'queued'
                AND candidate.status <> 'rolled_back'
                AND NOT (candidate.status = 'cancelled' AND json_extract(candidate.payload_json, '$.startedAt') IS NULL)
                AND NOT (
                  candidate.status = 'cancelled'
                  AND ${readSupport.displayJsonField("candidate.payload_json", "$.startedAt")} IS NULL
                )
              ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
                candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            ) AS failed_id
          FROM json_each(${encodeIdList(threadIds)}) AS requested
          LEFT JOIN orchestration_v2_projection_runs presented
            ON presented.run_id = ${presentedShellRunId(sql.literal("requested.value"))}
        `.pipe(NodeSqliteClient.readOnly, Effect.mapError(listError));
        const statuses = new Map<ThreadId, OrchestrationV2ShellThreadStatus>();
        const ambiguous: ThreadId[] = [];
        for (const row of rows) {
          const id = ThreadId.make(row.id);
          // ProjectionShell can override the presented run with a usage-limited failure.
          if (row.failed_id !== null && row.failed_id !== row.presented_id) ambiguous.push(id);
          else statuses.set(id, shellStatusFromStoredRunStatus(row.status));
        }
        if (ambiguous.length > 0) {
          const snapshot = yield* orchestrator
            .getShellSnapshot({ threadIds: ambiguous })
            .pipe(Effect.mapError(listError));
          for (const shell of snapshot.threads) statuses.set(shell.id, shell.status);
        }
        return statuses;
      },
    ),
    sendToThread,
    submitRunOutput,
    assertProviderInstanceEnabled,
    isProviderInstanceEnabledForProject,
    hasReceipt,
    hasAcceptedReceipt,
    replayDelegatedTaskRequest: orchestrator.replayDelegatedTaskRequest,
    preflightQuestionAttachments: orchestrator.preflightQuestionAttachments,
    waitForThread,
    settleAfterRun,
    settleThread,
    interruptThread,
    stopDelegatedTasks,
    switchQuotaAndContinue: orchestrator.switchQuotaAndContinue,
    forceStopThread,
    awaitBackgroundTasks,
    recoverDelegatedTask: orchestrator.recoverDelegatedTask,
    cancelDelegatedTask: orchestrator.cancelDelegatedTask,
    disposeDelegatedNotice: orchestrator.disposeDelegatedNotice,
  });
});

export const layerWithWorktreeRestore: Layer.Layer<
  ThreadManagementService,
  never,
  | ThreadWorktreeRestore
  | SqlClient.SqlClient
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
> = Layer.effect(ThreadManagementService, make).pipe(Layer.provide(ThreadCommandExecutor.layer));

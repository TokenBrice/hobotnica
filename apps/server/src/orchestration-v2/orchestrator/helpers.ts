import * as Effect from "effect/Effect";
import {
  decodeDelegatedTaskRow,
  encodeDelegatedTaskLifecycle,
  transitionDelegatedTask,
} from "./delegatedTaskReducer.ts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  runRanAfter,
  usageLimitBlockedRun,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  legacyThreadPullRequestKey,
} from "../../sourceControl/threadPullRequests.ts";
import {
  CommandId,
  isCompactionCommandMessage,
  isDeliveredProviderTurn,
  MessageId,
  type NodeId,
  type ModelSelection,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
  type PullRequestWatchUntil,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextSourcePoint,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  latestProviderTurnForAttempt,
  orchestrationV2RunWorkStartedAt,
  ProviderInstanceId,
  RunId,
  ThreadLinkedPullRequest,
  ThreadId,
  TrimmedNonEmptyString,
} from "@hobotnica/contracts";
import { contextBoundaryOrdinal, isScheduledFreshRun } from "../contextBoundary.ts";
import { runContinuationParentId } from "../CommandPolicy.ts";
import { combinePullRequestWatchWakes, type PullRequestWatchWake } from "../pullRequestWatch.ts";
import { delegatedWakeDetail } from "../runOutput.ts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { isBufferedProviderNotification } from "../NotificationMailbox.ts";
import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { type DispatchModes } from "../DispatchModeLimit.ts";
import { type ProjectionRecords } from "../ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "../QueuedRunOrder.ts";
import { monitorUpdateRunIds } from "@hobotnica/provider-core/server/subagentProjection";
import { type IdleCompactionWindow } from "../IdleCompaction.ts";

export const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);

export interface OrchestratorV2DispatchResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  /** The command id was already accepted; analytics skip it. */
  readonly replayed?: true;
  readonly wave?: {
    readonly waveId: string;
    readonly memberCount: number;
    readonly warnings?: readonly string[];
  };
}

export type OrchestratorDispatchCommand = OrchestrationV2ServerCommand & {
  /** Auto-settlement's event high-water mark, read before selecting candidates. */
  readonly observedSequence?: number;
  readonly idleCompactionSource?: IdleCompactionWindow;
  /** Wave stops discard queued turns bound to the affected tasks. */
  readonly cancelQueuedTaskIds?: ReadonlyArray<NodeId>;
};

export type RuntimeResponseCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "runtime-request.respond" }
>;

type QuotaSwitchCommand = Extract<OrchestrationV2InternalCommand, { type: "thread.quota.switch" }>;
export type ObservedQuotaFailure = Pick<
  QuotaSwitchCommand,
  "expectedRunId" | "observedSourceSelection" | "recoveryGeneration" | "selectionRevision"
>;

/** Run ordinals can skip values: a queued run moves past newer runs when it starts. */
export function nextRunOrdinal(projection: Pick<OrchestrationV2ThreadProjection, "runs">): number {
  return projection.runs.reduce((max, run) => Math.max(max, run.ordinal), 0) + 1;
}

/**
 * Stamp at wake start; queued prompts lack start times and delegated results jump the queue.
 * Auto-drained agent messages continue active work; explicit queue starts reset it.
 */
export function wakeWorkStartedAt(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
  trigger: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "senderThreadId"
  > & {
    readonly notification?: unknown;
    readonly delegatedCompletion?: unknown;
    readonly restartContinuationOfRunId?: RunId | undefined;
  },
  delivery: "immediate" | "automatic-queue" | "explicit-queue" = "immediate",
): Pick<OrchestrationV2Run, "workStartedAt"> {
  if (
    trigger.notification === undefined &&
    trigger.delegatedCompletion === undefined &&
    trigger.restartContinuationOfRunId === undefined &&
    !(
      trigger.createdBy === "agent" &&
      trigger.creationSource === "mcp" &&
      trigger.senderThreadId !== undefined &&
      (delivery === "automatic-queue" ||
        (delivery === "immediate" &&
          projection.subagents.some(
            (subagent) =>
              subagent.origin === "app_owned" && subagent.childThreadId === trigger.senderThreadId,
          )))
    )
  ) {
    return {};
  }
  const previous = projection.runs
    .flatMap((run) => (run.startedAt === null ? [] : [{ run, startedAt: run.startedAt }]))
    .toSorted(
      (left, right) =>
        DateTime.Order(right.startedAt, left.startedAt) || right.run.ordinal - left.run.ordinal,
    )[0]?.run;
  return previous === undefined ? {} : { workStartedAt: orchestrationV2RunWorkStartedAt(previous) };
}

export const threadPullRequestLinksEqual = Schema.toEquivalence(
  Schema.NullOr(ThreadLinkedPullRequest),
);

/** Unfinished runs (including queued) or open requests block moving a thread to another project. */
export function threadHasUnfinishedWork(records: {
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}): boolean {
  return (
    records.runs.some(
      (run) =>
        run.status !== "completed" &&
        run.status !== "failed" &&
        run.status !== "cancelled" &&
        run.status !== "interrupted" &&
        run.status !== "rolled_back",
    ) || records.runtimeRequests.some((request) => request.status === "pending")
  );
}

export type DelegationReceiptCommand = Pick<
  Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>,
  "type" | "commandId" | "parentThreadId"
>;

export function commandThreadId(
  command: OrchestrationV2ServerCommand | DelegationReceiptCommand,
): ThreadId {
  switch (command.type) {
    case "wave.request":
    case "wave.member.launch":
    case "delegated_task.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
      return command.parentThreadId;
    case "thread.fork":
      return command.targetThreadId;
    // `thread.worktree-cleanup.record` also names a parent; it still serializes on its own thread.
    default:
      return command.threadId;
  }
}

export const INVALID_USER_INPUT_ANSWERS_MESSAGE =
  'Invalid answers: pass an object mapping each question.id to a string or string[] (for example { "<question.id>": "<answer>" }).';

// Validate before resolving the request: adapters may otherwise coerce unusable answers.
export const decodeUserInputAnswers = Schema.decodeUnknownEffect(
  Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.String),
      Schema.Struct({ answers: Schema.Array(Schema.String) }),
    ]),
  ),
);

export const normalizeUserInputAnswers = (answers: unknown) =>
  decodeUserInputAnswers(answers).pipe(
    Effect.map((decoded) =>
      Object.fromEntries(
        Object.entries(decoded).map(([questionId, answer]) => [
          questionId,
          typeof answer === "object" && "answers" in answer ? answer.answers : answer,
        ]),
      ),
    ),
  );

export function pendingThreadTitleGenerationEffect(
  commandId: CommandId,
  threadId: ThreadId,
  kind:
    | { readonly type: "initial"; readonly messageId: MessageId }
    | { readonly type: "regenerate" },
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${commandId}:thread-title.generate`,
    commandId,
    threadId,
    request: { type: "thread-title.generate", kind },
  };
}

// Clients seed a new thread with its first message, and empty threads start as "New thread" or
// an agent's placeholder. Any other title on a thread without messages was chosen on purpose.
// A fork or side chat starts with a title its first message replaces, so only a rename keeps it.
export function hasTitleSetBeforeFirstMessage(
  thread: OrchestrationV2AppThread,
  titleSeed: string | undefined,
): boolean {
  if (thread.titleRenamed === true) return true;
  const title = thread.title.trim();
  return (
    thread.forkedFrom === null &&
    thread.lineage.sideChat !== true &&
    title.length > 0 &&
    title !== "New thread" &&
    !isPlaceholderThreadTitle(title) &&
    title !== titleSeed?.trim()
  );
}

export const delegatedChildStopCommandId = (parentCommandId: CommandId, childThreadId: ThreadId) =>
  CommandId.make(`${parentCommandId}:stop:${childThreadId}`);

export function delegatedTasksStopEffect(command: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly reason?: string | undefined;
  readonly waveId?: string;
  readonly modeLimit?: DispatchModes;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:delegated-tasks.stop`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "delegated-tasks.stop",
      ...(command.waveId === undefined ? {} : { waveId: command.waveId }),
      ...(command.modeLimit === undefined ? {} : { modeLimit: command.modeLimit }),
      ...(command.reason === undefined ? {} : { reason: command.reason }),
    },
  };
}

export const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";
export const RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE =
  "Hobotnica could not confirm that your answer reached the agent. If the run stays stuck, stop it and try again.";

export function withoutPreparationResult(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
) {
  const { output: _output, exitCode: _exitCode, outputIndicatesFailure: _failure, ...rest } = item;
  return rest;
}

// An agent may create a thread with neither a title nor a prompt; its name is then a placeholder
// that the first message should replace, unlike a title the caller chose.
export const isPlaceholderThreadTitle = (title: string): boolean => / thread \d+$/u.test(title);

type RunOwnershipFields = Pick<
  OrchestrationV2Run,
  | "id"
  | "ordinal"
  | "delegatedTaskId"
  | "restartContinuationOfRunId"
  | "usageLimitContinuationOfRunId"
  | "manualContinuationOfRunId"
  | "turnLimitContinuationOfRunId"
>;

function rootContinuationRun(
  source: RunOwnershipFields,
  runs: ReadonlyArray<RunOwnershipFields>,
  messages?: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion">
  >,
): RunOwnershipFields {
  let rootRun = source;
  const seen = new Set<RunId>([rootRun.id]);
  while (true) {
    const priorId =
      runContinuationParentId(rootRun) ??
      (rootRun.delegatedTaskId === undefined
        ? messages?.find(
            (message) => message.runId === rootRun.id && message.delegatedCompletion !== undefined,
          )?.delegatedCompletion?.parentRunId
        : undefined);
    if (priorId === undefined || seen.has(priorId)) break;
    const prior = runs.find((candidate) => candidate.id === priorId);
    if (prior === undefined) break;
    seen.add(prior.id);
    rootRun = prior;
  }
  return rootRun;
}

export function resolveOwningDelegatedTask(
  source: RunOwnershipFields | undefined,
  context: {
    readonly thread: Pick<OrchestrationV2AppThread, "forkedFrom">;
    readonly runs: ReadonlyArray<RunOwnershipFields>;
    readonly messages?: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion">
    >;
  },
): NodeId | undefined {
  const originalTaskId =
    context.thread.forkedFrom?.type === "node" ? context.thread.forkedFrom.nodeId : undefined;
  if (source === undefined) return originalTaskId;
  if (source.delegatedTaskId !== undefined) return source.delegatedTaskId;
  const rootRun = rootContinuationRun(source, context.runs, context.messages);
  return rootRun.delegatedTaskId ?? (rootRun.ordinal === 1 ? originalTaskId : undefined);
}

export function delegatedTaskOwnsRun(
  task: Pick<OrchestrationV2Subagent, "id" | "cancelledRunId" | "pause">,
  source: RunOwnershipFields,
  runs: ReadonlyArray<RunOwnershipFields> = [],
): boolean {
  const rootRun = rootContinuationRun(source, runs);
  return (
    source.delegatedTaskId === task.id ||
    rootRun.delegatedTaskId === task.id ||
    source.id === task.cancelledRunId ||
    source.id === task.pause?.sourceRunId ||
    source.id === task.pause?.occurrenceRunId ||
    (rootRun.delegatedTaskId === undefined && rootRun.ordinal === 1)
  );
}

/**
 * The runs of a child thread that belong to `tasks`: their own runs and continuations, and the
 * automatic wakes those runs caused. A later direct message to the thread starts work of its own.
 */
export function delegatedTasksOwnedRunIds(
  tasks: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "id" | "cancelledRunId" | "pause" | "completedAt">
  >,
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "subagents"> & {
    readonly thread: Pick<OrchestrationV2AppThread, "forkedFrom">;
  },
): ReadonlySet<RunId> {
  const { forkedFrom } = child.thread;
  const originalTaskId = forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined;
  const messages = new Map(child.messages.map((message) => [message.id, message]));
  const taskRunIds = new Map(child.subagents.map((task) => [task.id, task.runId]));
  const owned = new Set<RunId>();
  let previousOwned = false;
  for (const run of child.runs.toSorted((a, b) => a.ordinal - b.ordinal)) {
    const message = messages.get(run.userMessageId);
    const { delegatedCompletion, notification } = message ?? {};
    const ownsRun: boolean =
      tasks.some((task) =>
        task.id === originalTaskId
          ? delegatedTaskOwnsRun(task, run, child.runs) ||
            // Until it settles, the original task waits on everything its thread runs.
            (run.delegatedTaskId === undefined &&
              (task.completedAt === null || DateTime.isLessThan(run.requestedAt, task.completedAt)))
          : run.delegatedTaskId === task.id,
      ) ||
      (run.delegatedTaskId === undefined &&
        (delegatedCompletion !== undefined
          ? owned.has(delegatedCompletion.parentRunId)
          : notification?.source.kind === "delegated_task"
            ? notification.source.taskIds.some((taskId) => {
                const ownerRunId = taskRunIds.get(taskId);
                return ownerRunId != null && owned.has(ownerRunId);
              })
            : // Other wakes name no owner; they report on the work of the run before them.
              notification !== undefined && previousOwned));
    if (ownsRun) owned.add(run.id);
    previousOwned = ownsRun;
  }
  return owned;
}

/** Stop ended this task, so its result is not delivered to the parent agent. */
export function cancelledAppOwnedTask(
  task: OrchestrationV2Subagent,
  now: DateTime.Utc,
): OrchestrationV2Subagent | undefined {
  const decision = transitionDelegatedTask(decodeDelegatedTaskRow(task), {
    _tag: "ExplicitCancel",
  });
  return decision._tag === "Next"
    ? encodeDelegatedTaskLifecycle(decision.next, { ...task, completedAt: now, updatedAt: now })
    : undefined;
}

// A workspace change detaches the session, which can settle the calling run at once. Queuing its
// follow-up in a later command would let a delegated task report its result before that exists.
export function metadataUpdateContinuation(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  return command.continuation === undefined
    ? undefined
    : {
        type: "message.dispatch",
        commandId: command.commandId,
        threadId: command.threadId,
        messageId: command.continuation.messageId,
        text: "Handoff succeeded. You're in the new worktree. If work remains, continue here. Otherwise, confirm the move and stop.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: command.threadId,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: "Resumed thread",
        },
      };
}

/** A server wake about a delegated task continues work a task may already own; it starts none. */
export const isDelegatedTaskWake = (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean =>
  command.delegatedCompletion !== undefined ||
  command.notification?.source.kind === "delegated_task";

// Provider wakes can start follow-up work; monitor updates only report progress.
// Dispatch takes the parent's lock for follow-ups because intake writes the parent.
export function mayStartSubagentFollowup(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  if (command.scheduledTaskId !== undefined || command.restartContinuationOfRunId !== undefined)
    return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  // Pause wakes are sent under this thread's lock alone, so they must not write its parent.
  if (isDelegatedTaskWake(command)) return false;
  if (command.notification !== undefined)
    return (
      command.notification.source.kind !== "monitor" || command.notification.outcome !== "updated"
    );
  return (
    command.createdBy === "user" ||
    command.creationSource === "mcp" ||
    command.usageLimitContinuationOfRunId !== undefined
  );
}

/** Waiting runs only drain post-terminal output; their agent turn is over and still needs a wake. */
export function isLiveRun(run: OrchestrationV2Run): boolean {
  return run.status === "preparing" || run.status === "starting" || run.status === "running";
}

export const encodePausedTaskWake = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export function hasLiveRun(projection: Pick<OrchestrationV2ThreadProjection, "runs">): boolean {
  return projection.runs.some(isLiveRun);
}

export function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

export function syncedPullRequestWatch(
  existing: ThreadPullRequestWatch | undefined,
  command: {
    readonly watch: ThreadPullRequestWatch | null;
    readonly checksPendingBefore?: boolean | undefined;
  },
): ThreadPullRequestWatch | undefined {
  if (command.watch === null) return undefined;
  // Only the agent sets `until`, so a read in flight keeps what the watch has now.
  const watch = withUntil(command.watch, existing?.until ?? "checks");
  // A push cleared the answer while this read was in flight, so its answer is the old head's.
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

export function withUntil(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil | undefined,
): ThreadPullRequestWatch {
  if (until === undefined || until === (watch.until ?? "checks")) return watch;
  if (until === "merged") return { ...watch, until };
  const { until: _checks, ...rest } = watch;
  return rest;
}

export const withoutChecksAnswer = ({
  checksPending: _answer,
  ...watch
}: ThreadPullRequestWatch): ThreadPullRequestWatch => watch;

export function legacyPullRequestLink(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest,
  now: DateTime.Utc,
): ThreadPullRequestLink {
  const key = legacyThreadPullRequestKey(linked);
  const existing = threadPullRequestsOf(thread).find((link) =>
    threadPullRequestKeysEqual(link, key),
  );
  return withPullRequestWatch(
    {
      ...key,
      url: linked.url,
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
      ...(existing?.repositoryWebUrl !== undefined && {
        repositoryWebUrl: existing.repositoryWebUrl,
      }),
      ...(existing?.endedWatch && { endedWatch: existing.endedWatch }),
    },
    existing?.watch,
  );
}

export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  title = "Delegated tasks settled.",
): string {
  return delegatedWakeDetail(
    title,
    taskIds.map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      return {
        taskId,
        childThreadId: task?.childThreadId ?? null,
        status: task?.status ?? "settled",
        ...(task?.cancellationReason === undefined
          ? {}
          : { cancellationReason: task.cancellationReason }),
        ...(task?.title == null ? {} : { label: task.title }),
        summary: task?.result ?? null,
        ...(task?.remoteChild === undefined ? {} : { remoteChild: task.remoteChild }),
        ...(task?.workspace === undefined ? {} : { workspace: task.workspace }),
        ...(task?.structuredResult === undefined
          ? {}
          : { structuredResult: task.structuredResult }),
      };
    }),
  ).text;
}

export function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): "completed" | "failed" | "cancelled" | "interrupted" | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

/**
 * Failed worktree setup keeps the queue held so queued messages cannot start in the project checkout.
 * A run that started had its worktree, so ending it later is not a failed setup.
 */
export function worktreeSetupPending(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): boolean {
  return (
    projection.thread.worktreePath === null &&
    projection.runs.some(
      (run) =>
        (run.status === "failed" || run.status === "interrupted") &&
        run.startedAt === null &&
        run.workspacePreparation?.type === "worktree",
    )
  );
}

export function nextQueuedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): OrchestrationV2Run | undefined {
  return queuedRunsInDeliveryOrder(projection).find(
    (run) => run.queueHeld !== true || run.drainHeld === true,
  );
}

// Delegated completions, monitor notifications and queued messages that name no model never choose a
// model, so a queued one runs on the thread's current pick rather than the one frozen at queue time.
export function followsCurrentConversation(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "creationSource"
        | "notification"
        | "delegatedCompletion"
        | "followsThreadSelection"
      >
    | undefined,
): boolean {
  return (
    message?.delegatedCompletion !== undefined ||
    message?.followsThreadSelection === true ||
    (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
  );
}

export function queuedRunModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): ModelSelection {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return followsCurrentConversation(message)
    ? projection.thread.modelSelection
    : run.modelSelection;
}

/** The selection the thread will be on once every queued run has started. */
export function queueTailModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): ModelSelection {
  return (
    queuedRunsInDeliveryOrder(projection).findLast(
      (run) =>
        !followsCurrentConversation(
          projection.messages.find((message) => message.id === run.userMessageId),
        ),
    )?.modelSelection ?? projection.thread.modelSelection
  );
}

/**
 * The provider's latest run stopped on its usage limit and nothing ran after it.
 * With `now` (automatic starts), a run on another provider since does not lift
 * a reported reset still in the future; an unknown reset is lifted, as transient 429s are.
 */
export function usageLimitHoldsQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerSessions">,
  providerInstanceId: ModelSelection["instanceId"],
  now?: DateTime.Utc,
): boolean {
  let latestSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  for (const session of projection.providerSessions) {
    if (
      session.providerInstanceId === providerInstanceId &&
      (latestSession === undefined ||
        DateTime.isGreaterThan(session.updatedAt, latestSession.updatedAt))
    ) {
      latestSession = session;
    }
  }
  const limited = usageLimitBlockedRun(
    projection.runs.filter((run) => run.providerInstanceId === providerInstanceId),
    projection.turnItems,
    latestSession?.lastError ?? null,
  );
  if (limited === null) return false;
  if (latestExecutedRun(projection.runs)?.id === limited.id) return true;
  if (now === undefined) return false;
  const resetAt = latestRootProviderFailure(limited, projection.turnItems)?.resetAt;
  return resetAt != null && Date.parse(resetAt) > DateTime.toEpochMillis(now);
}

export function pullRequestSnapshotEndsWatch(
  snapshot: ThreadPullRequestLink["snapshot"],
  watchStartedAt: ThreadPullRequestWatch["startedAt"],
): boolean {
  return (
    snapshot?.state === "merged" ||
    // A restarted watch can see a closed snapshot from before the PR reopened.
    (snapshot?.state === "closed" &&
      DateTime.isGreaterThanOrEqualTo(
        DateTime.makeUnsafe(snapshot.syncedAt),
        DateTime.makeUnsafe(watchStartedAt),
      ))
  );
}

type MonitorPullRequestStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["pullRequest"]
>;

export function monitorPullRequestStamps(
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<MonitorPullRequestStamp> {
  if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
  return [source.pullRequest, ...(source.otherPullRequests ?? [])];
}

function isStalePullRequestWatchStamp(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  stamp: MonitorPullRequestStamp,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  const link = threadPullRequestsOf(projection.thread).find(
    (candidate) =>
      candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, stamp),
  );
  if (link === undefined) return true;
  if (stamp.watchEnded === true) {
    // The final notice outlives its watch, but a replacement watch supersedes it.
    const latestWatch = link.watch ?? link.endedWatch;
    return latestWatch?.startedAt !== stamp.watchStartedAt;
  }
  if (link.watch === undefined) {
    // A watch the server ended with a final notice still owes the wakes it queued before it.
    const matchesEnding = (ending: MonitorPullRequestStamp) =>
      ending.watchEnded === true &&
      ending.watchStartedAt === stamp.watchStartedAt &&
      threadPullRequestKeysEqual(ending, stamp);
    const endedWithNotice =
      (incomingStamps?.some(matchesEnding) ?? false) ||
      projection.messages.some((message) =>
        monitorPullRequestStamps(message.notification?.source).some(matchesEnding),
      );
    return (
      !endedWithNotice ||
      link.endedWatch?.startedAt !== stamp.watchStartedAt ||
      pullRequestSnapshotEndsWatch(link.snapshot, stamp.watchStartedAt)
    );
  }
  return (
    link.watch.startedAt !== stamp.watchStartedAt ||
    (stamp.headSha !== null && link.watch.headSha !== stamp.headSha) ||
    pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt)
  );
}

export const DEFERRED_STEER_COMMAND_PREFIX = "command:deferred-steer:";

const MAX_COALESCED_PR_WATCH_SECTIONS = 20;
const MAX_COALESCED_PR_WATCH_CHARS = 32_000;

export function isPullRequestWatchNotice(
  message: Pick<OrchestrationV2ConversationMessage, "creationSource" | "notification"> | undefined,
): boolean {
  return (
    message?.creationSource === "server" &&
    monitorPullRequestStamps(message.notification?.source).length > 0
  );
}

export function pullRequestWatchStampsOverlap(
  left: ReadonlyArray<MonitorPullRequestStamp>,
  right: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const keys = new Set(left.map(threadPullRequestKeyOf));
  return right.some((stamp) => keys.has(threadPullRequestKeyOf(stamp)));
}

export function currentMonitorPullRequestStamps(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  message: Pick<OrchestrationV2ConversationMessage, "notification"> | undefined,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): ReadonlyArray<MonitorPullRequestStamp> {
  return monitorPullRequestStamps(message?.notification?.source).filter(
    (stamp) => !isStalePullRequestWatchStamp(projection, stamp, incomingStamps),
  );
}

function stampsStillWatching(stamps: ReadonlyArray<MonitorPullRequestStamp>): boolean {
  const latestByPr = new Map<string, MonitorPullRequestStamp>();
  for (const stamp of stamps) latestByPr.set(threadPullRequestKeyOf(stamp), stamp);
  return [...latestByPr.values()].some((stamp) => stamp.watchEnded !== true);
}

export function isStalePullRequestWatchMessage(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  message: Pick<OrchestrationV2ConversationMessage, "notification"> | undefined,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  return (
    stamps.length > 0 &&
    stamps.every((stamp) => isStalePullRequestWatchStamp(projection, stamp, incomingStamps))
  );
}

export function isStalePullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): boolean {
  return isStalePullRequestWatchMessage(
    projection,
    projection.messages.find((message) => message.id === run.userMessageId),
    incomingStamps,
  );
}

/**
 * Rebuilds a wake covering several sections from the ones still current, or undefined when it
 * needs no change.
 */
export function currentPullRequestWatchWakeMessage(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  message: Pick<OrchestrationV2ConversationMessage, "text" | "notification"> | undefined,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): { readonly text: string; readonly notification: OrchestrationV2Notification } | undefined {
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  if (message === undefined || stamps.length < 2) return undefined;
  const current = stamps.filter(
    (stamp) => !isStalePullRequestWatchStamp(projection, stamp, incomingStamps),
  );
  const [first, ...rest] = current;
  if (first === undefined || rest.length === stamps.length - 1) return undefined;
  const sections = current.flatMap(({ section }) => (section === undefined ? [] : [section]));
  if (sections.length !== current.length) return undefined;
  const wake = combinePullRequestWatchWakes(
    sections.map(({ text, outcome, summary }) => ({
      text,
      notification: { source: { kind: "monitor" }, outcome, summary },
    })) as [PullRequestWatchWake, ...Array<PullRequestWatchWake>],
    {
      singlePullRequest: new Set(current.map(threadPullRequestKeyOf)).size === 1,
      stillWatching: stampsStillWatching(current),
    },
  );
  return {
    text: wake.text,
    notification: {
      ...wake.notification,
      source: {
        kind: "monitor",
        pullRequest: rest.length === 0 ? withoutSection(first) : first,
        ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
      },
    },
  };
}

/**
 * A queued wake covering several pull requests, rebuilt from the ones still current, or
 * undefined when it needs no change.
 */
export function currentPullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
  incomingStamps?: ReadonlyArray<MonitorPullRequestStamp>,
): OrchestrationV2ConversationMessage | undefined {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  const rebuilt = currentPullRequestWatchWakeMessage(projection, message, incomingStamps);
  return message === undefined || rebuilt === undefined ? undefined : { ...message, ...rebuilt };
}

type StampedPullRequestSection = MonitorPullRequestStamp & {
  readonly section: NonNullable<MonitorPullRequestStamp["section"]>;
};

function stampsWithSections(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "notification">,
): ReadonlyArray<StampedPullRequestSection> | undefined {
  const notification = message.notification;
  if (notification === undefined) return undefined;
  const stamps = monitorPullRequestStamps(notification.source);
  if (stamps.length === 0) return undefined;
  if (stamps.length === 1 && stamps[0]!.section === undefined) {
    return [
      {
        ...stamps[0]!,
        section: {
          text: message.text,
          outcome: notification.outcome,
          summary: notification.summary,
        },
      },
    ];
  }
  if (stamps.some((stamp) => stamp.section === undefined)) return undefined;
  return stamps as ReadonlyArray<StampedPullRequestSection>;
}

/** Merges two queued pull request watch wakes while preserving per-section staleness stamps. */
export function coalescePullRequestWatchWakes(
  existing: Pick<OrchestrationV2ConversationMessage, "text" | "notification">,
  incoming: Pick<OrchestrationV2ConversationMessage, "text" | "notification">,
): { readonly text: string; readonly notification: OrchestrationV2Notification } | undefined {
  const left = stampsWithSections(existing);
  const right = stampsWithSections(incoming);
  if (left === undefined || right === undefined) return undefined;
  const combined = [...left, ...right];
  if (combined.length > MAX_COALESCED_PR_WATCH_SECTIONS) return undefined;
  const wake = combinePullRequestWatchWakes(
    combined.map(({ section }) => ({
      text: section.text,
      notification: {
        source: { kind: "monitor" },
        outcome: section.outcome,
        summary: section.summary,
      },
    })) as [PullRequestWatchWake, ...Array<PullRequestWatchWake>],
    {
      singlePullRequest: new Set(combined.map(threadPullRequestKeyOf)).size === 1,
      stillWatching: stampsStillWatching(combined),
    },
  );
  if (wake.text.length > MAX_COALESCED_PR_WATCH_CHARS) return undefined;
  const [first, ...rest] = combined;
  return {
    text: wake.text,
    notification: {
      ...wake.notification,
      source: {
        kind: "monitor",
        pullRequest: first!,
        ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
      },
    },
  };
}

function withoutSection({ section: _, ...stamp }: MonitorPullRequestStamp) {
  return stamp;
}

export function queuedRunCancellationEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> {
  const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [
    {
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    },
  ];
  if (attempt !== undefined && rootNode !== undefined) {
    events.push({
      type: "run-attempt.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  if (rootNode !== undefined) {
    events.push({
      type: "node.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...rootNode, status: "cancelled", completedAt: now },
    });
  }
  return events;
}

function latestStableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | null {
  return (
    projection.runs
      .filter((run) => run.status === "completed")
      .toSorted((left, right) => right.ordinal - left.ordinal)[0] ?? null
  );
}

export function runForSourcePoint(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
  sourcePoint: Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>["sourcePoint"],
): OrchestrationV2Run | null {
  switch (sourcePoint.type) {
    case "latest_stable":
      return latestStableRun(projection);
    case "run":
      return projection.runs.find((run) => run.id === sourcePoint.runId) ?? null;
  }
}

export const DELEGATED_CHILD_RUN_WINDOW = 20;

export type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads"
> & {
  /** Runs a result steer left unread still owes; its tasks read as delivered until it is reopened. */
  readonly unreadResultRunIds?: ReadonlyArray<RunId>;
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

export function ranSince(run: OrchestrationV2Run, floor: OrchestrationV2Run): boolean {
  return run.id === floor.id || runRanAfter(run, floor);
}

/** The walk back to a report is exact when it stops at a run that ran since the floor. */
export function reportRunsRead(
  controls: DelegatedChildControls,
  run: OrchestrationV2Run,
  reportRuns: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const floor = controls.runsFloor;
  if (floor === undefined || run.status !== "completed") return true;
  const oldest = reportRuns.at(-1) ?? run;
  if (!ranSince(oldest, floor)) return false;
  const monitorRuns = monitorUpdateRunIds(controls.messages);
  return controls.runs.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.startedAt !== null &&
      candidate.status !== "rolled_back" &&
      !monitorRuns.has(candidate.id) &&
      runRanAfter(oldest, candidate) &&
      ranSince(candidate, floor),
  );
}

export function providerThreadForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderThread | undefined {
  return run.providerThreadId === null
    ? undefined
    : projection.providerThreads.find((candidate) => candidate.id === run.providerThreadId);
}

export function providerTurnForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderTurn | undefined {
  if (run.activeAttemptId === null) {
    return undefined;
  }
  const latest = latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId);
  if (latest !== undefined) {
    return latest;
  }
  const namedTurnId = projection.attempts.find(
    (candidate) => candidate.id === run.activeAttemptId,
  )?.providerTurnId;
  return namedTurnId === undefined || namedTurnId === null
    ? undefined
    : projection.providerTurns.find((turn) => turn.id === namedTurnId);
}

export function contextSourcePointForRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "providerTurns" | "attempts"
  >,
  run: OrchestrationV2Run,
): OrchestrationV2ContextSourcePoint {
  const providerThread = providerThreadForRun(projection, run);
  const providerTurn = providerTurnForRun(projection, run);
  return {
    threadId: projection.thread.id,
    runId: run.id,
    ...(providerThread?.nativeThreadRef === null || providerThread?.nativeThreadRef === undefined
      ? {}
      : { providerThreadRef: providerThread.nativeThreadRef }),
    ...(providerTurn?.nativeTurnRef === null || providerTurn?.nativeTurnRef === undefined
      ? {}
      : { providerTurnRef: providerTurn.nativeTurnRef }),
  };
}

export function consumedProviderHandoffTransfer(
  fields: Pick<
    OrchestrationV2ContextTransfer,
    | "id"
    | "sourcePoint"
    | "basePoint"
    | "sourceProviderInstanceId"
    | "targetProviderInstanceId"
    | "targetRunId"
    | "createdBy"
  >,
  threadId: OrchestrationV2AppThread["id"],
  contextHandoffId: OrchestrationV2ContextHandoff["id"],
  needsFullContext: boolean,
  now: DateTime.Utc,
): OrchestrationV2ContextTransfer {
  return {
    ...fields,
    type: "provider_handoff",
    sourceThreadId: threadId,
    targetThreadId: threadId,
    status: "consumed",
    resolution: {
      strategy: needsFullContext ? "portable_context" : "delta_context",
      contextHandoffId,
    },
    error: null,
    createdAt: now,
    updatedAt: now,
    consumedAt: now,
  };
}

export function pendingForkTransferForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): OrchestrationV2ContextTransfer | undefined {
  return projection.contextTransfers.find(
    (transfer) =>
      transfer.type === "fork" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

/** A fork transfer still pending when a fresh run starts would bring the parent's context back. */
export function forkTransferSupersededEvent(
  transfer: OrchestrationV2ContextTransfer,
  runId: RunId,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): Omit<OrchestrationV2DomainEvent, "id"> {
  return {
    type: "context-transfer.updated",
    threadId: transfer.targetThreadId,
    runId,
    providerInstanceId,
    occurredAt: now,
    payload: {
      ...transfer,
      status: "superseded",
      error: "Superseded by a fresh session.",
      updatedAt: now,
    },
  };
}

/** Merge-back was removed; a transfer recorded before the upgrade is superseded, never applied. */
export function pendingMergeBackTransfersForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): ReadonlyArray<OrchestrationV2ContextTransfer> {
  return projection.contextTransfers.filter(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

export function appendContextHandoffId(
  handoffIds: OrchestrationV2ProviderThread["handoffIds"],
  handoffId: OrchestrationV2ContextHandoff["id"] | null,
): OrchestrationV2ProviderThread["handoffIds"] {
  return handoffId === null ? handoffIds : Array.from(new Set([...handoffIds, handoffId]));
}

/** The provider thread a message continues: the active one, unless a fresh-session schedule run started it or it predates the latest fresh start. */
function conversationProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
): OrchestrationV2ProviderThread | undefined {
  const startedByScheduledFreshRun = (providerThread: OrchestrationV2ProviderThread) =>
    projection.runs.some(
      (run) =>
        run.ordinal === providerThread.firstRunOrdinal &&
        isScheduledFreshRun(run, projection.turnItems),
    );
  const active = projection.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (active === undefined) return active;
  const boundary = contextBoundaryOrdinal(projection);
  // A pre-clear session that is still alive (background work) can become active again on its updates.
  if (!startedByScheduledFreshRun(active) && !providerThreadPredatesBoundary(active, boundary)) {
    return active;
  }
  return (
    projection.providerThreads
      .filter(
        (candidate) =>
          candidate.appThreadId === projection.thread.id &&
          candidate.ownerNodeId === null &&
          candidate.lastRunOrdinal !== null &&
          !providerThreadPredatesBoundary(candidate, boundary) &&
          !startedByScheduledFreshRun(candidate),
      )
      .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0] ??
    active
  );
}

/** Wakes and fresh starts act on the active session; a message continues the conversation. */
export function dispatchProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  message: Pick<OrchestrationV2ConversationMessage, "notification" | "delegatedCompletion">,
  freshContext: boolean,
): OrchestrationV2ProviderThread | undefined {
  return freshContext ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined
    ? projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      )
    : conversationProviderThread(projection);
}

/** Threads with no started run (imported, or reserved by another queued run) never cross it. */
export function providerThreadPredatesBoundary(
  providerThread: Pick<OrchestrationV2ProviderThread, "firstRunOrdinal">,
  boundary: number,
): boolean {
  return (
    boundary > 0 &&
    (providerThread.firstRunOrdinal === null || providerThread.firstRunOrdinal < boundary)
  );
}

/** A provider that hosts one native thread per session keeps the old conversation alive otherwise. */
export function sessionsReleasedByFreshContext(
  projection: Pick<OrchestrationV2ThreadProjection, "providerSessions">,
  activeProviderThread: OrchestrationV2ProviderThread | undefined,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  const sessionId = activeProviderThread?.providerSessionId ?? null;
  return projection.providerSessions.filter(
    (session) =>
      session.id === sessionId &&
      session.status !== "stopped" &&
      session.status !== "error" &&
      !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
  );
}

export const FRESH_CONTEXT_DETACH_REASON = "Started a fresh session.";

export function uniqueSessions(
  sessions: ReadonlyArray<OrchestrationV2ProviderSession>,
): ReadonlyArray<OrchestrationV2ProviderSession> {
  return Array.from(new Map(sessions.map((session) => [session.id, session])).values());
}

export function rootProviderThreadsForProvider(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >,
  providerInstanceId: ModelSelection["instanceId"],
): ReadonlyArray<OrchestrationV2ProviderThread> {
  const boundary = contextBoundaryOrdinal(projection);
  return projection.providerThreads
    .filter(
      (providerThread) =>
        providerThread.providerInstanceId === providerInstanceId &&
        providerThread.appThreadId === projection.thread.id &&
        providerThread.ownerNodeId === null &&
        !providerThreadPredatesBoundary(providerThread, boundary),
    )
    .toSorted(
      (left, right) =>
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
}

export function isHandoffSourceRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "interrupted" ||
    // A queued request cancelled before it started never reached any provider.
    (run.status === "cancelled" && run.startedAt !== null)
  );
}

export function lastDeliveredRunForProviderThread(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
): OrchestrationV2Run | undefined {
  return projection.runs.findLast(
    (run) =>
      isHandoffSourceRun(run) &&
      run.providerThreadId === providerThreadId &&
      (run.status === "completed" ||
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
        )),
  );
}

export type DyingNativeSubagent = {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
  readonly subagent: Pick<
    Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>,
    "subagentId" | "origin" | "childThreadId" | "providerInstanceId"
  >;
};

export const nativeSubagentRef = (
  subagent: OrchestrationV2Subagent,
): DyingNativeSubagent["subagent"] => ({
  subagentId: subagent.id,
  origin: subagent.origin,
  childThreadId: subagent.childThreadId,
  providerInstanceId: subagent.providerInstanceId,
});

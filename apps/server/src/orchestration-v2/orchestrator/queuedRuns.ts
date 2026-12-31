import { decodeDelegatedTaskRow } from "./delegatedTaskReducer.ts";
import { delegatedRunBinding } from "../DelegatedAdmission.ts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  CommandId,
  MessageId,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ProviderSessionId,
  RunId,
  type ServerSettings,
  ThreadId,
  unconfiguredDefaultInstanceDriver,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { modelSelectionsEqual } from "@hobotnica/shared/model";
import { modelSwitchSince } from "../modelSwitch.ts";
import { contextBoundaryOrdinal } from "../contextBoundary.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { resolveRuntimeCwd } from "../RuntimePolicy.ts";
import { makeRootRunScope } from "../RunScope.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import { notificationTurnItem } from "@hobotnica/provider-core/server/notification";
import { continuationStartRetryDelayMs } from "../RestartBackgroundNote.ts";
import { isBufferedProviderNotification, isDelegatedResultItem } from "../NotificationMailbox.ts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import { queuedRunsInDeliveryOrder } from "../QueuedRunOrder.ts";
import { OrchestratorProjectionError, reject } from "./errors.ts";
import {
  FRESH_CONTEXT_DETACH_REASON,
  appendContextHandoffId,
  consumedProviderHandoffTransfer,
  contextSourcePointForRun,
  currentPullRequestWatchWake,
  dispatchProviderThread,
  followsCurrentConversation,
  forkTransferSupersededEvent,
  isStalePullRequestWatchWake,
  mayStartSubagentFollowup,
  nextQueuedRun,
  nextRunOrdinal,
  pendingForkTransferForThread,
  providerThreadPredatesBoundary,
  queuedRunCancellationEvents,
  queuedRunModelSelection,
  rootProviderThreadsForProvider,
  usageLimitHoldsQueue,
  wakeWorkStartedAt,
  worktreeSetupPending,
} from "./helpers.ts";
import {
  canResumeProviderAcrossInstances,
  isQueuedInstanceDisabledForProject,
  planProviderSwitchHandoff,
  planReleasableSessions,
  providerSwitchPlanProjection,
} from "./providerBindingPlan.ts";
import { messageProvenanceFields } from "./runStart.ts";
import {
  type NewDomainEvent,
  type RunEventScope,
  handoffTurnItem,
  serverTurnItemFields,
  sessionDetachment,
  threadSelectionEvent,
  unloadedProviderThread,
  unstartedRunEndEvents,
  workspacePreparationTurnItem,
} from "./runTransition.ts";
import { threadLockHeld, type OrchestratorServices, type ReceiptDispatch } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";
import type { CompletionDelivery } from "./completionDelivery.ts";

type QueuedRunsDeps = OrchestratorServices &
  ReceiptDispatch &
  OrchestratorCore &
  CompletionDelivery;

// Seconds between attempts, long enough to outlast a provider rebuild or a busy database.
const QUEUED_START_RETRY_DELAYS = [1, 5, 15, 30, 60];

class QueuedProviderInstanceRemovedError extends Schema.TaggedError<QueuedProviderInstanceRemovedError>()(
  "QueuedProviderInstanceRemovedError",
  { instanceId: ProviderInstanceId, worktreePending: Schema.Boolean },
) {
  override get message(): string {
    // Without its worktree the thread holds later messages, so a resend here would only wait.
    return `Provider instance "${this.instanceId}" was removed. Choose another model and send this message again${this.worktreePending ? " in a new thread" : ""}.`;
  }
}

const isQueuedProviderInstanceRemovedError = Schema.is(QueuedProviderInstanceRemovedError);

/** True when a decision refused the start, so starting the same run again fails the same way. */
const refusedQueuedStart = (
  error: unknown,
  isConfigured: (instanceId: ProviderInstanceId) => boolean,
): boolean => {
  let current = error;
  while (typeof current === "object" && current !== null && "_tag" in current) {
    const cause = "cause" in current ? current.cause : undefined;
    switch (current._tag) {
      case "CommandPolicyCapabilityUnsupportedError":
      case "QueuedProviderInstanceRemovedError":
        return true;
      // A configured instance leaves the registry while a settings change rebuilds it.
      case "ProviderAdapterRegistryLookupError":
        return !("instanceId" in current && isConfigured(current.instanceId as ProviderInstanceId));
      case "OrchestratorDispatchError":
        if ("reason" in current && current.reason !== undefined) return true;
        break;
      // These carry a sentence when they decided, and the underlying error when a read failed.
      case "ProviderSwitchPlanError":
      case "RuntimePolicyResolveError":
        if (typeof cause === "string") return true;
        break;
    }
    current = cause;
  }
  return false;
};

/** Queued run starts, holds, resumes and steer requeues. */
export const makeQueuedRuns = (ctx: QueuedRunsDeps) => {
  const {
    appOwnedSubagentParentThreadId,
    commandPolicy,
    dispatchWithReceiptEffect,
    effectOutbox,
    emitQueuedRunCancellation,
    ensureGoalCommandSupported,
    eventSink,
    idAllocator,
    mapDispatchError,
    nextTurnItemOrdinal,
    notificationTasks,
    projectionStore,
    providerAdapters,
    providerSessionIdFor,
    providerSwitchService,
    quotaProviders,
    readCommandProjection,
    readSwitchHandoffItems,
    reopenUnreadDelegatedSteers,
    prepareSwitchHandoff,
    runtimePolicy,
    scope,
    serverSettings,
    sessionHasBackgroundWork,
    threadDispatch,
    writeSystemEvents,
  } = ctx;

  const failQueuedRunStart = Effect.fn("Orchestrator.failQueuedRunStart")(function* (
    threadId: ThreadId,
    cause: unknown,
    queuedRunId: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "nodes", "attempts", "providerThreads", "turnItems", "messages"],
      { turnItemTypes: ["user_message", "notification"], messageRoles: ["user"] },
    );
    const queuedRun = projection.runs.find(
      (run) => run.id === queuedRunId && run.status === "queued",
    );
    if (queuedRun === undefined) return;
    // A steer that fell back to the queue keeps its user/notification item, hidden while the
    // run is queued. Republish it before the failure so clients whose bounded
    // snapshot omitted it can show the prompt beside the error.
    const retainedUserItems = projection.turnItems.filter(
      (item) =>
        (item.type === "user_message" || item.type === "notification") &&
        item.runId === queuedRun.id,
    );
    const now = yield* DateTime.now;
    const scope = {
      threadId,
      runId: queuedRun.id,
      providerInstanceId: queuedRun.providerInstanceId,
      occurredAt: now,
    };
    const rootNode = projection.nodes.find((node) => node.id === queuedRun.rootNodeId);
    const attempt = projection.attempts.find((entry) => entry.id === queuedRun.activeAttemptId);
    const providerThread = projection.providerThreads.find(
      (entry) => entry.id === queuedRun.providerThreadId,
    );
    const handoffUnsupported =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "CommandPolicyCapabilityUnsupportedError";
    const failureCause =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "OrchestratorDispatchError" &&
      "cause" in cause
        ? cause.cause
        : cause;
    const failure = isQueuedProviderInstanceRemovedError(cause)
      ? makeProviderFailure({
          message: cause.message,
          code: "provider_instance_removed",
          class: "validation_error",
          retryable: false,
        })
      : makeProviderFailure({
          cause: failureCause,
          code: handoffUnsupported ? "context_handoff_unsupported" : "queued_start_failed",
          class: handoffUnsupported ? "validation_error" : "unknown",
        });
    const queuedMessage = projection.messages.find(
      (message) => message.id === queuedRun.userMessageId,
    );
    const failedRetainedItems = yield* Effect.forEach(retainedUserItems, (item) =>
      Effect.gen(function* () {
        const failedItem = {
          ...item,
          status: "failed" as const,
          completedAt: now,
          updatedAt: now,
        };
        if (
          failedItem.type === "user_message" &&
          failedItem.messageId === queuedRun.userMessageId &&
          queuedMessage !== undefined &&
          (queuedMessage.notification !== undefined ||
            queuedMessage.delegatedCompletion !== undefined)
        ) {
          return notificationTurnItem(
            failedItem,
            queuedMessage,
            yield* notificationTasks(threadId, queuedMessage, []),
          );
        }
        return failedItem;
      }),
    );
    const rootScope = rootNode === undefined ? scope : { ...scope, nodeId: rootNode.id };
    yield* writeSystemEvents([
      ...failedRetainedItems.map((payload) => ({
        ...rootScope,
        type: "turn-item.updated" as const,
        payload,
      })),
      ...(rootNode === undefined
        ? []
        : unstartedRunEndEvents(
            { ...scope, nodeId: rootNode.id },
            { attempt, rootNode },
            "failed",
          )),
      ...(rootNode === undefined || providerThread === undefined
        ? []
        : [
            {
              ...rootScope,
              type: "turn-item.updated" as const,
              payload: {
                ...serverTurnItemFields(
                  { ...scope, nodeId: rootNode.id, providerThreadId: providerThread.id },
                  now,
                ),
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: providerThread.driver,
                  nativeItemId: `queued-start-failure:${queuedRun.id}`,
                }),
                ordinal: yield* nextTurnItemOrdinal(projection),
                status: "failed" as const,
                title: "Queued provider could not start",
                type: "error" as const,
                failure,
              },
            },
          ]),
      {
        ...rootScope,
        type: "run.updated",
        payload: { ...queuedRun, status: "failed", queuePosition: null, completedAt: now },
      },
    ]);
  });

  const pauseWakeId = (taskId: NodeId, occurrenceRunId: RunId) =>
    MessageId.make(
      `message:delegated-task-pause:${encodeURIComponent(taskId)}:${encodeURIComponent(occurrenceRunId)}`,
    );

  // Ids inside the primary are URI-encoded, so the suffix cannot collide with another occurrence.
  const pauseWakeReplacementId = (taskId: NodeId, occurrenceRunId: RunId) =>
    MessageId.make(`${pauseWakeId(taskId, occurrenceRunId)}:reoffer`);

  const pauseWakeIsCurrent = Effect.fnUntraced(function* (task: OrchestrationV2Subagent) {
    const lifecycle = decodeDelegatedTaskRow(task);
    if (
      lifecycle._tag !== "Paused" ||
      // The server still owns a pending automatic resume; its outcome decides the wake.
      lifecycle.budget.autoResumePending === true ||
      (lifecycle.pause.occurrenceRunId ?? lifecycle.pause.sourceRunId) ===
        task.observedPauseRunId ||
      lifecycle.delivery._tag === "Disposed"
    )
      return false;
    if (task.waveId === undefined || eventSink.waves === undefined) return true;
    const wave = yield* eventSink.waves.find(task.threadId, { waveId: task.waveId });
    return wave?.status === "running";
  });

  const isStaleTaskWake = Effect.fn("Orchestrator.isStaleTaskWake")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
    messageId: MessageId,
    notification: OrchestrationV2ThreadProjection["messages"][number]["notification"],
  ) {
    if (notification?.source.kind !== "delegated_task" || notification.outcome !== "updated")
      return false;
    const pauseWake = messageId.startsWith("message:delegated-task-pause:");
    const source = notification.source;
    const threadId = projection.thread.id;
    const task =
      projection.subagents.find((candidate) => source.taskIds.includes(candidate.id)) ??
      // Command projections omit settled tasks whose result was already handed over.
      (yield* projectionStore
        .getThreadRecords(threadId, ["subagents"], { subagentIds: source.taskIds })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))))
        .subagents[0];
    if (pauseWake) {
      const lifecycle = task === undefined ? undefined : decodeDelegatedTaskRow(task);
      const occurrence =
        lifecycle?._tag === "Paused"
          ? (lifecycle.pause.occurrenceRunId ?? lifecycle.pause.sourceRunId)
          : undefined;
      return (
        task === undefined ||
        occurrence === undefined ||
        !(
          messageId === pauseWakeId(task.id, occurrence) ||
          messageId === pauseWakeReplacementId(task.id, occurrence)
        ) ||
        !(yield* pauseWakeIsCurrent(task).pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        ))
      );
    }
    // An unknown task gives no evidence the question is obsolete.
    if (task === undefined) return false;
    const childThreadId = task.childThreadId;
    if (childThreadId === null || decodeDelegatedTaskRow(task)._tag === "Settled") return true;
    const child = yield* projectionStore
      .getThreadRecords(childThreadId, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
    return !child.runtimeRequests.some(
      (request) =>
        request.kind === "user_input" &&
        request.status === "pending" &&
        messageId === `message:delegated-task-question:${threadId}:${request.id}`,
    );
  });

  const cancelStaleTaskWakes = Effect.fn("Orchestrator.cancelStaleTaskWakes")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const queued = projection.runs.filter((run) => run.status === "queued");
    if (queued.length === 0) return false;
    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const messages = new Map(projection.messages.map((message) => [message.id, message]));
    for (const run of queued) {
      const message = messages.get(run.userMessageId);
      if (
        message === undefined ||
        !(yield* isStaleTaskWake(projection, message.id, message.notification).pipe(
          // A child thread read must not fail the parent's unrelated next queued run.
          Effect.catchTags({
            OrchestratorProjectionError: (cause) =>
              Effect.logWarning("Failed to check a queued task wake", {
                runId: run.id,
                cause,
              }).pipe(Effect.as(false)),
          }),
        ))
      )
        continue;
      yield* emitQueuedRunCancellation({
        command: {
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:system:stale-task-wake:${run.id}`),
          threadId: projection.thread.id,
          runId: run.id,
        },
        events,
        projection,
        run,
        now: yield* DateTime.now,
      });
    }
    const cancellations = yield* Ref.get(events);
    if (cancellations.length === 0) return false;
    yield* writeSystemEvents(cancellations);
    return true;
  });

  const selectQueuedRun = Effect.fn("Orchestrator.selectQueuedRun")(
    function* (
      threadId: ThreadId,
      options?: {
        readonly failedRunId?: RunId;
        readonly endedRunId?: RunId;
        readonly queuedRunId?: RunId;
        /** Treat the latest executed run as the one that just ended, as its run-end handler would. */
        readonly latestRunEnded?: boolean;
        readonly userStarted?: boolean;
      },
    ) {
      if (!(yield* projectionStore.canStartQueuedRun(threadId))) return;
      if (yield* effectOutbox.hasUnsettledSteer(threadId)) return;
      let projection = yield* readCommandProjection(threadId);
      if (
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runs.some(isActiveRun)
      ) {
        return;
      }

      if (yield* cancelStaleTaskWakes(projection)) {
        projection = yield* readCommandProjection(threadId);
      }
      const draining = yield* effectOutbox.draining;
      const nextEligible = () =>
        draining
          ? queuedRunsInDeliveryOrder(projection).find((run) => {
              const message = projection.messages.find((item) => item.id === run.userMessageId);
              return (
                run.queueHeld !== true &&
                (message?.delegatedCompletion !== undefined ||
                  message?.creationSource === "provider" ||
                  message?.id.startsWith("async-answer:"))
              );
            })
          : nextQueuedRun(projection);
      if (draining && options?.queuedRunId !== undefined) return;
      let storedQueuedRun =
        options?.queuedRunId === undefined
          ? nextEligible()
          : projection.runs.find(
              (run) => run.id === options.queuedRunId && run.status === "queued",
            );
      while (
        storedQueuedRun !== undefined &&
        isStalePullRequestWatchWake(projection, storedQueuedRun)
      ) {
        yield* writeSystemEvents(
          queuedRunCancellationEvents(projection, storedQueuedRun, yield* DateTime.now),
        );
        projection = yield* readCommandProjection(threadId);
        storedQueuedRun = nextEligible();
      }
      // A wake that outlived some of its pull requests tells only the current ones.
      const currentWake =
        storedQueuedRun === undefined
          ? undefined
          : currentPullRequestWatchWake(projection, storedQueuedRun);
      if (storedQueuedRun !== undefined && currentWake !== undefined) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "message.updated",
            threadId,
            runId: storedQueuedRun.id,
            ...(storedQueuedRun.rootNodeId === null ? {} : { nodeId: storedQueuedRun.rootNodeId }),
            providerInstanceId: storedQueuedRun.providerInstanceId,
            occurredAt: now,
            payload: { ...currentWake, updatedAt: now },
          },
        ]);
        const runId = storedQueuedRun.id;
        projection = yield* readCommandProjection(threadId);
        storedQueuedRun = projection.runs.find((run) => run.id === runId);
      }
      if (storedQueuedRun === undefined) {
        return;
      }
      return { projection, storedQueuedRun, options };
    },
    // Retry preflight without sleeping under the admission and dispatch locks.
    Effect.retry({ times: 2 }),
  );

  /** The registry alone cannot tell: a configured instance leaves it while settings rebuild it. */
  const providerInstanceRemoved = (
    settings: Pick<ServerSettings, "providerInstances">,
    instanceId: ProviderInstanceId,
  ) =>
    Object.hasOwn(settings.providerInstances, instanceId) ||
    unconfiguredDefaultInstanceDriver(instanceId) !== undefined
      ? Effect.succeed(false)
      : providerAdapters.get(instanceId).pipe(
          Effect.as(false),
          Effect.catchTags({
            ProviderAdapterRegistryLookupError: () => Effect.succeed(true),
          }),
          Effect.orElseSucceed(() => false),
        );

  const promoteQueuedRun = Effect.fn("Orchestrator.promoteQueuedRun")(
    function* (
      threadId: ThreadId,
      {
        projection,
        storedQueuedRun,
        options,
      }: NonNullable<Effect.Success<ReturnType<typeof selectQueuedRun>>>,
    ) {
      const queuedMessage = projection.messages.find(
        (candidate) => candidate.id === storedQueuedRun.userMessageId,
      );
      const modelSelection = queuedRunModelSelection(projection, storedQueuedRun);
      const queuedRun = {
        ...(yield* rebindQueuedRun(storedQueuedRun, modelSelection.instanceId)),
        ...(storedQueuedRun.drainHeld === true ? { queueHeld: false, drainHeld: false } : {}),
        modelSelection,
        providerInstanceId: modelSelection.instanceId,
      };
      if (options?.userStarted !== true && quotaProviders !== undefined) {
        const limited = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
        if (
          limited !== null &&
          modelSelectionsEqual(projection.thread.modelSelection, limited.modelSelection)
        ) {
          const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
          if (settings.quotaFailoverMode !== "manual" && settings.quotaFailoverChain.length > 0)
            return;
        }
      }
      // A limited provider would fail and consume every waiting message.
      if (
        usageLimitHoldsQueue(
          projection,
          queuedRun.providerInstanceId,
          options?.userStarted === true ? undefined : yield* DateTime.now,
        )
      ) {
        return;
      }
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      const instanceDisabledForProject = isQueuedInstanceDisabledForProject(
        settings,
        projection.thread.projectId,
        queuedRun.providerInstanceId,
      );
      const holdQueuedRuns = Effect.fnUntraced(function* (
        skipWakeRunIds: ReadonlySet<RunId> = new Set(),
      ) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents(
          projection.runs
            .filter((run) => run.status === "queued" && !skipWakeRunIds.has(run.id))
            .map((run) => {
              const { steerWhenReadyRunId: _, ...rest } = run;
              return {
                type: "run.updated" as const,
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...rest,
                  queueHeld: true,
                  ...(run.drainHeld ? { drainHeld: false } : {}),
                },
              };
            }),
        );
      });
      // Check removal before the holds and workspace preparation: nothing can bring this run back
      // but a new model pick, while a disabled instance only waits to be turned on again.
      if (yield* providerInstanceRemoved(settings, queuedRun.providerInstanceId)) {
        return yield* new QueuedProviderInstanceRemovedError({
          instanceId: queuedRun.providerInstanceId,
          worktreePending:
            queuedRun.workspacePreparation?.type === "worktree" &&
            projection.thread.worktreePath === null,
        });
      }
      if (instanceDisabledForProject) {
        yield* holdQueuedRuns();
        return false;
      }
      // prepared-run.release records the scope and the provider start together. Recovery
      // can hold that start after preparation already succeeded.
      const rootNode = projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
      if (
        queuedRun.workspacePreparation !== undefined &&
        queuedRun.rootNodeId !== null &&
        rootNode?.checkpointScopeId === null
      ) {
        const providerThread = projection.providerThreads.find(
          (thread) => thread.id === queuedRun.providerThreadId,
        );
        if (providerThread === undefined) return;
        const now = yield* DateTime.now;
        const commandId = CommandId.make(`command:queued-workspace-preparation:${queuedRun.id}`);
        const scope: RunEventScope = {
          threadId,
          runId: queuedRun.id,
          nodeId: queuedRun.rootNodeId,
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
        };
        yield* writeSystemEvents(
          [
            {
              ...scope,
              type: "run.updated",
              payload: { ...queuedRun, status: "preparing", queuePosition: null },
            },
            {
              ...scope,
              type: "turn-item.updated",
              payload: workspacePreparationTurnItem({
                idAllocator,
                driver: providerThread.driver,
                owner: { ...scope, providerThreadId: providerThread.id },
                ordinal: yield* nextTurnItemOrdinal(projection),
                now,
              }),
            },
          ],
          [
            {
              id: `effect:${commandId}`,
              commandId,
              threadId,
              request: { type: "run.workspace.prepare", runId: queuedRun.id },
            },
          ],
        );
        return;
      }
      // Failed worktree creation would run queued work in the project checkout; wait for the user.
      const failedRun = latestExecutedRun(projection.runs);
      const endedRunId = options?.latestRunEnded === true ? failedRun?.id : options?.endedRunId;
      const failedRunId =
        options?.latestRunEnded === true && failedRun?.status === "failed"
          ? failedRun.id
          : options?.failedRunId;
      const failureClass =
        failedRun && failedRunId !== undefined && failedRun.id === failedRunId
          ? latestRootProviderFailure(failedRun, projection.turnItems)?.class
          : undefined;
      const worktreeMissing = worktreeSetupPending(projection);
      const providerFailed =
        failureClass !== undefined &&
        failureClass !== "validation_error" &&
        failedRun?.providerInstanceId === queuedRun.providerInstanceId;
      if (worktreeMissing || providerFailed) {
        // A buffered wake prompts nothing: it replays output the CLI already produced.
        const wakes = worktreeMissing
          ? []
          : queuedRunsInDeliveryOrder(projection).filter((run) => {
              const message = projection.messages.find(
                (candidate) => candidate.id === run.userMessageId,
              );
              return (
                run.queueHeld !== true &&
                message !== undefined &&
                isBufferedProviderNotification(message)
              );
            });
        yield* holdQueuedRuns(new Set(wakes.map((wake) => wake.id)));
        return wakes.length > 0;
      }
      // Move queued ordinals after runs that started while they waited to preserve transcript and checkpoint order.
      // Started runs have prompts; cancelled queued messages do not.
      const newerRunIds = projection.runs
        .filter((run) => run.status !== "queued" && run.ordinal > queuedRun.ordinal)
        .map((run) => run.id);
      const startedAhead =
        newerRunIds.length > 0 &&
        (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message", "notification"],
          turnItemRunIds: newerRunIds,
        })).turnItems.length > 0;
      const ordinal = startedAhead ? nextRunOrdinal(projection) : queuedRun.ordinal;
      const commandId = CommandId.make(`command:system:start-queued:${queuedRun.id}`);
      const mapQueuedStartError = mapDispatchError({ commandId, type: "message.dispatch" });
      const rootNodeId = queuedRun.rootNodeId;
      const attemptId = queuedRun.activeAttemptId;
      const providerThreadId = queuedRun.providerThreadId;
      if (rootNodeId === null || attemptId === null || providerThreadId === null) {
        return yield* reject(
          { commandId, type: "message.dispatch" },
          "invalid",
          `Queued run ${queuedRun.id} is missing execution identity.`,
        );
      }

      const attempt = projection.attempts.find((candidate) => candidate.id === attemptId);
      const legacyQueuedTurnItem =
        queuedMessage?.notification !== undefined
          ? undefined
          : projection.turnItems.find(
              (
                candidate,
              ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
                candidate.type === "user_message" &&
                candidate.runId === queuedRun.id &&
                candidate.messageId === queuedRun.userMessageId,
            );
      const storedProviderThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      const storedCheckpointScope = projection.checkpointScopes.find(
        (scope) => scope.id === rootNode?.checkpointScopeId,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        queuedMessage === undefined ||
        storedProviderThread === undefined ||
        (rootNode.checkpointScopeId !== null && storedCheckpointScope === undefined)
      ) {
        return yield* reject(
          { commandId, type: "message.dispatch" },
          "invalid",
          `Queued run ${queuedRun.id} is missing projection state.`,
        );
      }
      // A scheduled delivery starts on the thread's current pick, so /goal must suit that provider.
      yield* ensureGoalCommandSupported(
        { commandId, type: "message.dispatch" },
        queuedMessage,
        queuedRun.providerInstanceId,
      );

      const now = yield* DateTime.now;
      const targetAdapter = yield* providerAdapters
        .get(queuedRun.providerInstanceId)
        .pipe(mapQueuedStartError);
      // The switch plan reports a failed capability read as an unavailable provider.
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(mapQueuedStartError);
      const followsCurrent = followsCurrentConversation(queuedMessage);
      const freshContext = queuedRun.freshContext === true;
      // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
      const supersededForkTransfer =
        freshContext && queuedMessage.scheduledTaskId === undefined
          ? pendingForkTransferForThread(projection)
          : undefined;
      const activeProviderThread = dispatchProviderThread(projection, queuedMessage, freshContext);
      const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
      // A run queued before a fresh run started is bound to the conversation that run left behind.
      const followsLatestContext =
        !freshContext &&
        (followsCurrent ||
          storedProviderThread.providerInstanceId !== queuedRun.providerInstanceId ||
          providerThreadPredatesBoundary(storedProviderThread, contextBoundary));
      const targetProviderThread = followsLatestContext
        ? activeProviderThread?.providerInstanceId === queuedRun.providerInstanceId &&
          !providerThreadPredatesBoundary(activeProviderThread, contextBoundary)
          ? activeProviderThread
          : rootProviderThreadsForProvider(projection, queuedRun.providerInstanceId)[0]
        : freshContext &&
            // The reserved row belongs to the instance the run queued on, which may have changed.
            (storedProviderThread.providerInstanceId !== queuedRun.providerInstanceId ||
              storedProviderThread.firstRunOrdinal !== null ||
              storedProviderThread.nativeThreadRef !== null)
          ? undefined
          : storedProviderThread;
      const queuedProviderThread =
        targetProviderThread ??
        unloadedProviderThread({
          idAllocator,
          driver: targetAdapter.driver,
          // The queue reserved `pending:<run>` for this run; another run may have taken it. An edit
          // that moved the run to another instance of the same driver must not replace that row.
          reservation: freshContext
            ? `${queuedRun.id}:fresh`
            : storedProviderThread.providerInstanceId === queuedRun.providerInstanceId
              ? queuedRun.id
              : `${queuedRun.id}:${queuedRun.providerInstanceId}`,
          providerInstanceId: queuedRun.providerInstanceId,
          providerSessionId: null,
          threadId,
          runOrdinal: null,
          now,
        });
      const selectionChanged = !modelSelectionsEqual(
        projection.thread.modelSelection,
        queuedRun.modelSelection,
      );
      // The picker may already have moved ahead of the native conversation.
      const switchFromActiveProvider =
        followsCurrent &&
        activeProviderThread !== undefined &&
        activeProviderThread.providerInstanceId !== queuedRun.providerInstanceId;
      const switchPlan =
        selectionChanged || switchFromActiveProvider
          ? yield* providerSwitchService
              .plan({
                projection: switchFromActiveProvider
                  ? providerSwitchPlanProjection(projection, activeProviderThread)
                  : projection,
                targetModelSelection: queuedRun.modelSelection,
              })
              .pipe(mapQueuedStartError)
          : null;
      const releasableSessions = planReleasableSessions({
        projection,
        switchPlan,
        freshContext,
        activeProviderThread,
      });
      const busySessionIds = new Set<ProviderSessionId>();
      for (const session of releasableSessions) {
        if (yield* sessionHasBackgroundWork(session, projection.providerThreads)) {
          busySessionIds.add(session.id);
        }
      }
      // Nobody waits on a queued start to refuse it. A handoff runs in its own session, so a
      // busy one stays up; a restart resumes the busy session's native thread, so wait instead.
      // A fresh run resumes nothing, so it never waits.
      if (
        busySessionIds.size > 0 &&
        !freshContext &&
        switchPlan?.transition.type === "restart_and_resume"
      ) {
        yield* Effect.logInfo(
          "Holding the queue: the replaced provider session still runs background work",
          { threadId, runId: queuedRun.id, providerSessionIds: Array.from(busySessionIds) },
        );
        yield* writeSystemEvents(
          projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => ({
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, queueHeld: true },
            })),
        );
        return;
      }
      const sessionsToDetach = releasableSessions.filter(
        (session) => !busySessionIds.has(session.id),
      );
      const canResumeAcrossInstances = canResumeProviderAcrossInstances({
        freshContext,
        activeProviderThread,
        switchPlan,
        instanceChanged: switchPlan?.instanceChanged === true,
      });
      const deliveryProviderThread = canResumeAcrossInstances
        ? {
            ...queuedProviderThread,
            status: activeProviderThread!.status,
            nativeThreadRef: activeProviderThread!.nativeThreadRef,
            nativeConversationHeadRef: activeProviderThread!.nativeConversationHeadRef,
            nativeMetadata: activeProviderThread!.nativeMetadata,
          }
        : queuedProviderThread;
      const { latestHandoffRun, targetLastCompletedRun, coveredRuns, needsFullContext } =
        planProviderSwitchHandoff({
          projection,
          targetProviderThread: queuedProviderThread,
          deliveryProviderThread,
          targetProviderInstanceId: queuedRun.providerInstanceId,
          contextBoundary,
          skipHandoff: freshContext || canResumeAcrossInstances,
        });
      const transferId =
        coveredRuns.length === 0
          ? null
          : yield* idAllocator.allocate
              .contextTransfer({
                sourceThreadId: threadId,
                targetThreadId: threadId,
                type: "provider_handoff",
              })
              .pipe(mapQueuedStartError);
      if (transferId !== null) {
        yield* commandPolicy.ensureContextHandoff({
          commandId,
          threadId,
          providerInstanceId: queuedRun.providerInstanceId,
          capabilities: targetCapabilities,
          strategy: needsFullContext ? "full_thread_summary" : "delta_context",
        });
      }
      const handoff =
        transferId === null || latestHandoffRun === undefined
          ? null
          : yield* prepareSwitchHandoff({
              threadId,
              targetRunId: queuedRun.id,
              transferId,
              sourceRun: latestHandoffRun,
              targetProviderThreadId: queuedProviderThread.id,
              targetProviderInstanceId: queuedRun.providerInstanceId,
              coveredRuns,
              runs: projection.runs,
              needsFullContext,
              items: yield* readSwitchHandoffItems(projection, {
                coveredRuns,
                needsFullContext,
                contextBoundary,
              }),
              now,
            }).pipe(mapQueuedStartError);
      const executionCwd: string =
        storedCheckpointScope !== undefined &&
        projection.thread.worktreePath !== null &&
        storedCheckpointScope.cwd === projection.thread.worktreePath
          ? storedCheckpointScope.cwd
          : yield* resolveRuntimeCwd(runtimePolicy, {
              thread: projection.thread,
              modelSelection: queuedRun.modelSelection,
            }).pipe(
              Effect.flatMap((resolvedCwd) =>
                resolvedCwd != null
                  ? Effect.succeed(resolvedCwd)
                  : projection.thread.worktreePath !== null
                    ? Effect.succeed(projection.thread.worktreePath)
                    : HostProcess.WorkingDirectory,
              ),
              mapQueuedStartError,
            );
      // The thread may have moved between worktree and checkout while this message waited.
      const reusableCheckpointScope =
        storedCheckpointScope?.cwd === executionCwd ? storedCheckpointScope : undefined;
      const checkpointScope =
        reusableCheckpointScope ??
        (yield* makeRootRunScope({
          idAllocator,
          threadId,
          runId: queuedRun.id,
          rootNodeId: rootNode.id,
          providerThreadId: queuedProviderThread.id,
          cwd: executionCwd,
          createdAt: now,
        }).pipe(mapQueuedStartError));
      const providerSessionId =
        (!canResumeAcrossInstances &&
        queuedProviderThread.providerSessionId !== null &&
        !switchPlan?.releaseProviderSessionIds.includes(queuedProviderThread.providerSessionId)
          ? queuedProviderThread.providerSessionId
          : null) ??
        (yield* providerAdapters.get(queuedRun.providerInstanceId).pipe(
          Effect.flatMap((adapter) =>
            providerSessionIdFor({
              adapter,
              providerInstanceId: queuedRun.providerInstanceId,
              threadId,
            }),
          ),
          mapQueuedStartError,
        ));
      const providerThread: OrchestrationV2ProviderThread = {
        ...deliveryProviderThread,
        providerSessionId,
        status: deliveryProviderThread.status === "error" ? "error" : "not_loaded",
        firstRunOrdinal: queuedProviderThread.firstRunOrdinal ?? ordinal,
        lastRunOrdinal: ordinal,
        handoffIds: appendContextHandoffId(queuedProviderThread.handoffIds, handoff?.id ?? null),
        updatedAt: now,
      };
      // Resume can clear the hold before the stopped run ends; its Stop marker still makes the drain explicit.
      const queueDelivery =
        endedRunId === undefined ||
        queuedRun.queueHeld === true ||
        (yield* projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["run_interrupt_request"],
            turnItemRunIds: [endedRunId],
          })
          .pipe(
            Effect.map(({ turnItems }) => turnItems.length > 0),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          ))
          ? "explicit-queue"
          : "automatic-queue";
      const { steerWhenReadyRunId: _, ...queuedRunWithoutPark } = queuedRun;
      const startingRun: OrchestrationV2Run = {
        ...queuedRunWithoutPark,
        providerThreadId: queuedProviderThread.id,
        ordinal,
        status: "starting",
        queuePosition: null,
        startedAt: null,
        contextHandoffId: handoff?.id ?? null,
        ...wakeWorkStartedAt(
          projection,
          {
            createdBy: queuedMessage.createdBy,
            creationSource: queuedMessage.creationSource,
            senderThreadId: queuedMessage.senderThreadId,
            notification: queuedMessage.notification,
            delegatedCompletion: queuedMessage.delegatedCompletion,
            restartContinuationOfRunId: queuedRun.restartContinuationOfRunId,
          },
          queueDelivery,
        ),
      };
      const scope: RunEventScope = {
        threadId,
        runId: queuedRun.id,
        nodeId: rootNodeId,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
      };
      const owner = { ...scope, providerThreadId: queuedProviderThread.id };
      const userTurnItem: OrchestrationV2TurnItem = {
        ...(legacyQueuedTurnItem ?? {
          ...messageProvenanceFields(queuedMessage),
          ...serverTurnItemFields(owner, now),
          id: idAllocator.derive.userTurnItem({ messageId: queuedMessage.id }),
          ordinal: ordinal * 100,
          title: null,
          type: "user_message",
          messageId: queuedMessage.id,
          text: queuedMessage.text,
          attachments: queuedMessage.attachments,
          ...(queuedMessage.context ? { context: queuedMessage.context } : {}),
          ...(queuedMessage.suppressedRosterIds === undefined
            ? {}
            : { suppressedRosterIds: queuedMessage.suppressedRosterIds }),
        }),
        ...(freshContext ? { freshContext: true } : {}),
        providerThreadId: queuedProviderThread.id,
        inputIntent: "queued_turn",
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...(handoff === null ? modelSwitchSince(projection, queuedRun.modelSelection) : {}),
      };
      const executionIdentityEvents: ReadonlyArray<NewDomainEvent> =
        reusableCheckpointScope === undefined ||
        storedProviderThread.id !== queuedProviderThread.id ||
        attempt.providerInstanceId !== queuedRun.providerInstanceId
          ? [
              {
                ...scope,
                type: "checkpoint-scope.created",
                payload: { ...checkpointScope, providerThreadId: queuedProviderThread.id },
              },
              {
                ...scope,
                type: "node.updated",
                payload: {
                  ...rootNode,
                  providerThreadId: queuedProviderThread.id,
                  checkpointScopeId: checkpointScope.id,
                },
              },
              {
                ...scope,
                type: "run-attempt.updated",
                payload: {
                  ...attempt,
                  providerInstanceId: queuedRun.providerInstanceId,
                  providerThreadId: queuedProviderThread.id,
                },
              },
            ]
          : [];
      const detachReason = freshContext
        ? FRESH_CONTEXT_DETACH_REASON
        : "Provider or model selection changed.";
      const detachments = sessionsToDetach.map((session) =>
        sessionDetachment({ commandId, threadId, session, reason: detachReason, now }),
      );
      yield* writeSystemEvents(
        [
          ...(selectionChanged
            ? [
                threadSelectionEvent({
                  thread: projection.thread,
                  modelSelection: queuedRun.modelSelection,
                  now,
                }),
              ]
            : []),
          ...(handoff === null || transferId === null || latestHandoffRun === undefined
            ? []
            : [
                {
                  type: "context-transfer.created" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: consumedProviderHandoffTransfer(
                    {
                      id: transferId,
                      sourcePoint: contextSourcePointForRun(projection, latestHandoffRun),
                      basePoint:
                        needsFullContext || targetLastCompletedRun === undefined
                          ? null
                          : contextSourcePointForRun(projection, targetLastCompletedRun),
                      sourceProviderInstanceId: latestHandoffRun.providerInstanceId,
                      targetProviderInstanceId: queuedRun.providerInstanceId,
                      targetRunId: queuedRun.id,
                      createdBy: queuedMessage.createdBy,
                    },
                    threadId,
                    handoff.id,
                    needsFullContext,
                    now,
                  ),
                },
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: handoff,
                },
              ]),
          ...(supersededForkTransfer === undefined
            ? []
            : [
                forkTransferSupersededEvent(
                  supersededForkTransfer,
                  queuedRun.id,
                  queuedRun.providerInstanceId,
                  now,
                ),
              ]),
          ...(handoff === null
            ? []
            : [
                {
                  ...scope,
                  type: "turn-item.updated" as const,
                  payload: handoffTurnItem({
                    idAllocator,
                    owner,
                    handoff,
                    coveredRuns,
                    target: queuedRun.modelSelection,
                    title: "Provider handoff",
                    ordinal: ordinal * 100 - 1,
                    now,
                  }),
                },
              ]),
          ...detachments.map(({ event }) => event),
          ...executionIdentityEvents,
          {
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: providerThread,
          },
          {
            ...scope,
            type: "turn-item.updated",
            payload: notificationTurnItem(
              userTurnItem,
              queuedMessage,
              yield* notificationTasks(threadId, queuedMessage, projection.subagents),
            ),
          },
          {
            ...scope,
            type: "run.updated",
            payload: startingRun,
          },
        ],
        [
          ...detachments.map(({ effect }) => effect),
          {
            // A restart can return this run to the queue after its previous start effect was cancelled.
            id: `effect:${commandId}:provider-turn.start:${queuedRun.id}:${yield* idAllocator.allocate.event({ threadId, commandId })}`,
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: queuedRun.id },
          },
        ],
      );
    },
    (effect, threadId, selected) => {
      const refused = (cause: unknown) =>
        serverSettings.getSettings.pipe(
          Effect.orDie,
          Effect.map((settings) =>
            refusedQueuedStart(cause, (instanceId) =>
              resolveProjectProviderInstanceEnabled(
                settings,
                selected.projection.thread.projectId,
                instanceId,
              ),
            ),
          ),
        );
      return effect.pipe(
        // Like the preflight, retry without sleeping under the admission and dispatch locks.
        Effect.retry({
          times: 2,
          while: (cause) => refused(cause).pipe(Effect.map((isRefused) => !isRefused)),
        }),
        // After an infrastructure failure the run stays queued for the scheduled retries.
        Effect.catch((cause) =>
          Effect.flatMap(refused(cause), (isRefused) =>
            isRefused
              ? failQueuedRunStart(threadId, cause, selected.storedQueuedRun.id)
              : Effect.fail(cause),
          ),
        ),
      );
    },
  );

  type QueuedStartOptions = Parameters<typeof selectQueuedRun>[1];
  interface PendingQueuedStart {
    options: QueuedStartOptions;
    /** The run the latest attempt could not start; undefined when choosing one failed. */
    runId: RunId | undefined;
  }
  const pendingQueuedStarts = new Map<ThreadId, PendingQueuedStart>();

  // An idle thread gets no later event that would start its queue, so a failed start is retried
  // here. The run stays queued meanwhile, which hands it to startup recovery after a restart.
  const scheduleQueuedStartRetry = (
    threadId: ThreadId,
    options: QueuedStartOptions,
    runId: RunId | undefined,
  ) =>
    Effect.suspend(() => {
      const scheduled = pendingQueuedStarts.get(threadId);
      if (scheduled !== undefined) {
        scheduled.options = options;
        scheduled.runId = runId;
        return Effect.void;
      }
      const pending: PendingQueuedStart = { options, runId };
      pendingQueuedStarts.set(threadId, pending);
      return retryQueuedStart(threadId, pending).pipe(Effect.forkIn(scope), Effect.asVoid);
    });

  /** Starts the next queued run, or fails after scheduling a retry. */
  const tryStartNextQueuedRun: (
    threadId: ThreadId,
    options?: QueuedStartOptions,
  ) => Effect.Effect<
    void,
    Effect.Error<ReturnType<typeof selectQueuedRun> | ReturnType<typeof promoteQueuedRun>>
  > = Effect.fn("Orchestrator.tryStartNextQueuedRun")(function* (threadId, options) {
    let runId: RunId | undefined;
    const startOnce = (options?: QueuedStartOptions) =>
      selectQueuedRun(threadId, options).pipe(
        Effect.flatMap((selected) => {
          runId = selected?.storedQueuedRun.id;
          return selected === undefined ? Effect.void : promoteQueuedRun(threadId, selected);
        }),
      );
    yield* effectOutbox
      .withAdmission(
        // A provider failure hold leaves buffered wakes unheld, so a second pass starts the first one.
        startOnce(options).pipe(
          Effect.flatMap((wakeLeftUnheld) => (wakeLeftUnheld === true ? startOnce() : Effect.void)),
        ),
      )
      .pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : scheduleQueuedStartRetry(threadId, options, runId),
        ),
      );
    pendingQueuedStarts.delete(threadId);
  });

  const retryQueuedStart = Effect.fn("Orchestrator.retryQueuedStart")(
    function* (threadId: ThreadId, pending: PendingQueuedStart) {
      for (const [index, seconds] of QUEUED_START_RETRY_DELAYS.entries()) {
        yield* Effect.sleep(Duration.seconds(seconds));
        const settled = yield* threadDispatch.withLock(
          threadId,
          Effect.gen(function* () {
            // Another caller started the queue since.
            if (pendingQueuedStarts.get(threadId) !== pending) return true;
            const exit = yield* tryStartNextQueuedRun(threadId, pending.options).pipe(Effect.exit);
            if (Exit.isSuccess(exit)) return true;
            if (index < QUEUED_START_RETRY_DELAYS.length - 1) return false;
            yield* Effect.logError("Gave up starting a queued V2 run", {
              threadId,
              runId: pending.runId,
              cause: exit.cause,
            });
            const runId =
              pending.runId ??
              pending.options?.queuedRunId ??
              nextQueuedRun(
                yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
                  runStatuses: ["queued"],
                  messageRoles: ["user"],
                }),
              )?.id;
            if (runId !== undefined)
              yield* failQueuedRunStart(threadId, Cause.squash(exit.cause), runId);
            return true;
          }),
        );
        if (settled) return;
      }
    },
    (effect, threadId, pending) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logError("Failed to retry a queued V2 run start", { threadId, cause }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (pendingQueuedStarts.get(threadId) === pending) pendingQueuedStarts.delete(threadId);
          }),
        ),
      ),
  );

  /** Starts the next queued run without failing the caller, whose own work must still finish. */
  const startNextQueuedRun = (threadId: ThreadId, options?: QueuedStartOptions) =>
    tryStartNextQueuedRun(threadId, options).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to start the next queued V2 run; retrying", {
              threadId,
              cause,
            }),
      ),
    );

  const continuationStartRetry = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [runId] },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    const delayMs = run === undefined ? undefined : continuationStartRetryDelayMs(run, projection);
    return run === undefined || delayMs === undefined ? undefined : { run, delayMs };
  });

  /**
   * How long a failed continuation's start retry may still be scheduled. The run's failure commits
   * before the reaction that schedules its retry, so until then only this tells that one is owed.
   */
  const unscheduledContinuationRetryMs = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    if (
      run.status !== "failed" ||
      run.restartContinuationOfRunId === undefined ||
      run.completedAt === null ||
      Option.isSome(yield* effectOutbox.get(`effect:restart-continuation:${run.id}`))
    )
      return 0;
    const retry = yield* continuationStartRetry(run.threadId, run.id);
    if (retry === undefined) return 0;
    const elapsed =
      DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(run.completedAt);
    return Math.max(0, retry.delayMs - elapsed);
  });

  // Under load a resumed provider can time out before taking the prompt; the restart still owes the turn.
  const retryContinuationStart = Effect.fn("Orchestrator.retryContinuationStart")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const retry = yield* continuationStartRetry(threadId, runId);
    if (retry === undefined) return;
    const { run, delayMs } = retry;
    const commandId = CommandId.make(`command:restart-continuation-retry:${run.id}`);
    // A start retry is not a crash: carry the crash budget forward unchanged.
    const previous =
      run.restartContinuationOfRunId === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* effectOutbox.get(
              `effect:restart-continuation:${run.restartContinuationOfRunId}`,
            ),
          )?.request;
    const processLossCount =
      previous?.type === "provider-runtime.continue" ? previous.processLossCount : undefined;
    yield* writeSystemEvents(
      [],
      [
        {
          id: `effect:restart-continuation:${run.id}`,
          commandId,
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: run.id,
            ...(processLossCount === undefined ? {} : { processLossCount }),
          },
          availableAt: DateTime.add(yield* DateTime.now, { milliseconds: delayMs }),
        },
      ],
    );
  });

  // A hold waits for a person to review what they queued. Nobody reviews messages from agents,
  // the server or scheduled tasks, so a later completed run releases those unless it was stopped.
  const releaseUnattendedHolds = Effect.fn("Orchestrator.releaseUnattendedHolds")(function* (
    threadId: ThreadId,
    completedRunId: RunId,
  ) {
    const held = yield* projectionStore.getHeldQueuedRuns(threadId);
    if (held.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        messageIds: held.map((run) => run.userMessageId),
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [completedRunId],
      },
    );
    // Only the newest run completing shows the thread moved past the hold; a late or
    // bookkeeping update to an older run, overtaken by a failure or Stop, does not.
    if (
      latestExecutedRun(projection.runs)?.id !== completedRunId ||
      projection.turnItems.length > 0 ||
      worktreeSetupPending(projection)
    )
      return;
    const { messages } = projection;
    const unattended = new Set(
      messages
        .filter((message) => message.createdBy !== "user" || message.scheduledTaskId !== undefined)
        .map((message) => message.id),
    );
    const now = yield* DateTime.now;
    const released = held.filter((run) => unattended.has(run.userMessageId));
    if (released.length === 0) return;
    yield* writeSystemEvents(
      released.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      })),
    );
  });

  // A steer still pending after its run ended was never read: the provider marks one it read
  // completed, and one Stop dropped cancelled. It runs next, in its place among waiting messages.
  const requeueUnreadSteers = Effect.fn("Orchestrator.requeueUnreadSteers")(function* (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message", "notification"],
      turnItemStatuses: ["pending"],
      ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
    });
    // An accepted result has no open delivery to requeue, so what it carried moves to a new one first.
    const reopened = turnItems.some(isDelegatedResultItem)
      ? yield* reopenUnreadDelegatedSteers(threadId, runIds)
      : undefined;
    const unread = turnItems.filter(
      (item) =>
        reopened?.has(item.id) !== true &&
        ((item.type === "user_message" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")) ||
          (item.type === "notification" && item.runId !== null)),
    );
    if (unread.length === 0) return;
    const unreadRunIds = [
      ...new Set(unread.flatMap((item) => (item.runId === null ? [] : [item.runId]))),
    ];
    const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
      messageRunIds: unreadRunIds,
    });
    const placed = [];
    for (const item of unread) {
      const run = projection.runs.find((candidate) => candidate.id === item.runId);
      const message = projection.messages.find((candidate) =>
        item.type === "user_message"
          ? candidate.id === item.messageId && candidate.runId === item.runId
          : candidate.runId === item.runId &&
            idAllocator.derive.userTurnItem({ messageId: candidate.id }) === item.id,
      );
      if (run === undefined || message === undefined || isActiveRun(run)) {
        continue;
      }
      if (item.type === "notification" && run.userMessageId === message.id) {
        continue;
      }
      // Stop drops a steer it reached; say so, as the adapter does for steers it still held.
      if (yield* projectionStore.hasRunInterruptRequest(threadId, run.id)) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
          },
          ...(item.type === "user_message"
            ? [
                {
                  type: "turn-item.updated" as const,
                  threadId,
                  runId: run.id,
                  ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    id: idAllocator.derive.runSignalTurnItem({
                      runId: run.id,
                      signal: `unread-steer:${message.id}`,
                    }),
                    threadId,
                    runId: run.id,
                    nodeId: item.nodeId,
                    providerThreadId: item.providerThreadId ?? null,
                    providerTurnId: item.providerTurnId ?? null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: item.ordinal,
                    type: "system_notice" as const,
                    status: "completed" as const,
                    title: "Steer delivery not confirmed",
                    message: `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${message.text}"`,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
              ]
            : []),
        ]);
        continue;
      }
      // The open delivery is requeued below as it is. Anything else left here is no longer owed.
      if (item.type === "notification" && message.delegatedCompletion !== undefined) {
        const parentRun = projection.runs.find(
          (candidate) => candidate.id === message.delegatedCompletion?.parentRunId,
        );
        const delivery = parentRun?.delegatedCompletion?.delivery;
        const stillOpen =
          parentRun?.delegatedCompletion?.disposition === "open" &&
          delivery !== null &&
          delivery !== undefined &&
          delivery.generation === message.delegatedCompletion.generation &&
          delivery.messageId === message.id;
        if (!stillOpen) {
          const now = yield* DateTime.now;
          yield* writeSystemEvents([
            {
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
            },
          ]);
          continue;
        }
      }
      // The message's first steer effect recorded which runs were queued before it was sent; a
      // queued message that was promoted also stays behind only the runs queued before its own.
      const firstSteer = Option.getOrUndefined(
        yield* effectOutbox.firstSteer(threadId, message.id),
      )?.request;
      const steer = firstSteer?.type === "provider-turn.steer" ? firstSteer : undefined;
      const afterRunOrdinal = Math.max(
        0,
        Math.min(
          steer?.steerFollowUpAfterRunOrdinal ??
            Math.max(...projection.runs.map((candidate) => candidate.ordinal)),
          ...projection.runs.flatMap((candidate) =>
            candidate.userMessageId === message.id ? [candidate.ordinal - 1] : [],
          ),
        ),
      );
      placed.push({ item, run, message, steer, afterRunOrdinal });
    }
    // Each requeue starts the queue once it commits, so earlier places go first.
    placed.sort(
      (left, right) =>
        left.afterRunOrdinal - right.afterRunOrdinal || left.item.ordinal - right.item.ordinal,
    );
    const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
    const parentLocked = parentThreadId === undefined || (yield* threadLockHeld(parentThreadId));
    for (const { run, message, steer, afterRunOrdinal } of placed) {
      const command = {
        type: "message.dispatch" as const,
        commandId: CommandId.make(`command:unread-steer:${run.id}:${message.id}`),
        threadId,
        messageId: message.id,
        steerFollowUpOfRunId: run.id,
        steerFollowUpAfterRunOrdinal: afterRunOrdinal,
        ...(message.followsThreadSelection === true || followsCurrentConversation(message)
          ? {}
          : { modelSelection: steer?.modelSelection ?? run.modelSelection }),
        text: message.text,
        ...(message.suppressedRosterIds === undefined
          ? {}
          : { suppressedRosterIds: message.suppressedRosterIds }),
        ...(message.context ? { context: message.context } : {}),
        attachments: message.attachments,
        ...(message.delegatedCompletion === undefined
          ? {}
          : { delegatedCompletion: message.delegatedCompletion }),
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        dispatchMode: { type: "queue_after_active" as const },
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
        ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      };
      // A follow-up writes the parent, whose lock cannot be taken after this thread's. The run's
      // end or the steer's settlement requeues it under both.
      if (!parentLocked && mayStartSubagentFollowup(command)) continue;
      yield* dispatchWithReceiptEffect(command).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to requeue an unread steer", {
            threadId,
            messageId: message.id,
            cause,
          }),
        ),
      );
    }
  });

  const resumeQueuedRun = Effect.fn("Orchestrator.resumeQueuedRun")(
    function* (threadId: ThreadId) {
      if (
        !(yield* projectionStore.canStartQueuedRun(threadId).pipe(
          Effect.retry({ times: 2 }),
          Effect.tapError(() => scheduleQueuedStartRetry(threadId, undefined, undefined)),
        ))
      )
        return false;
      yield* threadDispatch.withLock(threadId, tryStartNextQueuedRun(threadId));
      return true;
    },
    (effect, threadId) =>
      Effect.catch(effect, (cause) =>
        Effect.logWarning("Failed to resume queued V2 run after recovery", {
          threadId,
          cause,
        }).pipe(Effect.as(false)),
      ),
  );

  const resumeQueuedRuns = Effect.gen(function* () {
    const threadIds = yield* projectionStore.getRecoveryThreadIds("queued-runs");
    let resumed = 0;
    for (const threadId of threadIds) {
      if (yield* resumeQueuedRun(threadId)) resumed += 1;
    }
    return resumed;
  }).pipe(
    mapDispatchError({
      commandId: CommandId.make("command:system:resume-queued-runs"),
      type: "message.dispatch",
    }),
  );

  const runBinding = (
    binding: { readonly delegatedAdmissionLimit?: number; readonly workspaceAccess?: "read_only" },
    instanceId: ProviderInstanceId,
  ) =>
    binding.delegatedAdmissionLimit === undefined
      ? Effect.succeed({})
      : providerAdapters.get(instanceId).pipe(
          Effect.map((adapter) => delegatedRunBinding(binding, adapter)),
          Effect.orElseSucceed(() => delegatedRunBinding(binding, undefined)),
        );
  // A queued run moved to another provider re-decides its binding against the new driver.
  const rebindQueuedRun = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    instanceId: ProviderInstanceId,
  ) {
    if (run.providerInstanceId === instanceId) return run;
    const { delegatedAdmissionLimit, workspaceAccess, ...unbound } = run;
    return {
      ...unbound,
      ...(yield* runBinding(
        {
          ...(delegatedAdmissionLimit === undefined ? {} : { delegatedAdmissionLimit }),
          ...(workspaceAccess === undefined ? {} : { workspaceAccess }),
        },
        instanceId,
      )),
    } satisfies OrchestrationV2Run;
  });

  return {
    pauseWakeId,
    pauseWakeReplacementId,
    pauseWakeIsCurrent,
    isStaleTaskWake,
    cancelStaleTaskWakes,
    startNextQueuedRun,
    retryContinuationStart,
    unscheduledContinuationRetryMs,
    releaseUnattendedHolds,
    requeueUnreadSteers,
    resumeQueuedRun,
    resumeQueuedRuns,
    runBinding,
    rebindQueuedRun,
  };
};

export type QueuedRuns = ReturnType<typeof makeQueuedRuns>;

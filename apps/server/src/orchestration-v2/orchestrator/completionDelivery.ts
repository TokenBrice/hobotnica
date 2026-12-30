import {
  decodeDelegatedTaskRow,
  lifecycleHasSettledResult,
  encodeDelegatedTaskLifecycle,
  transitionDelegatedTask,
} from "./delegatedTaskReducer.ts";
import { runRanAfter } from "@hobotnica/shared/orchestrationV2ThreadError";
import {
  type NodeId,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DelegatedCompletionDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  isTerminalDelegatedTaskStatus,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { isDelegatedResultItem, isUndeliveredMailboxSteer } from "../NotificationMailbox.ts";
import * as WaveCoordinator from "../WaveCoordinator.ts";
import { reject } from "./errors.ts";
import {
  delegatedCompletionWakeDetail,
  delegatedTaskTerminalStatus,
  hasLiveRun,
  isLiveRun,
  queuedRunCancellationEvents,
} from "./helpers.ts";
import type { OrchestratorServices, ReceiptDispatch } from "./context.ts";
import type { OrchestratorCore } from "./core.ts";

type CompletionDeliveryDeps = OrchestratorServices & ReceiptDispatch & OrchestratorCore;

const wakeGroupNoticeId = (parentRunId: RunId, wakeGroup: string) =>
  `wake-group:${parentRunId}:${wakeGroup}`;

/** Delegated completion delivery: offers, acknowledgements, cohorts and wake groups. */
export const makeCompletionDelivery = (ctx: CompletionDeliveryDeps) => {
  const {
    continuationRequests,
    effectOutbox,
    emit,
    idAllocator,
    loadProjectionForCommand,
    mapDelegatedCompletionError,
    mapDispatchError,
    nextTurnItemOrdinal,
    projectionStore,
    wakeGroups,
    writeSystemEvents,
  } = ctx;

  const completionDeliveryRun = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) => {
    if (delivery == null) return undefined;
    const message = projection.messages.find((candidate) => candidate.id === delivery.messageId);
    return projection.runs.find((candidate) => candidate.id === message?.runId);
  };

  const completionDeliveryMessage = (
    projection: Pick<OrchestrationV2ThreadProjection, "messages">,
    delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
  ) =>
    delivery === null || delivery === undefined
      ? undefined
      : projection.messages.find((candidate) => candidate.id === delivery.messageId);

  const isUnobservedAcknowledgement = (
    command: OrchestrationV2ServerCommand,
  ): command is Extract<
    OrchestrationV2ServerCommand,
    { readonly type: "delegated_task.completion-delivery.acknowledge" }
  > & { readonly observedByRunId: null } =>
    command.type === "delegated_task.completion-delivery.acknowledge" &&
    command.observedByRunId === null;

  /** Parent run and wake message events that commit a planDelegatedCompletionDelivery result. */
  const delegatedCompletionPlanEvents = (
    threadId: ThreadId,
    plan: {
      readonly parentRun: OrchestrationV2Run | undefined;
      readonly message: OrchestrationV2ThreadProjection["messages"][number] | undefined;
    },
    threadProviderInstanceId: ProviderInstanceId,
    occurredAt: DateTime.Utc,
  ): ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> => [
    ...(plan.parentRun === undefined
      ? []
      : [
          {
            type: "run.updated" as const,
            threadId,
            runId: plan.parentRun.id,
            ...(plan.parentRun.rootNodeId === null ? {} : { nodeId: plan.parentRun.rootNodeId }),
            providerInstanceId: plan.parentRun.providerInstanceId,
            occurredAt,
            payload: plan.parentRun,
          },
        ]),
    ...(plan.message === undefined
      ? []
      : [
          {
            type: "message.updated" as const,
            threadId,
            ...(plan.message.runId === null ? {} : { runId: plan.message.runId }),
            ...(plan.message.nodeId === null ? {} : { nodeId: plan.message.nodeId }),
            providerInstanceId: plan.parentRun?.providerInstanceId ?? threadProviderInstanceId,
            occurredAt,
            payload: plan.message,
          },
        ]),
  ];

  /** The parent records `planDelegatedCompletionDelivery` reads for one task: its run, and the queued wake's message, run and tasks. */
  const readDelegatedCompletionPlanRecords =
    /* The delegated task operation that calls this owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, task: OrchestrationV2Subagent) {
      const {
        thread,
        runs: [parentRun],
      } = yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], {
        runIds: task.runId === null ? [] : [task.runId],
      });
      const delivery = parentRun?.delegatedCompletion?.delivery;
      if (delivery == null) return { thread, parentRun, runs: [], messages: [], subagents: [] };
      const { messages } = yield* projectionStore.getThreadRecords(parentThreadId, ["messages"], {
        messageIds: [delivery.messageId],
        messageRoles: ["user"],
      });
      const deliveryRunId = messages[0]?.runId;
      const { runs, subagents } = yield* projectionStore.getThreadRecords(
        parentThreadId,
        ["runs", "subagents"],
        {
          runIds: deliveryRunId == null ? [] : [deliveryRunId],
          subagentIds: [...delivery.taskIds, task.id],
        },
      );
      return { thread, parentRun, runs, messages, subagents };
    });

  const wakeGroupUpdate = (
    threadId: ThreadId,
    parentRunId: RunId,
    wakeGroup: string,
    state: "settled_notice_owed" | "settled_delivered" | "disposed",
    occurredAt: DateTime.Utc,
    settledNoticeId?: string,
  ) => ({
    type: "wake-group.updated" as const,
    threadId,
    runId: parentRunId,
    occurredAt,
    payload: {
      parentRunId,
      wakeGroup,
      state,
      ...(settledNoticeId === undefined ? {} : { settledNoticeId }),
    },
  });

  const planWakeGroupSettlement = Effect.fn("Orchestrator.planWakeGroupSettlement")(function* (
    threadId: ThreadId,
    parentRun: OrchestrationV2Run,
    group: string,
    now: DateTime.Utc,
    updatedTask?: OrchestrationV2Subagent,
  ) {
    const row = yield* wakeGroups.get(threadId, parentRun.id, group);
    if (row === undefined || row.state === "disposed" || row.state === "settled_delivered")
      return [];
    const current = parentRun.delegatedCompletion;
    if (current !== undefined && current.disposition !== "open")
      return [wakeGroupUpdate(threadId, parentRun.id, group, "disposed", now)];
    const noticeId = row.settled_notice_id ?? wakeGroupNoticeId(parentRun.id, group);
    if (
      current?.delivery?.waveNotice?.id === noticeId ||
      current?.pendingWaveNotices?.some((notice) => notice.id === noticeId)
    )
      return [];
    const taskIds = yield* wakeGroups.members(threadId, parentRun.id, group);
    const statuses = yield* projectionStore.getSubagentStatuses(threadId, taskIds);
    if (
      statuses.length !== row.member_count ||
      statuses.some(
        ({ subagentId, status }) =>
          !isTerminalDelegatedTaskStatus(
            subagentId === updatedTask?.id ? updatedTask.status : status,
          ),
      )
    )
      return [];
    const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
      subagentIds: taskIds,
    });
    const tasks = subagents.map((task) => (task.id === updatedTask?.id ? updatedTask : task));
    if (
      tasks.length !== row.member_count ||
      tasks.some((task) => !lifecycleHasSettledResult(decodeDelegatedTaskRow(task)))
    )
      return [];
    const notice = {
      id: noticeId,
      wakeGroup: group,
      text: delegatedCompletionWakeDetail(taskIds, tasks, `Wake group ${group} settled.`),
    };
    const reservation = WaveCoordinator.reserveNotices(parentRun, [notice], now);
    return reservation === undefined
      ? []
      : [
          wakeGroupUpdate(threadId, parentRun.id, group, "settled_notice_owed", now, noticeId),
          reservation,
        ];
  });

  const offerDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, parentRunId: RunId) {
      const controls = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const parentRun = controls.runs[0];
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        delivery == null ||
        (delivery.taskIds.length === 0 && delivery.waveNotice === undefined) ||
        controls.thread.archivedAt !== null ||
        controls.thread.deletedAt !== null ||
        (delivery.waveNotice !== undefined &&
          (yield* projectionStore.hasRunInterruptRequest(threadId, parentRunId)))
      )
        return;
      const messages = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [delivery.messageId],
      });
      const message = messages.messages[0];
      if (message !== undefined) {
        if (message.delegatedCompletion === undefined || message.runId === null) return;
        const runs = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [message.runId],
        });
        const run = runs.runs[0];
        const turns = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: run?.activeAttemptId == null ? [] : [run.activeAttemptId],
        });
        if (!isUndeliveredMailboxSteer({ ...messages, ...runs, ...turns }, delivery.messageId))
          return;
      }
      const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: parentRun.providerThreadId === null ? [] : [parentRun.providerThreadId],
      });
      const providerThread =
        parentRun.providerThreadId === null
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === parentRun.providerThreadId,
            );
      if (providerThread === undefined) {
        return;
      }
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          messageId: delivery.messageId,
        },
      });
    });

  const allocateTaskDelivery = Effect.fnUntraced(function* (
    threadId: ThreadId,
    generation: number,
    taskIds: ReadonlyArray<NodeId>,
  ) {
    const ordinal =
      (yield* mapDelegatedCompletionError(projectionStore.getMessageCount(threadId))) + 1;
    return {
      generation,
      messageId: yield* mapDelegatedCompletionError(
        idAllocator.allocate.message({ threadId, ordinal }),
      ),
      taskIds,
    } satisfies OrchestrationV2DelegatedCompletionDelivery;
  });

  /** Settled results of `parentRun` that wait for the outstanding wake to end before their own. */
  const pendingDeliveryTasks = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
    parentRun: OrchestrationV2Run,
  ) =>
    projection.thread.archivedAt === null && projection.thread.deletedAt === null
      ? projection.subagents.filter(
          (task) =>
            task.origin === "app_owned" &&
            task.runId === parentRun.id &&
            task.completionDelivery?.state === "pending" &&
            lifecycleHasSettledResult(decodeDelegatedTaskRow(task)) &&
            (!isLiveRun(parentRun) || task.completionWake === "always"),
        )
      : [];

  /** Commits settled task states and, when no wake is outstanding, reserves one for what is owed. */
  const settleDelegatedCompletionTasks = Effect.fn("Orchestrator.settleDelegatedCompletionTasks")(
    function* (input: {
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;
      readonly parentRun: OrchestrationV2Run;
      readonly cohort: OrchestrationV2DelegatedCompletionCohort;
      readonly nextTaskStates: ReadonlyMap<
        OrchestrationV2Subagent["id"],
        OrchestrationV2Subagent["completionDelivery"]
      >;
      readonly now: DateTime.Utc;
      readonly leadingEvents: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>;
    }) {
      const { projection, parentRun, cohort, now } = input;
      const threadId = projection.thread.id;
      const nextTaskStates = new Map(input.nextTaskStates);
      const pendingTaskIds = projection.subagents
        .filter(
          (task) =>
            task.origin === "app_owned" &&
            task.runId === parentRun.id &&
            lifecycleHasSettledResult(decodeDelegatedTaskRow(task)) &&
            (task.completionDelivery?.state === "pending" ||
              nextTaskStates.get(task.id)?.state === "pending"),
        )
        .map((task) => task.id);
      const [waveNotice, ...pendingWaveNotices] = cohort.pendingWaveNotices ?? [];
      const canReserveFollowUp =
        cohort.delivery === null &&
        cohort.disposition === "open" &&
        projection.thread.archivedAt === null &&
        projection.thread.deletedAt === null &&
        (pendingTaskIds.length > 0 || waveNotice !== undefined);
      const nextDelivery = !canReserveFollowUp
        ? null
        : waveNotice !== undefined
          ? WaveCoordinator.noticeDelivery(cohort.nextGeneration, waveNotice)
          : yield* allocateTaskDelivery(threadId, cohort.nextGeneration, pendingTaskIds);
      for (const taskId of nextDelivery?.taskIds ?? []) {
        nextTaskStates.set(taskId, { state: "claimed", observedByRunId: null });
      }
      const taskEvents = projection.subagents.flatMap((task) => {
        const completionDelivery = nextTaskStates.get(task.id);
        return completionDelivery === undefined
          ? []
          : [
              {
                type: "subagent.updated" as const,
                threadId,
                ...(task.runId === null ? {} : { runId: task.runId }),
                nodeId: task.id,
                driver: task.driver,
                providerInstanceId: task.providerInstanceId,
                occurredAt: now,
                payload: { ...task, completionDelivery, updatedAt: now },
              },
            ];
      });
      yield* writeSystemEvents(
        [
          ...input.leadingEvents,
          ...taskEvents,
          {
            type: "run.updated",
            threadId,
            runId: parentRun.id,
            ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
            providerInstanceId: parentRun.providerInstanceId,
            occurredAt: now,
            payload: {
              ...parentRun,
              delegatedCompletion: {
                ...cohort,
                ...(nextDelivery !== null &&
                "waveNotice" in nextDelivery &&
                nextDelivery.waveNotice !== undefined
                  ? { pendingWaveNotices }
                  : {}),
                nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
                delivery: nextDelivery ?? cohort.delivery,
              },
            },
          },
        ],
        [],
        { updateDelegatedCompletionOnly: true },
      );
      if (nextDelivery !== null) {
        yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
      }
    },
  );

  /** Pending result steers whose host run ended other than by Stop, with the wake each carried. */
  const unreadDelegatedSteers = Effect.fnUntraced(function* (
    threadId: ThreadId,
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    hosts: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  ) {
    const unread = [];
    for (const host of hosts.runs) {
      const hosted = items.filter((item) => item.runId === host.id);
      if (
        hosted.length === 0 ||
        delegatedTaskTerminalStatus(host.status) === null ||
        (yield* projectionStore.hasRunInterruptRequest(threadId, host.id))
      )
        continue;
      for (const message of hosts.messages) {
        const ownership = message.delegatedCompletion;
        if (
          ownership === undefined ||
          message.runId !== host.id ||
          // The run's own prompt settles with the run.
          host.userMessageId === message.id
        )
          continue;
        const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
        const item = hosted.find((row) => row.id === itemId);
        if (item !== undefined) unread.push({ item, message, ownership });
      }
    }
    return unread;
  });

  /** What the unread steers of one parent run still owe, or undefined when it is nothing. */
  const planUnreadSteerReopen = Effect.fnUntraced(function* (
    threadId: ThreadId,
    parentRun: OrchestrationV2Run,
    subagents: ReadonlyArray<OrchestrationV2Subagent>,
    unread: Effect.Success<ReturnType<typeof unreadDelegatedSteers>>,
    now: DateTime.Utc,
  ) {
    const parentRunId = parentRun.id;
    const cohort = parentRun.delegatedCompletion;
    if (cohort?.disposition !== "open") return undefined;
    const parentStopped = yield* projectionStore.hasRunInterruptRequest(threadId, parentRunId);
    const nextTaskStates = new Map<
      OrchestrationV2Subagent["id"],
      OrchestrationV2Subagent["completionDelivery"]
    >();
    const notices: Array<
      NonNullable<OrchestrationV2DelegatedCompletionCohort["pendingWaveNotices"]>[number]
    > = [];
    const settledItems: Array<OrchestrationV2TurnItem> = [];
    const groupEvents: Array<ReturnType<typeof wakeGroupUpdate>> = [];
    for (const { item, message, ownership } of unread) {
      if (ownership.parentRunId !== parentRunId || cohort.delivery?.messageId === message.id)
        continue;
      const noticeId = ownership.waveNoticeId;
      if (noticeId !== undefined) {
        if (parentStopped) continue;
        const groupPrefix = wakeGroupNoticeId(parentRunId, "");
        const wakeGroup = noticeId.startsWith(groupPrefix)
          ? noticeId.slice(groupPrefix.length)
          : undefined;
        if (wakeGroup !== undefined) {
          const row = yield* wakeGroups.get(threadId, parentRunId, wakeGroup);
          if (row?.state !== "settled_delivered" || row.settled_notice_id !== noticeId) continue;
          groupEvents.push(
            wakeGroupUpdate(threadId, parentRunId, wakeGroup, "settled_notice_owed", now, noticeId),
          );
        }
        notices.push({
          id: noticeId,
          text: message.text,
          ...(wakeGroup === undefined ? {} : { wakeGroup }),
        });
        settledItems.push(item);
        continue;
      }
      let owed = false;
      for (const task of subagents) {
        if (
          task.origin !== "app_owned" ||
          task.runId !== parentRunId ||
          !ownership.taskIds.includes(task.id)
        )
          continue;
        const decision = transitionDelegatedTask(decodeDelegatedTaskRow(task), {
          _tag: "Delivery",
          op: "droppedUnread",
          reserveAgain: false,
        });
        if (decision._tag !== "Next") continue;
        owed = true;
        nextTaskStates.set(
          task.id,
          encodeDelegatedTaskLifecycle(decision.next, task).completionDelivery,
        );
      }
      if (owed) settledItems.push(item);
    }
    return settledItems.length === 0
      ? undefined
      : { cohort, nextTaskStates, notices, settledItems, groupEvents };
  });

  /**
   * Parent runs in a child's snapshot that a result steer left unread still owes a delivery. Its
   * tasks read as delivered until the steer is reopened, so nothing else holds the child's result.
   */
  const unreadResultRunIds = Effect.fn("Orchestrator.unreadResultRunIds")(function* (
    threadId: ThreadId,
    child: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "subagents" | "turnItems">,
  ) {
    const items = child.turnItems.filter(
      (item) => item.status === "pending" && isDelegatedResultItem(item),
    );
    if (items.length === 0) return [];
    // The snapshot leaves out older runs.
    const readRuns = Effect.fnUntraced(function* (ids: ReadonlySet<RunId>) {
      const known = child.runs.filter((run) => ids.has(run.id));
      const missing = [...ids].filter((id) => !known.some((run) => run.id === id));
      if (missing.length === 0) return known;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: missing,
      });
      return [...known, ...runs.filter((run) => missing.includes(run.id))];
    });
    const hosts = yield* readRuns(
      new Set(items.flatMap((item) => (item.runId === null ? [] : [item.runId]))),
    );
    const unread = yield* unreadDelegatedSteers(threadId, items, {
      // Startup recovery never reopens the steers of a run that was rolled back.
      runs: hosts.filter((run) => run.status !== "rolled_back"),
      messages: child.messages,
    });
    const now = yield* DateTime.now;
    const owed: Array<RunId> = [];
    for (const parentRun of yield* readRuns(
      new Set(unread.map(({ ownership }) => ownership.parentRunId)),
    )) {
      if (
        (yield* planUnreadSteerReopen(threadId, parentRun, child.subagents, unread, now)) !==
        undefined
      )
        owed.push(parentRun.id);
    }
    return owed;
  });

  /**
   * Acceptance clears a wake's delivery before the provider reads it, so once its host run ends only
   * the pending item records that the result is still owed. Hands what an accepted wake carried to a
   * new delivery and returns the items it settled. Callers hold the thread lock. A wake that Stop
   * reached, whose cohort closed, or that is still the open delivery is left to its caller.
   */
  const reopenUnreadDelegatedSteers = Effect.fn("Orchestrator.reopenUnreadDelegatedSteers")(
    function* (threadId: ThreadId, runIds?: ReadonlyArray<RunId>) {
      const reopened = new Set<OrchestrationV2TurnItem["id"]>();
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending"],
        ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
      });
      const items = turnItems.filter(isDelegatedResultItem);
      const hostRunIds = [
        ...new Set(items.flatMap((item) => (item.runId === null ? [] : [item.runId]))),
      ];
      if (hostRunIds.length === 0) return reopened;
      const hosts = yield* projectionStore.getThreadRecords(threadId, ["runs", "messages"], {
        runIds: hostRunIds,
        messageRunIds: hostRunIds,
      });
      const unread = yield* unreadDelegatedSteers(threadId, items, hosts);
      for (const parentRunId of new Set(unread.map(({ ownership }) => ownership.parentRunId))) {
        const projection = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "subagents"],
          { runIds: [parentRunId], subagentRunIds: [parentRunId] },
        );
        const parentRun = projection.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) continue;
        const now = yield* DateTime.now;
        const plan = yield* planUnreadSteerReopen(
          threadId,
          parentRun,
          projection.subagents,
          unread,
          now,
        );
        if (plan === undefined) continue;
        const { cohort, nextTaskStates, notices, settledItems, groupEvents } = plan;
        yield* settleDelegatedCompletionTasks({
          projection,
          parentRun,
          cohort:
            notices.length === 0
              ? cohort
              : {
                  ...cohort,
                  pendingWaveNotices: [...notices, ...(cohort.pendingWaveNotices ?? [])],
                },
          nextTaskStates,
          now,
          // Interrupted marks a wake as handed to a new one. It commits with what it hands over, so
          // a crash can neither lose the result nor reopen it twice.
          leadingEvents: [
            ...settledItems.map((item) => ({
              type: "turn-item.updated" as const,
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              occurredAt: now,
              payload: {
                ...item,
                status: "interrupted" as const,
                completedAt: now,
                updatedAt: now,
              },
            })),
            ...groupEvents,
          ],
        });
        for (const item of settledItems) reopened.add(item.id);
      }
      return reopened;
    },
  );

  /** Callers hold the thread lock. */
  const disposeDelegatedNotice = Effect.fn("Orchestrator.disposeDelegatedNotice")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly parentRunId: RunId;
      readonly generation: number;
      readonly messageId: OrchestrationV2ConversationMessage["id"];
    }) {
      const { threadId, parentRunId } = input;
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs", "subagents"], {
        runIds: [parentRunId],
        subagentRunIds: [parentRunId],
      });
      const parentRun = projection.runs.find((run) => run.id === parentRunId);
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      const notice = delivery?.waveNotice;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        notice === undefined ||
        delivery?.generation !== input.generation ||
        delivery.messageId !== input.messageId
      )
        return;
      const now = yield* DateTime.now;
      const source = notice.wakeGroup === undefined ? "A wave" : `Wake group ${notice.wakeGroup}`;
      yield* settleDelegatedCompletionTasks({
        projection,
        parentRun,
        cohort: { ...cohort, delivery: null },
        nextTaskStates: new Map(),
        now,
        leadingEvents: [
          ...(notice.wakeGroup === undefined
            ? []
            : [wakeGroupUpdate(threadId, parentRunId, notice.wakeGroup, "disposed", now)]),
          {
            type: "turn-item.updated",
            threadId,
            runId: parentRunId,
            ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
            providerInstanceId: parentRun.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({
                runId: parentRunId,
                signal: `disabled-provider-notice:${notice.id}`,
              }),
              threadId,
              runId: parentRunId,
              nodeId: parentRun.rootNodeId,
              providerThreadId: parentRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: yield* nextTurnItemOrdinal(projection),
              type: "system_notice",
              status: "completed",
              title: "Delegated results not delivered",
              message: `${source} reported results, but this thread's provider is disabled, so its agent was not told. The results stay readable on each task.`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
    },
  );

  const offerDelegatedCompletionDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId) {
      const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      for (const run of projection.runs) {
        if (
          run.delegatedCompletion?.delivery !== undefined &&
          run.delegatedCompletion.delivery !== null
        ) {
          yield* offerDelegatedCompletionDelivery(threadId, run.id);
        }
      }
    });

  const offerChildTaskDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, childThreadId: ThreadId) {
      // A task's wake lives on the run that requested it; the parent's other wakes are not this child's.
      const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [childThreadId],
      });
      const parentRunIds = new Set(
        subagents.flatMap((task) =>
          task.childThreadId === childThreadId && task.runId !== null ? [task.runId] : [],
        ),
      );
      for (const parentRunId of parentRunIds) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, parentRunId);
      }
    });

  const advanceDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.advanceDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">;
    readonly parentRun: OrchestrationV2Run;
    readonly cohort: OrchestrationV2DelegatedCompletionCohort;
    readonly now: DateTime.Utc;
  }) {
    const { projection, parentRun, cohort, now } = input;
    const threadId = projection.thread.id;
    const pendingTaskIds = pendingDeliveryTasks(projection, parentRun).map((task) => task.id);
    const [waveNotice, ...pendingWaveNotices] = cohort.pendingWaveNotices ?? [];
    const nextDelivery =
      waveNotice !== undefined
        ? WaveCoordinator.noticeDelivery(cohort.nextGeneration, waveNotice)
        : pendingTaskIds.length === 0
          ? null
          : yield* allocateTaskDelivery(threadId, cohort.nextGeneration, pendingTaskIds);
    const emitEvent = emit(input.events, input.command);
    const acceptedIds = new Set(cohort.delivery?.taskIds);
    const pendingIds = new Set(nextDelivery?.taskIds ?? []);
    for (const task of projection.subagents) {
      const state = pendingIds.has(task.id)
        ? "claimed"
        : acceptedIds.has(task.id) && task.completionDelivery?.state === "claimed"
          ? "delivered"
          : undefined;
      if (state === undefined) continue;
      yield* emitEvent({
        type: "subagent.updated",
        threadId,
        runId: parentRun.id,
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: { ...task, completionDelivery: { state, observedByRunId: null }, updatedAt: now },
      });
    }
    yield* emitEvent({
      type: "run.updated",
      threadId,
      runId: parentRun.id,
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          ...cohort,
          ...(waveNotice === undefined ? {} : { pendingWaveNotices }),
          nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
          delivery: nextDelivery,
        },
      },
    });
    return parentRun.id;
  });

  /** Marks a wake the provider received delivered and reserves the next one for pending siblings. */
  const acceptDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.acceptDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "subagents"
    >;
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly now: DateTime.Utc;
  }) {
    const { projection } = input;
    const message = projection.messages.find((row) => row.id === input.messageId);
    const ownership = message?.delegatedCompletion;
    const parentRun = projection.runs.find((run) => run.id === ownership?.parentRunId);
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      cohort.disposition !== "open" ||
      delivery == null ||
      delivery.messageId !== input.messageId ||
      delivery.generation !== ownership?.generation
    ) {
      return undefined;
    }
    const notice = delivery.waveNotice;
    if (notice?.wakeGroup !== undefined) {
      yield* emit(
        input.events,
        input.command,
      )(
        wakeGroupUpdate(
          parentRun.threadId,
          parentRun.id,
          notice.wakeGroup,
          "settled_delivered",
          input.now,
        ),
      );
    }
    return yield* advanceDelegatedCompletionDelivery({ ...input, parentRun, cohort });
  });

  const emitQueuedRunCancellation = Effect.fn("Orchestrator.emitQueuedRunCancellation")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const emitEvent = emit(input.events, input.command);
      for (const event of queuedRunCancellationEvents(input.projection, input.run, input.now)) {
        yield* emitEvent(event);
      }
    },
  );

  const dispatchDelegatedTaskCompletionDeliveryResolution = Effect.fn(
    "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
  )(function* (
    command: Extract<
      OrchestrationV2Command,
      {
        readonly type:
          | "delegated_task.completion-delivery.acknowledge"
          | "delegated_task.completion-delivery.dispose";
      }
    >,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: [command.taskId],
    });
    const task = projection.subagents.find(
      (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
    );
    if (task === undefined) {
      return yield* reject(
        command,
        "not_found",
        `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
      );
    }
    if (
      task.completionWake === "group_barrier" &&
      command.type === "delegated_task.completion-delivery.acknowledge"
    )
      return;
    const state =
      command.type === "delegated_task.completion-delivery.acknowledge"
        ? "acknowledged"
        : "disposed";
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const {
      runs: [parentRun],
    } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: task.runId === null ? [] : [task.runId],
    });
    // A late wait can arrive after finalization held the result for its still-live spawning run.
    if (isUnobservedAcknowledgement(command)) {
      if (
        !lifecycleHasSettledResult(decodeDelegatedTaskRow(task)) ||
        task.completionDelivery?.state !== "pending"
      )
        return;
      if (parentRun !== undefined && isLiveRun(parentRun)) return;
      const records = yield* loadProjectionForCommand(
        command,
        ["runs", "subagents", "messages", "providerTurns"],
        { messageRoles: ["user"] },
      );
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection: records,
        parentRun,
        task,
        updatedTask: task,
        now,
      }).pipe(mapDispatchError(command));
      if (plan.task.completionDelivery?.state === "pending") return;
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: plan.task,
      });
      for (const event of delegatedCompletionPlanEvents(
        command.parentThreadId,
        plan,
        projection.thread.providerInstanceId,
        now,
      )) {
        yield* emitEvent(event);
      }
      return plan.parentRun?.id;
    }
    // task_status and hobotnica_thread_read use distinct command IDs, so two
    // valid observations can race after their read preflight. Re-emit the
    // existing task row so the second dispatch is a successful idempotent
    // no-op rather than "already acknowledged/disposed" or empty-events.
    if (
      task.completionDelivery?.state === state ||
      (command.type === "delegated_task.completion-delivery.acknowledge" &&
        task.completionDelivery?.state === "disposed")
    ) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: task,
      });
      return;
    }
    const updatedTask: OrchestrationV2Subagent = {
      ...task,
      completionDelivery: {
        state,
        observedByRunId:
          command.type === "delegated_task.completion-delivery.acknowledge"
            ? command.observedByRunId
            : null,
      },
      updatedAt: now,
    };
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.parentThreadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: updatedTask,
    });

    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      parentRun === undefined ||
      cohort === undefined ||
      delivery === null ||
      delivery === undefined
    ) {
      return;
    }
    if (!delivery.taskIds.includes(task.id)) {
      return;
    }

    const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
      messageRoles: ["user"],
      messageIds: [delivery.messageId],
    });
    const deliveryRunId = completionDeliveryMessage({ messages }, delivery)?.runId ?? null;
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: deliveryRunId === null ? [] : [deliveryRunId],
    });
    const deliveryProjection = { messages, runs };
    const remainingTaskIds = delivery.taskIds.filter((taskId) => taskId !== task.id);
    const deliveryRun = completionDeliveryRun(deliveryProjection, delivery);
    const clearDelivery =
      remainingTaskIds.length === 0 &&
      (deliveryRun === undefined ||
        deliveryRun.status === "queued" ||
        // A steer left unread by an ended run has no terminal of its own to reserve the next wake.
        delegatedTaskTerminalStatus(deliveryRun.status) !== null);
    const [pendingWave, ...remainingWaves] = cohort.pendingWaveNotices ?? [];
    const nextWave = clearDelivery && pendingWave !== undefined ? pendingWave : undefined;
    // No wake is left to reserve results that waited behind this one, so they take its place.
    const nextTasks =
      clearDelivery && nextWave === undefined && cohort.disposition === "open"
        ? pendingDeliveryTasks(
            yield* loadProjectionForCommand(command, ["subagents"], {
              subagentRunIds: [parentRun.id],
            }),
            parentRun,
          ).filter((candidate) => candidate.id !== task.id)
        : [];
    const nextDelivery =
      nextWave !== undefined
        ? WaveCoordinator.noticeDelivery(cohort.nextGeneration, nextWave)
        : nextTasks.length > 0
          ? yield* allocateTaskDelivery(
              command.parentThreadId,
              cohort.nextGeneration,
              nextTasks.map((candidate) => candidate.id),
            )
          : null;
    for (const next of nextTasks) {
      yield* emitEvent({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: next.id,
        driver: next.driver,
        providerInstanceId: next.providerInstanceId,
        occurredAt: now,
        payload: {
          ...next,
          completionDelivery: { state: "claimed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
    const updatedCohort: OrchestrationV2DelegatedCompletionCohort = {
      ...cohort,
      ...(nextWave === undefined ? {} : { pendingWaveNotices: remainingWaves }),
      nextGeneration: cohort.nextGeneration + (nextDelivery === null ? 0 : 1),
      delivery: clearDelivery
        ? nextDelivery
        : {
            ...delivery,
            taskIds: remainingTaskIds,
          },
    };
    yield* emitEvent({
      type: "run.updated",
      threadId: command.parentThreadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: updatedCohort,
      },
    });

    if (deliveryRun?.status === "queued") {
      if (remainingTaskIds.length === 0) {
        const rootNodeFilter = {
          nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
        };
        yield* emitQueuedRunCancellation({
          command,
          events,
          // Attempts have no id filter; a wake that never started has no attempt to cancel.
          projection:
            deliveryRun.activeAttemptId === null
              ? {
                  attempts: [],
                  ...(yield* loadProjectionForCommand(command, ["nodes"], rootNodeFilter)),
                }
              : yield* loadProjectionForCommand(command, ["nodes", "attempts"], rootNodeFilter),
          run: deliveryRun,
          now,
        });
        return parentRun.id;
      }
      const message = completionDeliveryMessage(deliveryProjection, delivery);
      if (message !== undefined) {
        const { subagents: remainingTasks } = yield* loadProjectionForCommand(
          command,
          ["subagents"],
          { subagentIds: remainingTaskIds },
        );
        yield* emitEvent({
          type: "message.updated",
          threadId: command.parentThreadId,
          runId: deliveryRun.id,
          ...(deliveryRun.rootNodeId === null ? {} : { nodeId: deliveryRun.rootNodeId }),
          providerInstanceId: deliveryRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...message,
            text: delegatedCompletionWakeDetail(remainingTaskIds, remainingTasks),
            delegatedCompletion: {
              parentRunId: parentRun.id,
              generation: delivery.generation,
              taskIds: remainingTaskIds,
            },
            updatedAt: now,
          },
        });
      }
    }
    return parentRun.id;
  });

  const disposeDelegatedCompletionCohort = Effect.fn(
    "Orchestrator.disposeDelegatedCompletionCohort",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "subagents" | "messages" | "nodes" | "attempts"
    >;
    readonly parentRunId: RunId;
    readonly disposition: "stopped" | "disposed";
    readonly now: DateTime.Utc;
    readonly cancelQueuedDelivery?: boolean;
    // An interrupted or cancelled wake disposes only the results it carried. The cohort stays
    // open, and its delivery stays the wake's, so the wake's terminal reserves any sibling's result.
    readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
  }) {
    const parentRun = input.projection.runs.find((candidate) => candidate.id === input.parentRunId);
    if (parentRun === undefined) {
      return;
    }
    const cohort = parentRun.delegatedCompletion;
    const tasks = input.projection.subagents.filter(
      (candidate) => candidate.origin === "app_owned" && candidate.runId === input.parentRunId,
    );
    if (cohort === undefined && tasks.length === 0) {
      return;
    }
    const emitEvent = emit(input.events, input.command);
    const wakeTaskIds = input.interruptedWakeTaskIds;
    const keptTaskIds = new Set(
      wakeTaskIds !== undefined && cohort?.disposition === "open"
        ? tasks
            .filter(
              (task) =>
                !wakeTaskIds.includes(task.id) &&
                task.completionDelivery?.state !== "acknowledged" &&
                task.completionDelivery?.state !== "delivered" &&
                task.completionDelivery?.state !== "disposed",
            )
            .map((task) => task.id)
        : [],
    );
    const keepPendingWaveNotices =
      wakeTaskIds !== undefined && (cohort?.pendingWaveNotices?.length ?? 0) > 0;
    const nextCohort =
      keptTaskIds.size > 0 || keepPendingWaveNotices
        ? cohort!
        : ({
            disposition: cohort?.disposition === "disposed" ? "disposed" : input.disposition,
            nextGeneration: cohort?.nextGeneration ?? 1,
            delivery: null,
          } as const);
    if (nextCohort.disposition !== "open") {
      const groups = yield* wakeGroups
        .outstanding(parentRun.threadId, parentRun.id)
        .pipe(mapDispatchError(input.command));
      for (const group of groups)
        yield* emitEvent(
          wakeGroupUpdate(
            parentRun.threadId,
            parentRun.id,
            group.wake_group,
            "disposed",
            input.now,
          ),
        );
    }
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: input.now,
      payload: {
        ...parentRun,
        delegatedCompletion: nextCohort,
      },
    });
    for (const task of tasks) {
      if (
        keptTaskIds.has(task.id) ||
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...task,
          completionDelivery: {
            state: "disposed",
            observedByRunId: null,
          },
          updatedAt: input.now,
        },
      });
    }
    const deliveryRun = completionDeliveryRun(input.projection, cohort?.delivery ?? null);
    const deliveredGroup = cohort?.delivery?.waveNotice?.wakeGroup;
    if (
      nextCohort.disposition === "open" &&
      deliveryRun?.status === "queued" &&
      input.cancelQueuedDelivery === false &&
      deliveredGroup !== undefined
    ) {
      yield* emitEvent(
        wakeGroupUpdate(parentRun.threadId, parentRun.id, deliveredGroup, "disposed", input.now),
      );
    }
    if (
      keptTaskIds.size === 0 &&
      !keepPendingWaveNotices &&
      input.cancelQueuedDelivery !== false &&
      deliveryRun?.status === "queued"
    ) {
      yield* emitQueuedRunCancellation({
        command: input.command,
        events: input.events,
        projection: input.projection,
        run: deliveryRun,
        now: input.now,
      });
    }
  });

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox
      .get(`effect:restart-continuation:${run.id}`)
      .pipe(
        Effect.map(
          Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
        ),
      );

  const childAwaitsRestartContinuation = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
    onPendingContinuation?: (run: OrchestrationV2Run) => void,
  ) =>
    Effect.findFirst(
      runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (run.id === resultRun.id || runRanAfter(run, resultRun)),
      ),
      awaitsRestartContinuation,
    ).pipe(
      Effect.map((pending) => {
        if (Option.isNone(pending)) return false;
        onPendingContinuation?.(pending.value);
        return true;
      }),
    );

  const planDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.planDelegatedCompletionDelivery",
  )(function* (input: {
    readonly parentProjection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "messages" | "runs" | "subagents"
    >;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly task: OrchestrationV2Subagent;
    readonly updatedTask: OrchestrationV2Subagent;
    readonly now: DateTime.Utc;
  }) {
    if (
      input.task.completionWake === "wave_barrier" ||
      input.task.completionWake === "group_barrier"
    ) {
      return { task: input.updatedTask, parentRun: undefined, message: undefined, offer: false };
    }
    const taskDelivery = input.updatedTask.completionDelivery;
    if (
      taskDelivery?.state === "acknowledged" ||
      taskDelivery?.state === "delivered" ||
      taskDelivery?.state === "disposed"
    ) {
      return {
        task: input.updatedTask,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    const lifecycle = decodeDelegatedTaskRow(input.updatedTask);
    const withPlannedDelivery = (state: "disposed" | "claimed" | "pending") => {
      const decision = transitionDelegatedTask(
        lifecycle,
        state === "disposed"
          ? { _tag: "Delivery", op: "dispose", observedByRunId: null }
          : state === "claimed"
            ? { _tag: "Delivery", op: "claim" }
            : taskDelivery?.state === "claimed"
              ? { _tag: "Delivery", op: "deliveryRunCancelled", reserveAgain: false }
              : { _tag: "Delivery", op: "planPending" },
      );
      return decision._tag === "Next"
        ? encodeDelegatedTaskLifecycle(decision.next, input.updatedTask)
        : input.updatedTask;
    };
    const cohort = input.parentRun?.delegatedCompletion;
    if (
      input.parentRun === undefined ||
      input.parentProjection.thread.archivedAt !== null ||
      input.parentProjection.thread.deletedAt !== null ||
      (cohort !== undefined && cohort.disposition !== "open")
    ) {
      return {
        task: withPlannedDelivery("disposed"),
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }
    // settled_only relies on a blocking wait that ends with the spawning turn; later results need another delivery path.
    if (
      (input.task.completionWake ?? "settled_only") === "settled_only" &&
      hasLiveRun({ runs: [input.parentRun] })
    ) {
      return {
        task: input.updatedTask,
        parentRun: undefined,
        message: undefined,
        offer: false,
      };
    }

    const delivery = cohort?.delivery ?? null;
    const deliveryRun = completionDeliveryRun(input.parentProjection, delivery);
    if (delivery !== null) {
      if (delivery.waveNotice !== undefined) {
        return {
          task: withPlannedDelivery("pending"),
          parentRun: undefined,
          message: undefined,
          offer: false,
        };
      }
      if (deliveryRun?.status === "queued" && deliveryRun.userMessageId === delivery.messageId) {
        const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
        const message = completionDeliveryMessage(input.parentProjection, delivery);
        const nextCohort = {
          ...cohort!,
          delivery: {
            ...delivery,
            taskIds,
          },
        };
        return {
          task: withPlannedDelivery("claimed"),
          parentRun: {
            ...input.parentRun,
            delegatedCompletion: nextCohort,
          },
          message:
            message === undefined
              ? undefined
              : {
                  ...message,
                  text: delegatedCompletionWakeDetail(
                    taskIds,
                    input.parentProjection.subagents.map((task) =>
                      task.id === input.updatedTask.id ? input.updatedTask : task,
                    ),
                  ),
                  delegatedCompletion: {
                    parentRunId: input.parentRun.id,
                    generation: delivery.generation,
                    taskIds,
                  },
                  updatedAt: input.now,
                },
          offer: false,
        };
      }
      if (deliveryRun !== undefined) {
        // The terminal-run listener reserves successor wakes; keep racing siblings pending to avoid competing deliveries.
        return {
          task: withPlannedDelivery("pending"),
          parentRun: undefined,
          message: undefined,
          offer: false,
        };
      }
      const taskIds = Array.from(new Set([...delivery.taskIds, input.task.id]));
      const nextCohort = {
        ...cohort!,
        delivery: {
          ...delivery,
          taskIds,
        },
      };
      return {
        task: withPlannedDelivery("claimed"),
        parentRun: {
          ...input.parentRun,
          delegatedCompletion: nextCohort,
        },
        message: undefined,
        offer: true,
      };
    }

    const generation = cohort?.nextGeneration ?? 1;
    const nextCohort = {
      ...cohort,
      disposition: "open" as const,
      nextGeneration: generation + 1,
      delivery: yield* allocateTaskDelivery(input.parentRun.threadId, generation, [input.task.id]),
    };
    return {
      task: withPlannedDelivery("claimed"),
      parentRun: {
        ...input.parentRun,
        delegatedCompletion: nextCohort,
      },
      message: undefined,
      offer: true,
    };
  });

  return {
    isUnobservedAcknowledgement,
    delegatedCompletionPlanEvents,
    readDelegatedCompletionPlanRecords,
    wakeGroupUpdate,
    planWakeGroupSettlement,
    offerDelegatedCompletionDelivery,
    settleDelegatedCompletionTasks,
    reopenUnreadDelegatedSteers,
    unreadResultRunIds,
    offerDelegatedCompletionDeliveries,
    offerChildTaskDeliveries,
    advanceDelegatedCompletionDelivery,
    acceptDelegatedCompletionDelivery,
    emitQueuedRunCancellation,
    dispatchDelegatedTaskCompletionDeliveryResolution,
    disposeDelegatedNotice,
    disposeDelegatedCompletionCohort,
    awaitsRestartContinuation,
    childAwaitsRestartContinuation,
    planDelegatedCompletionDelivery,
  };
};

export type CompletionDelivery = ReturnType<typeof makeCompletionDelivery>;

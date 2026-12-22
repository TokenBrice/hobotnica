import {
  CommandId,
  MessageId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadWaitResult,
  type ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  delegatedTaskReportRuns,
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
} from "@hobotnica/provider-core/server/subagentProjection";
import { runOutcome } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import { type McpThreadInvocationScope, threadLinkFor } from "../McpInvocationContext.ts";
import { assertTargetWithinLimits, callerTargetRequired } from "../threadAccess.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  THREAD_READ_WAVE_LEDGER_LIMIT,
  THREAD_READ_WAVE_LEDGER_MAX_BYTES,
  agentStopReason,
  errorMessage,
  failure,
  isThreadManagementError,
  stableCommandId,
  stableOperationMessageId,
  stablePart,
  threadManagementFailure,
} from "./access.ts";
import {
  DEFAULT_THREAD_ITEM_MAX_CHARS,
  DEFAULT_THREAD_LIST_LIMIT,
  DEFAULT_THREAD_READ_LIMIT,
  DEFAULT_THREAD_RUN_LIMIT,
  LIVE_LISTED_THREAD_STATUSES,
  jsonBytes,
  listItemFromShell,
  listedThreadStatus,
  threadDetail,
  threadRun,
  threadSettlement,
  timelineItemsWithinBudget,
} from "./resultFormat.ts";
import {
  delegatedTaskRun,
  directAppOwnedChildTasks,
  directChildTaskIds,
  pageIncludesTerminalTaskResult,
  taskResultTransfer,
} from "./taskResults.ts";
import type { makeAccess } from "./access.ts";
import type { makeTaskResults } from "./taskResults.ts";
import type { OrchestratorMcpServiceShape } from "../OrchestratorMcpService.ts";

export const makeThreads = (
  threadManagement: ThreadManagementService.ThreadManagementService["Service"],
  access: ReturnType<typeof makeAccess>,
  taskResults: ReturnType<typeof makeTaskResults>,
) => {
  const {
    assertLiveCallerForOtherThread,
    loadCaller,
    loadReadableThread,
    loadScopedThread,
    loadTasks,
    requestKey,
    requireCapability,
    requireProject,
    resolveProjectTarget,
    siblingSeatCheck,
    targetNotFound,
  } = access;

  const { readTask } = taskResults;

  const updateThread: OrchestratorMcpServiceShape["updateThread"] = Effect.fn(
    "OrchestratorMcpService.updateThread",
  )(function* (scope, input) {
    yield* requireCapability(scope);
    const threadId = input.threadId ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* callerTargetRequired("threadId");

    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to locate thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );
    const caller =
      scope.thread === undefined || scope.thread.threadId === threadId
        ? undefined
        : (yield* loadCaller(scope, [])).parent?.thread;
    const isSibling = yield* siblingSeatCheck(caller);
    if (shell === null || shell.deletedAt !== null || (yield* isSibling(shell))) {
      return yield* targetNotFound(scope, isSibling, threadId, `Thread ${threadId} was not found.`);
    }

    const key = yield* requestKey(input.clientRequestId);
    const commandId = CommandId.make(
      [
        "command",
        "mcp",
        stablePart(scope.requestNamespace),
        "thread-update",
        stablePart(threadId),
        stablePart(input.action),
        stablePart(key),
      ].join(":"),
    );
    const dispatched = yield* threadManagement
      .dispatch({
        type: "thread.metadata.update",
        commandId,
        threadId,
        ...(input.action === "rename" ? { title: input.title! } : { regenerateTitle: true }),
      })
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to ${input.action} for thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );
    const metadataEvent = dispatched.storedEvents.find(
      (stored) => stored.event.type === "thread.metadata-updated",
    );
    // Retries may find stored events compacted away; answer from the projection.
    const thread =
      metadataEvent?.event.type === "thread.metadata-updated"
        ? metadataEvent.event.payload
        : yield* threadManagement
            .getThreadShell(threadId)
            .pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error))));
    if (thread === null) {
      return yield* failure(
        "orchestration_error",
        `Thread ${threadId} metadata update completed without a resultant state.`,
      );
    }
    return {
      threadId: thread.id,
      action: input.action,
      commandId,
      sequence: dispatched.sequence,
      title: thread.title,
      titleRegeneration:
        thread.titleRegeneration == null
          ? null
          : {
              requestId: thread.titleRegeneration.requestId,
              startedAt: DateTime.formatIso(thread.titleRegeneration.startedAt),
            },
      linkedPullRequest: thread.linkedPullRequest ?? null,
      updatedAt: DateTime.formatIso(thread.updatedAt),
    };
  });

  const listThreads: OrchestratorMcpServiceShape["listThreads"] = Effect.fn(
    "OrchestratorMcpService.listThreads",
  )(function* (scope, input) {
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
      input.statuses === undefined || input.statuses.length === 0 ? null : new Set(input.statuses);
    const titleContains = input.titleContains?.toLocaleLowerCase();
    const isSibling = yield* siblingSeatCheck(parent?.thread);
    const candidates = (yield* Effect.filter(projectThreads, (thread) =>
      Effect.map(isSibling(thread), (sibling) => !sibling),
    ))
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
      const mayBeLiveIds = new Set(
        (yield* threadManagement.listActiveShellIndex().pipe(Effect.mapError(listFailure))).flatMap(
          (entry) => (entry.mayBeLive ? [entry.id] : []),
        ),
      );
      // Only possibly live threads need the shell's background-work and activity rules.
      const live = yield* shellsOf(candidates.filter(({ id }) => mayBeLiveIds.has(id)));
      const shellsById = new Map(live.map((shell) => [shell.id, shell]));
      const inactiveIds = [...statuses].every((status) => LIVE_LISTED_THREAD_STATUSES.has(status))
        ? []
        : candidates.flatMap(({ id }) => (mayBeLiveIds.has(id) ? [] : [id]));
      const inactive =
        inactiveIds.length === 0
          ? undefined
          : yield* threadManagement
              .getInactiveThreadStatuses(inactiveIds)
              .pipe(Effect.mapError(listFailure));
      const filtered = candidates.filter(({ id }) => {
        const shell = shellsById.get(id);
        const status = shell === undefined ? inactive?.get(id) : listedThreadStatus(shell);
        return status !== undefined && statuses.has(status);
      });
      total = filtered.length;
      const selected = filtered.slice(cursor, cursor + limit);
      const historical = yield* shellsOf(selected.filter(({ id }) => !shellsById.has(id)));
      for (const shell of historical) shellsById.set(shell.id, shell);
      page = selected.flatMap(({ id }) => shellsById.get(id) ?? []);
    }
    const nextCursor = cursor + limit < total ? cursor + limit : null;
    return {
      projectId,
      currentThreadId: parent?.thread.id ?? null,
      threads: page.map((shell) => listItemFromShell(scope, shell)),
      nextCursor,
      total,
    } satisfies OrchestratorMcpThreadListResult;
  });

  const readThread: OrchestratorMcpServiceShape["readThread"] = Effect.fn(
    "OrchestratorMcpService.readThread",
  )(function* (scope, input) {
    const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
    const { parent, target, shell, threadId, runCount } = yield* loadReadableThread(
      scope,
      input.threadId,
      runLimit,
    );
    const view = input.view ?? "messages";
    const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
    const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
    const headerFor = (totalItems: number) => {
      if (input.omitHeader) return {};
      const thread = threadDetail(
        scope,
        target,
        runCount,
        totalItems,
        shell,
        input.afterPosition === undefined &&
          input.itemId === undefined &&
          (input.beforePosition === undefined || input.beforePosition >= totalItems),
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
      return { thread, recentRuns, ...ledger };
    };
    // A search excerpt is never a delivery receipt for a child's full result.
    if (input.query !== undefined) {
      const { page, ...find } = yield* threadManagement
        .searchThread({
          threadId,
          query: input.query,
          includeMessageTools: true,
          page: {
            limit,
            maxChars,
            itemId: input.itemId,
            itemTypes: input.itemTypes,
            afterPosition: input.afterPosition,
            beforePosition: input.beforePosition,
          },
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const header = headerFor(shell.visibleItemCount);
      const backwards = input.beforePosition !== undefined;
      const { items, start } = timelineItemsWithinBudget(
        { ...header, find, nextPosition: null, hasMore: false, earlierPosition: null },
        (page?.items ?? []).map((excerpt) => ({ excerpt, maxChars })),
        backwards,
      );
      const navigation = find.navigation?.slice(start, start + items.length);
      const first = navigation?.[0];
      return {
        ...header,
        find:
          first && navigation
            ? {
                ...find,
                navigation,
                activeIndex: first.startIndex,
                match: { entryId: first.entryId, runId: first.runId, occurrence: 0 },
              }
            : find,
        items,
        nextPosition: items.at(-1)?.position ?? null,
        hasMore: !!page && (page.hasMore || start + items.length < page.items.length),
        earlierPosition: page?.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
      };
    }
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
    const header = headerFor(timeline.totalItems);
    const { items, start } = timelineItemsWithinBudget(
      {
        ...header,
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
      const { messages: monitors } = yield* threadManagement
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user"],
          monitorNotificationsOnly: true,
        })
        .pipe(Effect.mapError(threadManagementFailure));
      for (const task of tasks) {
        const transfer = taskResultTransfer(parent.thread.id, target, task);
        const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
        const resultRun = target.runs.find((run) => run.id === resultRunId);
        if (resultRun === undefined) continue;
        const reportRuns = delegatedTaskReportRuns(
          { runs: target.runs, messages: monitors },
          resultRun,
        );
        const resultRunIds = [resultRun.id, ...reportRuns.map((run) => run.id)];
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
            target: {
              ...target,
              ...resultRecords,
              messages: [...monitors, ...resultRecords.messages],
            },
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
      items,
      nextPosition: items.at(-1)?.position ?? null,
      hasMore: timeline.hasMore || (!newestFirst && items.length < timeline.items.length),
      earlierPosition: timeline.hasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
    } satisfies OrchestratorMcpThreadReadResult;
  });

  const sendToThread: OrchestratorMcpServiceShape["sendToThread"] = Effect.fn(
    "OrchestratorMcpService.sendToThread",
  )(function* (scope, input) {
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
  });

  const waitForThread: OrchestratorMcpServiceShape["waitForThread"] = Effect.fn(
    "OrchestratorMcpService.waitForThread",
  )(function* (scope, input) {
    if (scope.thread?.threadId === input.threadId && input.untilDelegatedWorkSettled !== true) {
      yield* requireCapability(scope);
      return yield* failure(
        "invalid_request",
        "To wait on your own thread, pass untilDelegatedWorkSettled: true or wait on a child thread.",
      );
    }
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
    // A task's first run carries no task id; the child's untagged runs continue that task
    // until it has a result.
    const taskId =
      result.run?.delegatedTaskId ??
      (target.thread.forkedFrom?.type === "node" ? target.thread.forkedFrom.nodeId : undefined);
    const owner = target.thread.lineage?.parentThreadId;
    // A delegated child that finished without its parent hearing settles its task here.
    if (
      result.run !== null &&
      !result.timedOut &&
      taskId !== undefined &&
      owner !== undefined &&
      owner !== null &&
      (yield* loadTasks(owner, [taskId])).some(
        (task) =>
          task.id === taskId &&
          task.origin === "app_owned" &&
          task.childThreadId === input.threadId &&
          task.result === null,
      )
    )
      yield* threadManagement.recoverDelegatedTask(input.threadId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to settle a delegated task on wait", {
            threadId: input.threadId,
            cause,
          }),
        ),
      );
    const status = result.run === null ? "idle" : runOutcome(result.run);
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
  });

  const interruptThread: OrchestratorMcpServiceShape["interruptThread"] = Effect.fn(
    "OrchestratorMcpService.interruptThread",
  )(function* (scope, input) {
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
            Effect.fail(failure("orchestration_error", `Unable to stop thread ${input.threadId}.`)),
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
  });

  return { interruptThread, listThreads, readThread, sendToThread, updateThread, waitForThread };
};
